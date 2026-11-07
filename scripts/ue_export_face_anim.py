"""
Exports a MetaHuman face animation (AnimSequence) as blendshape curves for the viewer.

MetaHuman face animations carry one float curve per facial control (CTRL_expressions_*), the same
names the exported glTF heads use for their morph targets. This samples every curve at the clip's
frame rate and writes JSON:

  { "name", "fps", "frames", "duration", "skeleton",
    "curves": { "<curve name>": [ value per frame, ... ], ... } }   (constant-zero curves dropped)

Run headless (the project is only read):

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -FaceAnimAsset=/Game/mhc_mh001_fmn_rom_face -FaceAnimOut=O:/tmp/face.json [-FaceAnimInspect]

-FaceAnimInspect only logs what the asset is (class, length, curves), without writing a file.
From Git Bash set MSYS_NO_PATHCONV=1 (or /Game/... is rewritten into a Windows path).
"""

import json
import sys

import unreal


def arg( name, default=None ):

	for a in sys.argv + unreal.SystemLibrary.get_command_line().split():
		if a.lower().startswith( '-' + name.lower() + '=' ):
			return a.split( '=', 1 )[ 1 ].strip( '"' )
		if default in ( None, False ) and a.lower() == '-' + name.lower():
			return True
	return default


ASSET = arg( 'FaceAnimAsset', '/Game/mhc_mh001_fmn_rom_face' )
OUT = arg( 'FaceAnimOut', 'face_anim.json' )
INSPECT = arg( 'FaceAnimInspect', False ) is True
log = lambda m: unreal.log( f'[FaceAnim] {m}' )

asset = unreal.load_asset( ASSET )
if asset is None:
	unreal.log_error( f'[FaceAnim] cannot load {ASSET}' )
	raise SystemExit( 1 )

log( f'{ASSET}: class {asset.get_class().get_name()}' )

if not isinstance( asset, unreal.AnimSequence ):
	log( 'not an AnimSequence; nothing exported' )
	raise SystemExit( 1 )

lib = unreal.AnimationLibrary
length = asset.get_editor_property( 'sequence_length' ) if hasattr( asset, 'sequence_length' ) else lib.get_sequence_length( asset )
frames = lib.get_num_frames( asset )
fps = frames / length if length > 0 else 30.0
try:
	rate = lib.get_frame_rate( asset )
	fps = rate.numerator / max( rate.denominator, 1 )
except Exception:
	pass
skeleton = asset.get_editor_property( 'skeleton' )
names = [ str( n ) for n in lib.get_animation_curve_names( asset, unreal.RawCurveTrackTypes.RCT_FLOAT ) ]
log( f'length {length:.3f} s, {frames} frames, {fps:.3f} fps, skeleton {skeleton.get_name() if skeleton else None}, {len( names )} float curves' )
log( 'curves: ' + ', '.join( names[ :40 ] ) + ( ' ...' if len( names ) > 40 else '' ) )
try:
	bones = lib.get_animation_track_names( asset )
	log( f'{len( bones )} bone tracks: ' + ', '.join( str( b ) for b in bones[ :20 ] ) )
except Exception as e:
	log( f'bone tracks: n/a ({e})' )

if INSPECT:
	raise SystemExit( 0 )

count = int( round( length * fps ) ) + 1
curves = {}
for name in names:
	values = [ round( lib.get_float_value_at_time( asset, name, min( i / fps, length ) ), 4 ) for i in range( count ) ]
	if any( abs( v ) > 1e-4 for v in values ):
		curves[ name ] = values

data = {
	'name': asset.get_name(),
	'fps': fps,
	'frames': count,
	'duration': length,
	'skeleton': skeleton.get_name() if skeleton else None,
	'curves': curves
}
with open( OUT, 'w' ) as f:
	json.dump( data, f, separators=( ',', ':' ) )
log( f'wrote {OUT}: {len( curves )} animated curves x {count} frames' )
