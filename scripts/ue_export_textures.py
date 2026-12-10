"""
Exports Unreal Texture2D assets to image files at their full source resolution (e.g. a MetaHuman's
baked T_Head_BC / T_Head_N / T_Head_SRMF), headless:

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -TexAssets=/Game/Metahumans/Kioko/Face/Baked/T_Head_BC,/Game/Metahumans/Kioko/Face/Baked/T_Head_N ^
    -TexOut=O:/tmp/kioko -TexFormat=png

Each texture lands in <TexOut>/<asset name>.<TexFormat> (png, tga or exr). For many textures, or
several with the same asset name, pass -TexList=<file> instead: one texture per line,
`<asset path> [<output name> [<format>]]` (e.g. `/Game/Metahumans/Bellman/Face/Baked/T_EyeIrisL_BC Bellman_Iris_BC`; a format
there overrides -TexFormat for that texture, e.g. exr for HDR ones). The exporter writes the
texture's source data, so the image is what was imported into Unreal (normal maps stay DirectX:
green = -Y; flip it for glTF, unless the log says `flipGreen True`: then the source is OpenGL). Memory
is freed every few textures (8K maps). Log lines start with [TexExport] (see -abslog=<file>).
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


ASSETS = [ ( a, None, None ) for a in arg( 'TexAssets', '' ).split( ',' ) if a ]
LIST = arg( 'TexList', '' )
if LIST:

	with open( LIST ) as f:

		for line in f:

			parts = line.split()
			if parts:

				ASSETS.append( ( parts[ 0 ], parts[ 1 ] if len( parts ) > 1 else None, parts[ 2 ].lower() if len( parts ) > 2 else None ) )

OUT = arg( 'TexOut', '.' )
FORMAT = arg( 'TexFormat', 'png' ).lower()

os.makedirs( OUT, exist_ok = True )
for i, ( path, out_name, fmt ) in enumerate( ASSETS ):

	tex = unreal.load_asset( path )
	if tex is None:

		unreal.log_error( '[TexExport] not found: ' + path )
		continue

	name = out_name or path.split( '/' )[ -1 ].split( '.' )[ 0 ]
	out = os.path.join( OUT, name + '.' + ( fmt or FORMAT ) )
	task = unreal.AssetExportTask()
	task.object = tex
	task.filename = out
	task.automated = True
	task.prompt = False
	task.replace_identical = True
	ok = unreal.Exporter.run_asset_export_task( task )
	size = os.path.getsize( out ) if os.path.exists( out ) else 0
	unreal.log( '[TexExport] %s -> %s (%s, %d bytes, %s, sRGB %s, flipGreen %s)' % ( path, out, 'ok' if ok and size else 'FAILED', size,
		tex.get_editor_property( 'compression_settings' ), tex.get_editor_property( 'srgb' ), tex.get_editor_property( 'flip_green_channel' ) ) )
	tex = None
	if i % 6 == 5:
		unreal.SystemLibrary.collect_garbage()
