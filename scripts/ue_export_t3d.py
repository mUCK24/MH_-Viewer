"""
Exports Unreal assets (materials, material functions, ...) as T3D text, headless. T3D holds every
expression with all its links, including named reroutes and function inputs, which the
MaterialEditingLibrary API doesn't expose; print the trees with scripts/t3d-graph.cjs:

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -T3DAssets=/Game/MetaHumans/Common/Lookdev_UHM/Eye/Materials/M_eye_eyeball_unified,... ^
    -T3DOut=O:/tmp/eye

  node scripts/t3d-graph.cjs O:/tmp/eye/M_eye_eyeball_unified.t3d [root name | text] [depth]

Each asset lands in <T3DOut>/<asset name>.t3d. Log lines start with [T3D] (see -abslog=<file>).
From Git Bash, set MSYS_NO_PATHCONV=1 or /Game/... is rewritten into a Windows path.
"""

import os
import sys

import unreal


def arg( name, default ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
	return default


OUT = arg( 'T3DOut', '.' )
os.makedirs( OUT, exist_ok = True )
for path in [ a for a in arg( 'T3DAssets', '' ).split( ',' ) if a ]:

	a = unreal.load_asset( path )
	out = os.path.join( OUT, path.split( '/' )[ -1 ] + '.t3d' )
	for exporter_class in [ 'ObjectExporterT3D', 'MaterialFunctionExporterT3D' ]:

		cls = getattr( unreal, exporter_class, None )
		if cls is None:
			unreal.log( '[T3D] no exporter class ' + exporter_class )
			continue
		task = unreal.AssetExportTask()
		task.object = a
		task.filename = out
		task.automated = True
		task.prompt = False
		task.replace_identical = True
		task.exporter = cls()
		ok = unreal.Exporter.run_asset_export_task( task )
		size = os.path.getsize( out ) if os.path.exists( out ) else 0
		unreal.log( '[T3D] %s via %s -> %s (%s, %d bytes)' % ( path, exporter_class, out, ok, size ) )
		if ok and size:
			break
