"""
Dumps a SkeletalMesh's LOD0 triangles (positions, UVs, material index) for scripts/bind-groom.mjs, headless:

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" -EnablePlugins=GeometryScripting ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -MeshBindings=/Game/Metahumans/CineMale03/Grooms/Art_SKM_CineMale03_FaceMesh_Binding:CineMale03 -MeshOut=Y:/MH_Build/heads

Each <GroomBindingAsset>:<name> writes the binding's two meshes, <name>_src.tri (Source Skeletal Mesh)
and <name>_dst.tri (Target Skeletal Mesh); a binding without a source mesh is only logged (its groom was
made on the target). Through Geometry Script, as the FBX exporter needs a GPU (it crashes with -nullrhi).
From Git Bash, set MSYS_NO_PATHCONV=1. Reads only; log lines start with [MeshDump].

Output, per triangle (64 bytes, little endian): int32 material index, float32[9] positions (component
space: cm, Z up), float32[6] UVs.
"""

import os
import struct
import sys

import unreal


def arg( name, default ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
	return default


OUT = arg( 'MeshOut', '.' )
QUERIES = unreal.GeometryScript_MeshQueries


def dump( mesh, file ):

	dynamic = unreal.DynamicMesh()
	unreal.GeometryScript_AssetUtils.copy_mesh_from_skeletal_mesh( mesh, dynamic, unreal.GeometryScriptCopyMeshFromAssetOptions(), unreal.GeometryScriptMeshReadLOD() )
	count = 0
	with open( file, 'wb' ) as f:

		for t in range( QUERIES.get_num_triangle_i_ds( dynamic ) ):

			if not QUERIES.is_valid_triangle_id( dynamic, t ):
				continue
			_, a, b, c = QUERIES.get_triangle_positions( dynamic, t )
			ua, ub, uc, has_uv = QUERIES.get_triangle_u_vs( dynamic, 0, t )
			if not has_uv:
				continue
			material, _ = unreal.GeometryScript_Materials.get_triangle_material_id( dynamic, t )
			f.write( struct.pack( '<i15f', material, a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, ua.x, ua.y, ub.x, ub.y, uc.x, uc.y ) )
			count += 1

	unreal.log( '[MeshDump] %s -> %s (%d triangles)' % ( mesh.get_path_name(), file, count ) )


os.makedirs( OUT, exist_ok = True )
for spec in [ s for s in arg( 'MeshBindings', '' ).split( ',' ) if s ]:

	path, _, name = spec.partition( ':' )
	binding = unreal.load_asset( path )
	if binding is None:

		unreal.log_error( '[MeshDump] not found: ' + path )
		continue

	source = binding.get_editor_property( 'source_skeletal_mesh' )
	if source is None:

		unreal.log( '[MeshDump] %s: no source mesh' % path )
		continue

	dump( source, os.path.join( OUT, name + '_src.tri' ) )
	dump( binding.get_editor_property( 'target_skeletal_mesh' ), os.path.join( OUT, name + '_dst.tri' ) )
