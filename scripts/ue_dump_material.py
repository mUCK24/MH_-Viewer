"""
Dumps Unreal materials, material functions and material instances to JSON (node graph,
connections, Custom-node HLSL, parameter values), headless, for porting shaders:

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -MatAssets=/Game/MetaHumans/Common/Lookdev_UHM/Eye/Materials/M_eye_eyeball_unified,... ^
    -MatOut=O:/tmp/eye

Each asset lands in <MatOut>/<asset name>.json. Log lines start with [MatDump] (see -abslog=<file>).
From Git Bash, set MSYS_NO_PATHCONV=1 or /Game/... is rewritten into a Windows path.
"""

import json
import os
import sys

import unreal

MEL = unreal.MaterialEditingLibrary


def arg( name, default ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
	return default


def plain( v ):

	"""Editor property value -> JSON-able."""
	if v is None or isinstance( v, ( bool, int, float, str ) ):
		return v
	if isinstance( v, ( list, tuple, unreal.Array ) ):
		return [ plain( x ) for x in v ]
	if isinstance( v, unreal.LinearColor ):
		return [ v.r, v.g, v.b, v.a ]
	if isinstance( v, unreal.Color ):
		return [ v.r, v.g, v.b, v.a ]
	if isinstance( v, ( unreal.Vector, unreal.Vector4, unreal.Vector2D ) ):
		return [ getattr( v, c ) for c in ( 'x', 'y', 'z', 'w' ) if hasattr( v, c ) ]
	if isinstance( v, unreal.Name ):
		return str( v )
	if isinstance( v, unreal.Object ):
		return v.get_path_name()
	if isinstance( v, unreal.EnumBase ):
		return str( v )
	return str( v )


# properties worth reading on expressions (missing ones are skipped)
PROPS = [
	'parameter_name', 'group', 'sort_priority', 'default_value', 'const_a', 'const_b', 'r', 'g', 'b', 'a',
	'constant', 'texture', 'sampler_type', 'material_function', 'code', 'output_type', 'description',
	'inputs', 'additional_outputs', 'input_name', 'input_type', 'preview_value', 'use_preview_value_as_default',
	'output_name', 'sort_priority', 'coordinate_index', 'u_tiling', 'v_tiling', 'mask_r', 'mask_g', 'mask_b',
	'mask_a', 'r_mask', 'g_mask', 'b_mask', 'a_mask', 'clamp_min', 'clamp_max', 'min_default', 'max_default',
	'slider_min', 'slider_max', 'channel_names', 'is_default_enabled', 'default_value', 'exponent_in',
	'base_reflect_fraction_in', 'normal_index', 'world_position_shader_offset', 'const_coordinate',
	'period', 'speed_x', 'speed_y', 'texture_object', 'parameter_names', 'name', 'collection',
	'blend_mode', 'shading_model', 'mip_value_mode', 'transform_source_type', 'transform_type',
	'clamp_mode', 'min', 'max', 'feature_level', 'stage', 'node_description', 'automatically_set_usage_in_editor',
	'declaration', 'node_color', 'shading_model', 'rotation_angle', 'center_x', 'center_y', 'speed',
	'const_b', 'bias', 'scale', 'switch_value', 'default_value', 'swizzle', 'in_base_reflect_fraction'
]


def expression_info( owner, e, index_of ):

	info = { 'id': index_of[ e.get_name() ], 'name': e.get_name(), 'class': e.get_class().get_name(), 'props': {}, 'inputs': [] }
	for p in PROPS:
		try:
			v = e.get_editor_property( p )
		except Exception:
			continue
		if v is None or v == '' or ( isinstance( v, ( list, unreal.Array ) ) and len( v ) == 0 ):
			continue
		info[ 'props' ][ p ] = plain( v )
	try:
		info[ 'pos' ] = [ e.get_editor_property( 'material_expression_editor_x' ), e.get_editor_property( 'material_expression_editor_y' ) ]
	except Exception:
		pass
	try:
		names = MEL.get_material_expression_input_names( e )
		nodes = MEL.get_inputs_for_material_expression( owner, e )
		for i, n in enumerate( nodes ):
			name = str( names[ i ] ) if i < len( names ) else str( i )
			if n is None:
				info[ 'inputs' ].append( { 'input': name, 'from': None } )
				continue
			out = ''
			try:
				out = str( MEL.get_input_node_output_name_for_material_expression( e, n ) )
			except Exception:
				pass
			info[ 'inputs' ].append( { 'input': name, 'from': index_of.get( n.get_name() ), 'fromName': n.get_name(), 'output': out } )
	except Exception as ex:
		info[ 'inputsError' ] = str( ex )
	return info


def expressions_of( owner ):

	"""All expressions whose outer is `owner` (material or material function)."""
	path = owner.get_path_name()
	found = []
	for e in unreal.ObjectIterator( unreal.MaterialExpression ):
		try:
			outer = e.get_outer()
		except Exception:
			continue
		if outer is not None and outer.get_path_name() == path:
			found.append( e )
	found.sort( key = lambda e: e.get_name() )
	return found


MATERIAL_PROPERTIES = [ 'MP_BASE_COLOR', 'MP_METALLIC', 'MP_SPECULAR', 'MP_ROUGHNESS', 'MP_ANISOTROPY', 'MP_EMISSIVE_COLOR',
	'MP_OPACITY', 'MP_OPACITY_MASK', 'MP_NORMAL', 'MP_TANGENT', 'MP_WORLD_POSITION_OFFSET', 'MP_SUBSURFACE_COLOR',
	'MP_CUSTOM_DATA0', 'MP_CUSTOM_DATA1', 'MP_AMBIENT_OCCLUSION', 'MP_REFRACTION', 'MP_PIXEL_DEPTH_OFFSET',
	'MP_SHADING_MODEL', 'MP_FRONT_MATERIAL', 'MP_DISPLACEMENT', 'MP_SURFACE_THICKNESS' ]


def dump_graph( owner, data ):

	exprs = expressions_of( owner )
	index_of = { e.get_name(): i for i, e in enumerate( exprs ) }
	data[ 'expressions' ] = [ expression_info( owner, e, index_of ) for e in exprs ]
	if isinstance( owner, unreal.Material ):
		roots = {}
		for p in MATERIAL_PROPERTIES:
			prop = getattr( unreal.MaterialProperty, p, None )
			if prop is None:
				continue
			try:
				n = MEL.get_material_property_input_node( owner, prop )
			except Exception:
				continue
			if n is None:
				continue
			out = ''
			try:
				out = str( MEL.get_material_property_input_node_output_name( owner, prop ) )
			except Exception:
				pass
			roots[ p ] = { 'from': index_of.get( n.get_name() ), 'fromName': n.get_name(), 'output': out }
		data[ 'roots' ] = roots


def material_settings( m ):

	s = {}
	for p in [ 'shading_model', 'blend_mode', 'two_sided', 'material_domain', 'subsurface_profile', 'translucency_lighting_mode',
		'refraction_method', 'use_material_attributes', 'opacity_mask_clip_value', 'tangent_space_normal' ]:
		try:
			s[ p ] = plain( m.get_editor_property( p ) )
		except Exception:
			pass
	return s


def instance_params( mi ):

	out = { 'parent': plain( mi.get_editor_property( 'parent' ) ) }
	for key, field in [ ( 'scalars', 'scalar_parameter_values' ), ( 'vectors', 'vector_parameter_values' ),
		( 'textures', 'texture_parameter_values' ), ( 'switches', 'static_parameters' ) ]:
		try:
			vals = mi.get_editor_property( field )
		except Exception:
			continue
		rows = []
		try:
			for v in vals:
				info = v.get_editor_property( 'parameter_info' )
				rows.append( [ str( info.get_editor_property( 'name' ) ), plain( v.get_editor_property( 'parameter_value' ) ) ] )
		except Exception as ex:
			rows.append( [ 'error', str( ex ) ] )
		out[ key ] = rows
	try:
		out[ 'subsurface_profile' ] = plain( mi.get_editor_property( 'subsurface_profile' ) )
	except Exception:
		pass
	for kind, fn in [ ( 'staticSwitches', 'get_static_switch_parameter_names' ) ]:
		try:
			names = getattr( MEL, fn )( mi )
			out[ kind ] = [ [ str( n ), MEL.get_material_instance_static_switch_parameter_value( mi, n ) ] for n in names ]
		except Exception:
			pass
	return out


def dump( path ):

	a = unreal.load_asset( path )
	if a is None:
		unreal.log_error( '[MatDump] not found: ' + path )
		return None
	data = { 'path': path, 'class': a.get_class().get_name() }
	if isinstance( a, unreal.MaterialInstance ):
		data[ 'instance' ] = instance_params( a )
	elif isinstance( a, unreal.Material ):
		data[ 'settings' ] = material_settings( a )
		dump_graph( a, data )
	elif isinstance( a, unreal.MaterialFunction ):
		try:
			data[ 'description' ] = a.get_editor_property( 'description' )
		except Exception:
			pass
		dump_graph( a, data )
	elif isinstance( a, unreal.SubsurfaceProfile ):
		s = a.get_editor_property( 'settings' )
		data[ 'settings' ] = {}
		for p in dir( s ):
			if p.startswith( '_' ):
				continue
			try:
				v = s.get_editor_property( p )
			except Exception:
				continue
			data[ 'settings' ][ p ] = plain( v )
	else:
		data[ 'note' ] = 'unsupported class'
	return data


ASSETS = [ a for a in arg( 'MatAssets', '' ).split( ',' ) if a ]
OUT = arg( 'MatOut', '.' )
os.makedirs( OUT, exist_ok = True )
for path in ASSETS:
	try:
		data = dump( path )
	except Exception as ex:
		unreal.log_error( '[MatDump] %s failed: %s' % ( path, ex ) )
		continue
	if data is None:
		continue
	out = os.path.join( OUT, path.split( '/' )[ -1 ].split( '.' )[ 0 ] + '.json' )
	with open( out, 'w' ) as f:
		json.dump( data, f, indent = 1 )
	unreal.log( '[MatDump] %s -> %s (%d expressions)' % ( path, out, len( data.get( 'expressions', [] ) ) ) )
