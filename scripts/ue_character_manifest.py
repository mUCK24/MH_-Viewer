"""
Lists what each MetaHuman Blueprint really uses (grooms, face skin / eye textures), headless, so the
batch build (claude/PLAN_ALL_CHARACTERS.md) takes the BP's assets instead of a folder's names:

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -ManifestChars=all -ManifestOut=<repo>/Settings/characters.manifest.json

-ManifestChars=all|A,B,... picks the folders of /Game/Metahumans (-ManifestRoot to change it; `Common`
is skipped; -ManifestT3D=<dir> keeps the material graphs it reads). An existing -ManifestOut is merged: entries of characters not in this run are kept.
Per character, from BP_<C> (BP_<C>_NPC is read too and any difference is noted):

* grooms: every GroomComponent (asset, binding, visible, hidden in game, attach parent, kind as
  HairStrands.js classifies it, the hair material and its resolved scalar / vector parameters);
* materials: the Face component's head slots, with the material actually used (component override,
  else the mesh's slot material), its static switches and its texture parameters resolved through
  the instance chain; a texture parameter whose sampler the base material's graph only reaches
  through a static switch that is off goes to `unusedTextures` instead (`reach` says how it was
  decided: graph = walked from the material outputs, unknown = not in the top-level graph, kept);
* eyes (eyeLeft / eyeRight slots, same resolution), blink (the head material's animated maps) and
  the teeth material (report only: the viewer uses one common teeth set).

Log lines start with [Manifest] (see -abslog=<file>). Read-only: nothing in the project is saved.
From Git Bash, set MSYS_NO_PATHCONV=1 or /Game/... is rewritten into a Windows path.
"""

import json
import os
import re
import shutil
import sys
import tempfile

import unreal

MEL = unreal.MaterialEditingLibrary
SUB = unreal.SubobjectDataBlueprintFunctionLibrary


def arg( name, default ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
	return default


def log( msg ):

	unreal.log( '[Manifest] ' + msg )


def prop( obj, *names ):

	"""First editor property of `names` that exists (UE renamed some across versions)."""
	for n in names:
		try:
			return obj.get_editor_property( n )
		except Exception:
			pass
	return None


def path_of( obj ):

	return obj.get_path_name().split( '.' )[ 0 ] if obj is not None else None


def plain( v ):

	if v is None or isinstance( v, ( bool, int, float, str ) ):
		return v
	if isinstance( v, unreal.LinearColor ):
		return [ round( v.r, 4 ), round( v.g, 4 ), round( v.b, 4 ), round( v.a, 4 ) ]
	if isinstance( v, unreal.Object ):
		return path_of( v )
	return str( v )


# ---- groom kind, as src/viewer/hair/HairStrands.js classifies a groom by its name

def groom_kind( name ):

	if re.match( 'hair_', name, re.I ):
		return 'hair'   # Hair_S_BaldingStubble is scalp hair, though HairStrands.js would read "stubble" as beard
	if re.search( 'mustache|moustache', name, re.I ):
		return 'mustache'
	if re.search( 'beard|goatee|stubble|sideburn', name, re.I ):
		return 'beard'
	if re.search( 'lash', name, re.I ):
		return 'lashes'
	if re.search( 'brow', name, re.I ):
		return 'brows'
	if re.search( 'fuzz|peach', name, re.I ):
		return 'fuzz'
	return 'hair'


POINTS = { 'hair': 24, 'beard': 16, 'mustache': 16, 'brows': 8, 'lashes': 8, 'fuzz': 8 }


# ---- texture info

REGISTRY = unreal.AssetRegistryHelpers.get_asset_registry()


def texture_info( tex ):

	if tex is None:
		return None
	info = { 'asset': path_of( tex ) }
	try:
		data = REGISTRY.get_asset_by_object_path( tex.get_path_name() )
		dims = str( data.get_tag_value( 'Dimensions' ) or '' )
		if dims:
			info[ 'size' ] = dims
	except Exception:
		pass
	if 'size' not in info:
		try:
			info[ 'size' ] = '%dx%d' % ( tex.blueprint_get_size_x(), tex.blueprint_get_size_y() )
		except Exception:
			pass
	info[ 'srgb' ] = bool( prop( tex, 'srgb' ) )
	info[ 'compression' ] = str( prop( tex, 'compression_settings' ) ).split( '.' )[ -1 ].split( ':' )[ 0 ]
	return info


def texture_role( param, info ):

	n = param.lower()
	if info and 'normal' in info.get( 'compression', '' ).lower():
		return 'normal'
	if 'normal' in n:
		return 'normal'
	if re.search( 'srmf|srm|spec|rough', n ):
		return 'srmf'
	if re.search( 'animated|wm\\d|cm\\d', n ):
		return 'animated'
	if 'mask' in n:
		return 'mask'
	if 'scatter' in n or 'cavity' in n or 'ao' == n:
		return 'scatter'
	if re.search( 'basecolor|base color|albedo|diffuse|colou?r|_bc|^bc', n ):
		return 'baseColor'
	return 'other'


# ---- base material graph: which texture parameters the outputs reach, given the static switches

GRAPHS = {}

TEXTURE_PARAM_CLASSES = ( 'MaterialExpressionTextureSampleParameter2D', 'MaterialExpressionTextureObjectParameter',
	'MaterialExpressionTextureSampleParameter', 'MaterialExpressionTextureSampleParameterSubUV',
	'MaterialExpressionRuntimeVirtualTextureSampleParameter', 'MaterialExpressionTextureSampleParameter2DArray' )

# The graph is read from a T3D export of the base material and of every function it calls: unlike
# MaterialEditingLibrary, T3D has the named reroutes' declarations and the function calls' inputs.
T3D_KEEP = arg( 'ManifestT3D', '' )   # keep the T3D files there (to check the walk with t3d-graph.cjs)
T3D_DIR = T3D_KEEP or tempfile.mkdtemp( prefix = 'mh_manifest_t3d_' )
os.makedirs( T3D_DIR, exist_ok = True )
GRAPHS = {}


def export_t3d( asset ):

	out = os.path.join( T3D_DIR, asset.get_name() + '.t3d' )
	for exporter in ( 'ObjectExporterT3D', 'MaterialFunctionExporterT3D' ):

		cls = getattr( unreal, exporter, None )
		if cls is None:
			continue
		task = unreal.AssetExportTask()
		task.object = asset
		task.filename = out
		task.automated = True
		task.prompt = False
		task.replace_identical = True
		task.exporter = cls()
		if unreal.Exporter.run_asset_export_task( task ) and os.path.exists( out ) and os.path.getsize( out ):
			with open( out, encoding = 'utf-8', errors = 'replace' ) as f:
				return f.read()

	return None


def unquote( v ):

	return v.strip().strip( '"' )


def ref_of( v ):

	"""The expression name an `X=(Expression="...'M:MaterialExpressionY_3'",...)` input points at."""
	m = re.search( 'Expression="[^\']*\'([^\']+)\'', v )
	return m.group( 1 ).split( ':' )[ -1 ].split( '.' )[ -1 ] if m else None


def asset_ref( v ):

	m = re.search( "'([^']+)'", v )
	return m.group( 1 ) if m else None


def graph_of( asset ):

	"""{ 'nodes': { name: { cls, props, inputs: [ ( input, name ) ] } }, 'roots': [ names ] } of a material / function."""
	key = asset.get_path_name()
	if key in GRAPHS:
		return GRAPHS[ key ]
	GRAPHS[ key ] = None
	text = export_t3d( asset )
	if text is None:
		log( 'no T3D for %s: its textures are all kept' % key )
		return None

	nodes, stack = {}, []
	for raw in text.splitlines():

		line = raw.strip()
		m = re.match( 'Begin Object Class=/Script/\\w+\\.(\\w+) Name="([^"]+)"', line )
		if m or line.startswith( 'Begin Object Name=' ):

			name = m.group( 2 ) if m else re.match( 'Begin Object Name="([^"]+)"', line ).group( 1 )
			n = nodes.setdefault( name, { 'cls': None, 'props': {} } )
			if m:
				n[ 'cls' ] = m.group( 1 )
			stack.append( name )
			continue

		if line.startswith( 'End Object' ):

			if stack:
				stack.pop()
			continue

		eq = line.find( '=' )
		if stack and eq > 0:
			nodes[ stack[ -1 ] ][ 'props' ][ line[ :eq ] ] = line[ eq + 1: ]

	roots = []
	for name, n in nodes.items():

		cls = n[ 'cls' ] or ''
		inputs = []
		for k, v in n[ 'props' ].items():

			r = ref_of( v )
			if r is None:
				continue
			if k.startswith( 'FunctionInputs' ):
				m = re.search( 'InputName="([^"]+)"', v )
				k = m.group( 1 ) if m else k
			inputs.append( ( k, r ) )

		if cls == 'MaterialExpressionNamedRerouteUsage' and 'Declaration' in n[ 'props' ]:
			inputs.append( ( 'Declaration', ( asset_ref( n[ 'props' ][ 'Declaration' ] ) or '' ).split( ':' )[ -1 ].split( '.' )[ -1 ] ) )
		n[ 'inputs' ] = inputs
		if not cls.startswith( 'MaterialExpression' ):
			roots += [ r for _, r in inputs ]   # the material's (or its editor-only data's) output pins
		elif re.search( 'FunctionOutput|CustomOutput|TangentOutput', cls ):
			roots.append( name )

	GRAPHS[ key ] = { 'nodes': nodes, 'roots': roots }
	return GRAPHS[ key ]


def function_of( node ):

	path = asset_ref( node[ 'props' ].get( 'MaterialFunction', '' ) )
	fn = unreal.load_asset( path ) if path else None
	while fn is not None and not isinstance( fn, unreal.MaterialFunction ):
		fn = prop( fn, 'base', 'parent' )
	return fn


def switch_value( graph, node, switches ):

	"""A static switch's value, or None when it can't be told here (then both branches count)."""
	if node[ 'cls' ] == 'MaterialExpressionStaticSwitchParameter':
		return switches.get( unquote( node[ 'props' ].get( 'ParameterName', '' ) ) )
	value = [ r for k, r in node[ 'inputs' ] if k == 'Value' ]
	if not value:
		return node[ 'props' ].get( 'DefaultValue', 'False' ) == 'True'
	v = graph[ 'nodes' ].get( value[ 0 ] )
	for _ in range( 32 ):

		# through reroutes to the static bool feeding the switch
		if v is None:
			return None
		c = v[ 'cls' ]
		if c == 'MaterialExpressionStaticBoolParameter':
			return switches.get( unquote( v[ 'props' ].get( 'ParameterName', '' ) ) )
		if c == 'MaterialExpressionStaticBool':
			return v[ 'props' ].get( 'Value', 'False' ) == 'True'
		if c not in ( 'MaterialExpressionNamedRerouteUsage', 'MaterialExpressionNamedRerouteDeclaration', 'MaterialExpressionReroute' ) or not v[ 'inputs' ]:
			return None
		v = graph[ 'nodes' ].get( v[ 'inputs' ][ 0 ][ 1 ] )

	return None


def reached_texture_params( base, switches ):

	"""( texture parameters reached from the material outputs, texture parameters anywhere in its graphs ).

	Walks from the outputs through reroutes and into material functions (all of a called function's
	outputs, and all the call's inputs: conservative), following only the live branch of a static
	switch whose value is known. Anything it can't decide counts as reached, so a texture is only
	ever dropped when every path to it goes through a switch that is off.
	"""
	present, reached = set(), set()
	done = set()

	def collect( asset ):

		# every texture parameter of a graph and the functions it calls, reached or not
		g = graph_of( asset )
		if g is None or asset.get_path_name() in done:
			return g is not None
		done.add( asset.get_path_name() )
		ok = True
		for n in g[ 'nodes' ].values():
			if n[ 'cls' ] in TEXTURE_PARAM_CLASSES:
				present.add( unquote( n[ 'props' ].get( 'ParameterName', '' ) ) )
			elif n[ 'cls' ] == 'MaterialExpressionMaterialFunctionCall':
				fn = function_of( n )
				ok = ( fn is not None and collect( fn ) ) and ok
			elif n[ 'cls' ] == 'MaterialExpressionMaterialAttributeLayers':
				ok = False
		return ok

	if not collect( base ):
		return set( present ), present, False
	g0 = graph_of( base )
	if not g0[ 'roots' ]:
		return set( present ), present, False

	seen = set()
	stack = [ ( base, r ) for r in g0[ 'roots' ] ]
	while stack:

		asset, name = stack.pop()
		key = ( asset.get_path_name(), name )
		if key in seen:
			continue
		seen.add( key )
		g = graph_of( asset )
		n = g[ 'nodes' ].get( name )
		if n is None:
			continue
		cls = n[ 'cls' ]
		if cls in TEXTURE_PARAM_CLASSES:
			reached.add( unquote( n[ 'props' ].get( 'ParameterName', '' ) ) )
		if cls in ( 'MaterialExpressionStaticSwitchParameter', 'MaterialExpressionStaticSwitch' ):

			on = switch_value( g, n, switches )
			if on is not None:

				# StaticSwitch(Parameter): A = True, B = False
				stack += [ ( asset, r ) for k, r in n[ 'inputs' ] if k in ( 'Value', 'A' if on else 'B' ) ]
				continue

		elif cls == 'MaterialExpressionMaterialFunctionCall':

			fn = function_of( n )
			fg = graph_of( fn ) if fn is not None else None
			if fg is not None:
				stack += [ ( fn, r ) for r in fg[ 'roots' ] ]

		stack += [ ( asset, r ) for _, r in n[ 'inputs' ] ]

	return reached, present, True


# ---- material resolution

def base_of( m ):

	try:
		return m.get_base_material()
	except Exception:
		pass
	while isinstance( m, unreal.MaterialInstance ):
		m = m.get_editor_property( 'parent' )
	return m


def chain_of( m ):

	out = []
	while m is not None:
		out.append( path_of( m ) )
		m = m.get_editor_property( 'parent' ) if isinstance( m, unreal.MaterialInstance ) else None
	return out


def static_switches( m, base ):

	out = {}
	try:
		names = MEL.get_static_switch_parameter_names( base )
	except Exception:
		names = []
	for n in names:
		try:
			out[ str( n ) ] = bool( MEL.get_material_instance_static_switch_parameter_value( m, n ) if isinstance( m, unreal.MaterialInstance ) else MEL.get_static_switch_parameter_value( base, n ) )
		except Exception:
			pass
	return out


def scalar_vector_params( m, base ):

	scalars, vectors = {}, {}
	inst = isinstance( m, unreal.MaterialInstance )
	try:
		for n in MEL.get_scalar_parameter_names( base ):
			v = MEL.get_material_instance_scalar_parameter_value( m, n ) if inst else MEL.get_material_default_scalar_parameter_value( base, n )
			scalars[ str( n ) ] = round( v, 5 )
	except Exception:
		pass
	try:
		for n in MEL.get_vector_parameter_names( base ):
			v = MEL.get_material_instance_vector_parameter_value( m, n ) if inst else MEL.get_material_default_vector_parameter_value( base, n )
			vectors[ str( n ) ] = plain( v )
	except Exception:
		pass
	return scalars, vectors


def resolve_material( m ):

	"""The material's textures, resolved through the instance chain and pruned by static switches."""
	base = base_of( m )
	info = { 'material': path_of( m ), 'chain': chain_of( m ), 'base': path_of( base ) }
	if base is None:
		info[ 'error' ] = 'no base material'
		return info
	switches = static_switches( m, base )
	info[ 'switches' ] = switches
	try:
		names = [ str( n ) for n in MEL.get_texture_parameter_names( base ) ]
	except Exception as ex:
		names = []
		info[ 'error' ] = 'texture parameter names: %s' % ex
	reached, present, walked = reached_texture_params( base, switches )
	if not walked:
		info[ 'notes' ] = [ 'graph not fully readable: every texture parameter kept' ]
	textures, unused = {}, {}
	for n in names:
		try:
			tex = MEL.get_material_instance_texture_parameter_value( m, n ) if isinstance( m, unreal.MaterialInstance ) else MEL.get_material_default_texture_parameter_value( base, n )
		except Exception:
			tex = None
		t = texture_info( tex )
		if t is None:
			continue
		t[ 'role' ] = texture_role( n, t )
		if walked and n in present:
			t[ 'reach' ] = 'graph'
			( textures if n in reached else unused )[ n ] = t
		else:
			t[ 'reach' ] = 'unknown'
			textures[ n ] = t
	info[ 'textures' ] = textures
	if unused:
		info[ 'unusedTextures' ] = unused
	return info


# ---- Blueprint components

def components_of( bp ):

	"""{ variable name: ( component template, parent variable name ) }."""
	sds = unreal.get_engine_subsystem( unreal.SubobjectDataSubsystem )
	handles = sds.k2_gather_subobject_data_for_blueprint( bp )
	entries = []
	for h in handles:
		d = SUB.get_data( h )
		try:
			obj = SUB.get_object_for_blueprint( d, bp )
		except Exception:
			obj = SUB.get_object( d )
		if obj is None or not isinstance( obj, unreal.ActorComponent ):
			continue
		entries.append( ( h, d, obj, str( SUB.get_variable_name( d ) ) ) )
	out = {}
	for h, d, obj, name in entries:
		parent = None
		for h2, _, _, name2 in entries:
			try:
				if h2 != h and SUB.is_attached_to( d, h2 ):
					parent = name2
					break
			except Exception:
				break
		out[ name ] = ( obj, parent )
	return out


def components_from_references( bp_path ):

	"""components_of for a Blueprint whose parent class isn't in the project (its components can't be
	read): components rebuilt from the groom assets, their <groom>_Binding and the face mesh its package
	refers to. Component settings (visibility, transform, overrides) are unknown: the defaults."""
	options = unreal.AssetRegistryDependencyOptions( include_soft_package_references = True, include_hard_package_references = True )
	out = {}
	for dep in sorted( str( d ) for d in REGISTRY.get_dependencies( bp_path, options ) or [] ):

		if not dep.startswith( '/Game/' ):
			continue
		short = dep.split( '/' )[ -1 ]
		if '/Grooms/' not in dep and '/Hair/' not in dep and 'facemesh' not in short.lower():
			continue
		asset = unreal.load_asset( dep )
		if isinstance( asset, unreal.GroomAsset ):

			c = unreal.new_object( unreal.GroomComponent )
			c.set_editor_property( 'groom_asset', asset )
			binding = unreal.load_asset( dep + '_Binding' )
			if binding is not None:
				c.set_editor_property( 'binding_asset', binding )
			out[ short ] = ( c, 'Face' )

		elif isinstance( asset, unreal.SkeletalMesh ):

			c = unreal.new_object( unreal.SkeletalMeshComponent )
			c.set_editor_property( 'skeletal_mesh_asset', asset )
			out[ 'Face' ] = ( c, 'Body' )

	return out


def slot_kind( slot ):

	s = slot.lower()
	for k in ( 'eyeleft', 'eyeright', 'eyeshell', 'eyelashesshadow', 'eyelashes', 'eyeedge', 'teeth', 'saliva', 'cartilage' ):
		if s.startswith( k ):
			return k
	if s.startswith( 'head' ):
		return 'head'
	return 'other'


def slot_lod( slot ):

	m = re.search( 'lod(\\d+)', slot, re.I )
	return int( m.group( 1 ) ) if m else 0


def face_materials( comp ):

	mesh = prop( comp, 'skeletal_mesh_asset', 'skeletal_mesh' )
	slots = []
	if mesh is not None:
		for i, sm in enumerate( prop( mesh, 'materials' ) or [] ):
			slots.append( ( str( prop( sm, 'material_slot_name' ) ), prop( sm, 'material_interface' ) ) )
	overrides = prop( comp, 'override_materials' ) or []
	out = []
	for i, ( slot, m ) in enumerate( slots ):
		over = overrides[ i ] if i < len( overrides ) else None
		out.append( { 'slot': slot, 'kind': slot_kind( slot ), 'lod': slot_lod( slot ), 'override': over is not None,
			'mat': over if over is not None else m } )
	return path_of( mesh ), out


def groom_material( comp, asset ):

	overrides = [ m for m in ( prop( comp, 'override_materials' ) or [] ) if m is not None ]
	if overrides:
		return overrides[ 0 ], True
	for g in prop( asset, 'hair_groups_materials' ) or []:
		m = prop( g, 'material' )
		if m is not None:
			return m, False
	return None, False


def read_bp( bp_path, by_references = False ):

	bp = unreal.load_asset( bp_path )
	if bp is None and not by_references:
		return None
	comps = components_of( bp ) if bp is not None else {}
	referenced = by_references and not comps
	if referenced:
		comps = components_from_references( bp_path )
	entry = { 'bp': bp_path, 'components': {}, 'grooms': [], 'materials': [], 'faceSlots': [], 'eyes': {}, 'blink': {}, 'notes': [] }
	if referenced:
		entry[ 'notes' ].append( 'components rebuilt from the assets the BP refers to (its parent class does not load in this project)' )
	# the Unreal project it was read from (AS_MH, or the scratch project over MHbackup): the texture and
	# groom exports must run there too
	entry[ 'project' ] = os.path.splitext( os.path.basename( unreal.Paths.get_project_file_path() ) )[ 0 ]
	for name, ( c, parent ) in sorted( comps.items() ):
		entry[ 'components' ][ name ] = c.get_class().get_name()

	for name, ( c, parent ) in sorted( comps.items() ):

		if c.get_class().get_name() != 'GroomComponent':
			continue
		asset = prop( c, 'groom_asset' )
		if asset is None:

			entry[ 'emptyGroomComponents' ] = entry.get( 'emptyGroomComponents', [] ) + [ name ]
			continue

		g = { 'component': name, 'asset': path_of( asset ), 'binding': path_of( prop( c, 'binding_asset' ) ),
			'visible': bool( prop( c, 'visible', 'b_visible' ) ), 'hiddenInGame': bool( prop( c, 'hidden_in_game' ) ),
			'parent': parent }
		# where the component puts the groom relative to its parent (the Face): Unreal draws it there
		loc, rot, scl = prop( c, 'relative_location' ), prop( c, 'relative_rotation' ), prop( c, 'relative_scale3d' )
		xf = { 'location': [ round( loc.x, 3 ), round( loc.y, 3 ), round( loc.z, 3 ) ] if loc else None,
			'rotation': [ round( rot.roll, 3 ), round( rot.pitch, 3 ), round( rot.yaw, 3 ) ] if rot else None,
			'scale': [ round( scl.x, 4 ), round( scl.y, 4 ), round( scl.z, 4 ) ] if scl else None,
			'socket': str( prop( c, 'attach_socket_name' ) or '' ) or None }
		if xf[ 'location' ] != [ 0, 0, 0 ] or xf[ 'rotation' ] != [ 0, 0, 0 ] or xf[ 'scale' ] != [ 1, 1, 1 ] or xf[ 'socket' ] not in ( None, 'None' ):
			g[ 'transform' ] = xf
		g[ 'kind' ] = groom_kind( asset.get_name() )
		if g[ 'kind' ] == 'hair' and re.search( 'mustache|moustache|beard|goatee|stubble|sideburn|lash|brow', asset.get_name(), re.I ):
			entry[ 'notes' ].append( 'scalp groom %s: its name reads as a facial groom to HairStrands.js, name its .hair file without that word' % asset.get_name() )
		g[ 'points' ] = POINTS[ g[ 'kind' ] ]
		m, over = groom_material( c, asset )
		if m is not None:
			base = base_of( m )
			scalars, vectors = scalar_vector_params( m, base )
			g[ 'material' ] = { 'material': path_of( m ), 'override': over, 'scalars': scalars, 'vectors': vectors }
		entry[ 'grooms' ].append( g )

	face = comps.get( 'Face' )
	if face is None:
		face = next( ( v for k, v in comps.items() if 'face' in k.lower() and v[ 0 ].get_class().get_name() == 'SkeletalMeshComponent' ), None )
	if face is None:
		entry[ 'notes' ].append( 'no Face SkeletalMeshComponent' )
		return entry

	mesh, slots = face_materials( face[ 0 ] )
	entry[ 'faceMesh' ] = mesh
	resolved = {}
	for s in slots:
		entry[ 'faceSlots' ].append( { 'slot': s[ 'slot' ], 'kind': s[ 'kind' ], 'material': path_of( s[ 'mat' ] ), 'override': s[ 'override' ] } )

	def resolve( s ):

		key = s[ 'mat' ].get_path_name()
		if key not in resolved:
			resolved[ key ] = resolve_material( s[ 'mat' ] )
		r = dict( resolved[ key ] )
		r[ 'slot' ] = s[ 'slot' ]
		r[ 'override' ] = s[ 'override' ]
		return r

	heads = [ s for s in slots if s[ 'kind' ] == 'head' and s[ 'mat' ] is not None ]
	heads.sort( key = lambda s: s[ 'lod' ] )
	if heads:
		entry[ 'materials' ].append( dict( resolve( heads[ 0 ] ), component = 'Face' ) )
		for s in heads[ 1: ]:
			if s[ 'mat' ] != heads[ 0 ][ 'mat' ]:
				entry[ 'notes' ].append( 'head LOD slot %s uses %s (LOD0: %s)' % ( s[ 'slot' ], path_of( s[ 'mat' ] ), path_of( heads[ 0 ][ 'mat' ] ) ) )
	else:
		entry[ 'notes' ].append( 'no head slot on the Face mesh' )

	for kind, key in ( ( 'eyeleft', 'left' ), ( 'eyeright', 'right' ) ):
		eyes = sorted( [ s for s in slots if s[ 'kind' ] == kind and s[ 'mat' ] is not None ], key = lambda s: s[ 'lod' ] )
		if eyes:
			entry[ 'eyes' ][ key ] = resolve( eyes[ 0 ] )
	teeth = sorted( [ s for s in slots if s[ 'kind' ] == 'teeth' and s[ 'mat' ] is not None ], key = lambda s: s[ 'lod' ] )
	entry[ 'teethMaterial' ] = path_of( teeth[ 0 ][ 'mat' ] ) if teeth else None
	if entry[ 'materials' ]:
		entry[ 'blink' ] = { n: t for n, t in entry[ 'materials' ][ 0 ][ 'textures' ].items() if t[ 'role' ] == 'animated' }
	summarise( entry )
	return entry


# the parameters of MetaHuman's baked skin / eye materials the build takes, first found wins:
# M_skin_unified_baked (its VT variants when "Use Virtual Texture" is on, MetaMike), the older
# M_Head_Baked (*_MAIN, roughness only: Mike) and a custom M_Face (Base_Color / Normal: NNP_CH2, PNN_CH1)
FACE_MAPS = { 'baseColor': [ 'Basecolor Baked', 'Basecolor Baked VT', 'Color_MAIN', 'Base_Color', 'Basecolor', 'BaseColor' ],
	'normal': [ 'Normal Baked', 'Normal Baked VT', 'Normal_MAIN', 'Normal' ], 'srmf': [ 'SRMF Baked', 'SRMF Baked VT', 'SRMF' ],
	'roughness': [ 'Roughness_MAIN' ], 'scatter': [ 'Scatter Baked', 'Scatter Baked VT' ] }
EYE_MAPS = { 'irisBC': [ 'Iris Basecolor Baked' ], 'irisN': [ 'Iris Normal Baked' ], 'scleraBC': [ 'Sclera Basecolor Baked' ],
	'scleraN': [ 'Sclera Normal Baked' ] }


def pick( textures, table ):

	"""{ role: texture asset } from the kept textures; flat placeholders (T_Flat_*) count as missing."""
	out = {}
	for role, names in table.items():
		for n in names:
			t = textures.get( n )
			if t and not re.search( '/T_Flat_|/T_BW_', t[ 'asset' ] ):
				out[ role ] = t[ 'asset' ]
				break
	return out


def summarise( e ):

	"""The few textures the build uses, so later steps don't dig through every parameter."""
	head = e[ 'materials' ][ 0 ] if e[ 'materials' ] else None
	e[ 'faceMaps' ] = pick( head[ 'textures' ], FACE_MAPS ) if head else {}
	for role in ( 'baseColor', 'normal' ):
		if role not in e[ 'faceMaps' ]:
			e[ 'notes' ].append( 'face material has no %s map' % role )
	if 'srmf' not in e[ 'faceMaps' ] and 'roughness' not in e[ 'faceMaps' ]:
		e[ 'notes' ].append( 'face material has no SRMF / roughness map' )
	left = e[ 'eyes' ].get( 'left' )
	e[ 'eyeMaps' ] = pick( left[ 'textures' ], EYE_MAPS ) if left else {}
	if len( e[ 'eyeMaps' ] ) < len( EYE_MAPS ):
		e[ 'notes' ].append( 'eye material %s has no baked iris / sclera maps (%s)' % ( ( left or {} ).get( 'material' ), ', '.join( sorted( e[ 'eyeMaps' ] ) ) or 'none' ) )
	cm1 = e[ 'blink' ].get( 'Basecolor Animated Delta cm1' )
	e[ 'blinkCM1' ] = cm1[ 'asset' ] if cm1 and '/T_Flat_' not in cm1[ 'asset' ] else None
	visible = [ g for g in e[ 'grooms' ] if g[ 'visible' ] and not g[ 'hiddenInGame' ] ]
	kinds = [ g[ 'kind' ] for g in visible ]
	if 'lashes' not in kinds:
		e[ 'notes' ].append( 'no visible lash groom' )
	for k in ( 'hair', 'brows', 'lashes', 'beard', 'mustache' ):
		if kinds.count( k ) > 1:
			e[ 'notes' ].append( '%d visible %s grooms' % ( kinds.count( k ), k ) )


def summary( e ):

	"""The parts two BPs must agree on, for the BP_<C> / BP_<C>_NPC comparison."""
	return {
		'grooms': sorted( ( g[ 'asset' ] or '', g[ 'visible' ], ( g.get( 'material' ) or {} ).get( 'material' ) ) for g in e[ 'grooms' ] ),
		'faceSlots': sorted( ( s[ 'slot' ], s[ 'material' ] ) for s in e[ 'faceSlots' ] ),
	}


def blueprints_in( folder ):

	"""( main BP, NPC BP ) object paths in a character folder (not its subfolders), either may be None.

	Folder and BP names don't always match (Arab_M_1: BP_Arab_M1, African_M_1: BP_African_M1 and
	BP_African_M01_NPC, MetaMike: BP_Mike): BP_<folder> if it exists, else the only other BP.
	"""
	names = []
	for a in REGISTRY.get_assets_by_path( folder, False ):
		cls = a.get_editor_property( 'asset_class_path' )
		cls = str( cls.get_editor_property( 'asset_name' ) ) if cls is not None else ''
		name = str( a.get_editor_property( 'asset_name' ) )
		if cls == 'Blueprint' and name.startswith( 'BP_' ):
			names.append( name )
	c = folder.split( '/' )[ -1 ]
	mains = [ n for n in names if not n.endswith( '_NPC' ) ]
	npcs = [ n for n in names if n.endswith( '_NPC' ) ]
	main = 'BP_' + c if 'BP_' + c in mains else mains[ 0 ] if len( mains ) == 1 else None
	npc = 'BP_%s_NPC' % c if 'BP_%s_NPC' % c in npcs else npcs[ 0 ] if len( npcs ) == 1 else None
	path = lambda n: '%s/%s' % ( folder, n ) if n else None
	return path( main ), path( npc ), names


# characters whose BP_<C> has an empty Hair component while its _NPC BP wears a scalp groom of their own
# folder: that groom is taken from the NPC BP's references ({ character: groom asset names }). Pilot_F_2's
# NPC also has a `Tail` component: the same groom again, under another asset name.
NPC_HAIR = { 'Pilot_F_2': [ 'Hair_L_HighPonytail' ] }


def add_npc_hair( entry, npc_path, wanted ):

	npc = read_bp( npc_path, by_references = True )
	for g in ( npc or {} ).get( 'grooms', [] ):
		if g[ 'kind' ] == 'hair' and g[ 'asset' ].split( '/' )[ -1 ] in wanted:
			entry[ 'grooms' ].append( g )
			entry[ 'notes' ].append( 'scalp groom %s taken from %s (the main BP has an empty Hair component)' % ( g[ 'asset' ], npc_path ) )


def character( root, c ):

	main, npc_path, names = blueprints_in( '%s/%s' % ( root, c ) )
	entry = read_bp( main or npc_path, by_references = not main ) if ( main or npc_path ) else None
	if entry is None:
		return { 'error': 'no usable BP in the folder (found: %s)' % ( ', '.join( names ) or 'none' ) }
	if not main:

		entry[ 'notes' ].append( 'only an NPC BP: %s' % npc_path )
		if not entry[ 'components' ]:
			entry[ 'error' ] = '%s has no readable components (its parent class does not load in this project)' % npc_path
		return entry

	if npc_path is None:
		entry[ 'notes' ].append( 'no NPC BP' )
		return entry
	if c in NPC_HAIR:
		add_npc_hair( entry, npc_path, NPC_HAIR[ c ] )
	npc = None
	try:
		npc = read_bp( npc_path )
	except Exception as ex:
		entry[ 'notes' ].append( '%s unreadable: %s' % ( npc_path, ex ) )
	if npc is not None and not npc[ 'components' ]:
		entry[ 'notes' ].append( '%s has no readable components (its parent class does not load in this project): not compared' % npc_path )
	elif npc is not None:
		a, b = summary( entry ), summary( npc )
		for k in a:
			if a[ k ] != b[ k ]:
				entry[ 'notes' ].append( '%s differs in %s: %s' % ( npc_path, k, json.dumps( sorted( set( map( str, b[ k ] ) ) ^ set( map( str, a[ k ] ) ) ) ) ) )
		entry[ 'npc' ] = { 'bp': npc[ 'bp' ], 'components': npc[ 'components' ] }
	return entry


ROOT = arg( 'ManifestRoot', '/Game/Metahumans' )
OUT = arg( 'ManifestOut', 'characters.manifest.json' )
CHARS = arg( 'ManifestChars', 'all' )
if CHARS.lower() == 'all':
	names = sorted( p.split( '/' )[ -1 ] for p in REGISTRY.get_sub_paths( ROOT, False ) )
	CHARS = [ n for n in names if n.lower() != 'common' ]
else:
	CHARS = [ c for c in CHARS.split( ',' ) if c ]

manifest = {}
if os.path.exists( OUT ):
	with open( OUT ) as f:
		manifest = json.load( f )

def write():

	os.makedirs( os.path.dirname( os.path.abspath( OUT ) ), exist_ok = True )
	with open( OUT, 'w' ) as f:
		json.dump( { k: manifest[ k ] for k in sorted( manifest ) }, f, indent = 1 )


for c in CHARS:

	try:
		e = character( ROOT, c )
	except Exception as ex:
		e = { 'error': str( ex ) }
	manifest[ c ] = e
	write()   # after every character: a crash (out of memory) keeps what is done
	unreal.SystemLibrary.collect_garbage()   # every BP loads its meshes, grooms and 8K maps
	if 'error' in e:
		unreal.log_error( '[Manifest] %s: %s' % ( c, e[ 'error' ] ) )
		continue
	short = lambda p: ( p or '?' ).split( '/' )[ -1 ]
	log( '%s: grooms %s | face %s | eyes %s | notes %d' % ( c,
		', '.join( short( g[ 'asset' ] ) + ( '' if g[ 'visible' ] else ' (hidden)' ) for g in e[ 'grooms' ] ),
		', '.join( '%s=%s' % ( k, short( v ) ) for k, v in e.get( 'faceMaps', {} ).items() ),
		', '.join( '%s=%s' % ( k, short( v ) ) for k, v in e.get( 'eyeMaps', {} ).items() ) or 'none',
		len( e[ 'notes' ] ) ) )

write()
if not T3D_KEEP:
	shutil.rmtree( T3D_DIR, ignore_errors = True )
log( 'wrote %s (%d characters, %d material graphs read)' % ( OUT, len( manifest ), len( GRAPHS ) ) )
