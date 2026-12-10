"""
Exports a body AnimSequence (e.g. a MetaHuman idle) as FBX, the source of the viewer's /Animations
clips: keep it in Animations/Source and convert it with scripts/fbx2glb.mjs (a .glb a tenth the size
that loads in milliseconds; FBXLoader took seconds):

  node scripts/fbx2glb.mjs "Animations/Source/MetaHuman Idle.fbx" "Animations/MetaHuman Idle.glb"

The viewer retargets FBX clips by bone name (src/viewer/Retarget.js), so the MetaHuman body skeleton
names (pelvis, spine_01, ...) line up with the exported characters directly.

Run headless (the project is only read):

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -AnimAsset=/MetaHumanCharacter/Optional/Animation/TemplateAnimations/Technical_Loops/Idle/mhc_mh001_fmn_b_idle ^
    -AnimOut=<repo>/Animations/Source/MetaHuman_Idle.fbx [-AnimInspect]

-AnimInspect only logs the asset (class, length, frame rate, skeleton, bone tracks). The log goes to
<Project>/Saved/Logs, not the console. From Git Bash set MSYS_NO_PATHCONV=1.
"""

import sys

import unreal


def arg( name, default=None ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
		if default in ( None, False ) and a.lower() == '-' + name.lower():
			return True
	return default


ASSET = arg( 'AnimAsset' )
OUT = arg( 'AnimOut', 'anim.fbx' )
INSPECT = arg( 'AnimInspect', False ) is True
log = lambda m: unreal.log( f'[AnimFbx] {m}' )

asset = unreal.load_asset( ASSET ) if ASSET else None
if not isinstance( asset, unreal.AnimSequence ):
	unreal.log_error( f'[AnimFbx] {ASSET} is not a loadable AnimSequence' )
	raise SystemExit( 1 )

lib = unreal.AnimationLibrary
length = lib.get_sequence_length( asset )
frames = lib.get_num_frames( asset )
skeleton = asset.get_editor_property( 'skeleton' )
bones = [ str( b ) for b in lib.get_animation_track_names( asset ) ]
log( f'{ASSET}: {length:.3f} s, {frames} frames, skeleton {skeleton.get_path_name() if skeleton else None}, {len( bones )} bone tracks' )
log( 'bones: ' + ', '.join( bones[ :30 ] ) + ( ' ...' if len( bones ) > 30 else '' ) )

if INSPECT:
	raise SystemExit( 0 )

options = unreal.FbxExportOption()
options.set_editor_property( 'ascii', False )
options.set_editor_property( 'collision', False )
options.set_editor_property( 'level_of_detail', False )
options.set_editor_property( 'export_morph_targets', False )
options.set_editor_property( 'export_preview_mesh', False )

task = unreal.AssetExportTask()
task.set_editor_property( 'object', asset )
task.set_editor_property( 'filename', OUT )
task.set_editor_property( 'exporter', unreal.AnimSequenceExporterFBX() )
task.set_editor_property( 'automated', True )
task.set_editor_property( 'prompt', False )
task.set_editor_property( 'replace_identical', True )
task.set_editor_property( 'options', options )

if not unreal.Exporter.run_asset_export_task( task ):
	unreal.log_error( f'[AnimFbx] export failed: {[ str( e ) for e in task.get_editor_property( "errors" ) ]}' )
	raise SystemExit( 1 )
log( f'wrote {OUT}' )
