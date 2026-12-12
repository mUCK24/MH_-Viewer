"""
Dumps the strands of an Unreal GroomAsset to a raw curve file that scripts/groom2hair.mjs converts.

Unreal (5.x) has no groom -> Alembic exporter and the strand data (FHairDescription) is not exposed
to Python. The experimental HairCardGenerator plugin, however, marshals every strand of a groom
(resampled to a fixed point count) into a Python controller object. This script registers its own
controller that writes that data to disk instead of generating cards.

Run headless (no project changes, the plugin is only enabled for this session):

  UnrealEditor-Cmd.exe <Project>.uproject -run=pythonscript -script="<this file>" ^
    -EnablePlugins=HairCardGenerator,PythonScriptPlugin ^
    "-ini:Engine:[/Script/PythonScriptPlugin.PythonScriptPluginSettings]:bRunPipInstallOnStartup=False" ^
    -unattended -nullrhi -nosplash -nop4 -nosound ^
    -GroomDumpAsset=/Game/MetaHumans/Pia/Grooms/Hair_M_BobStraight -GroomDumpOut=O:/tmp/Hair.ucurves -GroomDumpPoints=24

  Several grooms in one run: -GroomDumpAsset=/Game/A/Hair:24,/Game/A/Eyebrows:8 and
  -GroomDumpOut=<folder>; each is written to <folder>/<asset name>.ucurves (":points" per asset
  overrides -GroomDumpPoints).

  Many grooms (or several with the same asset name): -GroomDumpList=<file>, one per line,
  `<asset> <points> <output name>`, with -GroomDumpOut=<folder>: each is written to
  <folder>/<output name>.ucurves; files already there are skipped (re-run after a crash), and memory
  is freed every few grooms.

  The -ini override stops the plugin's start-up pip install (it would download PyTorch, ~2.5 GB,
  into <Project>/Intermediate/PipInstall); this script needs none of those packages.
  From Git Bash, set MSYS_NO_PATHCONV=1 or /Game/... is rewritten into a Windows path.
  Then: node scripts/groom2hair.mjs O:/tmp/Hair.ucurves --fit Models/<Character>.glb

Output (little endian):
  char[8]  'UCURVES1'
  uint32   strandCount, pointsPerStrand, hasAO
  float32  positions[strandCount * pointsPerStrand * 3]   (Unreal component space: cm, Z up)
  float32  widths[strandCount * pointsPerStrand]          (cm)
  int32    groupIds[strandCount]
  float32  ao[strandCount * pointsPerStrand]               (only when hasAO)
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


ASSETS = arg( 'GroomDumpAsset', '/Game/MetaHumans/Pia/Grooms/Hair_M_BobStraight' ).split( ',' )
OUT_ARG = arg( 'GroomDumpOut', 'groom.ucurves' )
DEFAULT_POINTS = int( arg( 'GroomDumpPoints', '24' ) )
LIST = arg( 'GroomDumpList', '' )

# ( asset, points, output file )
JOBS = []
if LIST:

	with open( LIST ) as f:

		for line in f:

			parts = line.split()
			if len( parts ) >= 3:

				JOBS.append( ( parts[ 0 ], int( parts[ 1 ] ), os.path.join( OUT_ARG, parts[ 2 ] + '.ucurves' ) ) )

	os.makedirs( OUT_ARG, exist_ok = True )

else:

	for spec in ASSETS:

		asset, _, points = spec.strip().partition( ':' )
		name = asset.split( '/' )[ -1 ].split( '.' )[ 0 ]
		JOBS.append( ( asset, int( points ) if points else DEFAULT_POINTS, os.path.join( OUT_ARG, name + '.ucurves' ) if len( ASSETS ) > 1 else OUT_ARG ) )

# the asset being dumped (the controller callbacks read these)
OUT = OUT_ARG
POINTS = DEFAULT_POINTS


class GroomDumper:

	def get_points_per_curve( self ):

		return POINTS

	def load_groom_data( self, groom_data, name, cached_grooms_path, save_cached=False ):

		pos = groom_data.vertex_positions
		widths = groom_data.vertex_widths
		ao = groom_data.vertex_occlusions
		strands = groom_data.strands
		n = len( strands )
		unreal.log( f'[GroomDump] {name}: {n} strands x {POINTS} points, curve={groom_data.curve_type}, basis={groom_data.basis_type}, ao={len( ao ) > 0}' )
		with open( OUT, 'wb' ) as f:
			f.write( b'UCURVES1' )
			f.write( struct.pack( '<3I', n, POINTS, 1 if len( ao ) else 0 ) )
			f.write( struct.pack( f'<{len( pos )}f', *pos ) )
			f.write( struct.pack( f'<{len( widths )}f', *widths ) )
			f.write( struct.pack( f'<{n}i', *[ s.group_id for s in strands ] ) )
			if len( ao ):
				f.write( struct.pack( f'<{len( ao )}f', *ao ) )
		unreal.log( f'[GroomDump] wrote {OUT}' )
		return True


# The C++ side calls the first live HairCardGenControllerBase it finds. The plugin's start-up
# script creates a forwarding controller that delegates every call to a lazily created Python
# object (which needs numpy/torch). Patch the forwarding class to delegate to our dumper instead
# (class level: Unreal hands out a fresh Python wrapper per call). Without the plugin's
# controller, register our own.
dumper = GroomDumper()
try:
	import CardUEInterop
	forwarding = getattr( CardUEInterop, 'HairCardGenForwardingController', None )
except ImportError:
	forwarding = None

if forwarding is not None:

	def _use_dumper( self ):

		self._wrapped_inst = dumper

	forwarding._init_wrapped_controller = _use_dumper
	forwarding._wrapped_inst = dumper
	if getattr( CardUEInterop, 'hair_card_controller_inst', None ) is None:
		CardUEInterop.instantiate_card_gen_controller()

else:

	@unreal.uclass()
	class GroomDumpController( unreal.HairCardGenControllerBase ):

		@unreal.ufunction( override=True )
		def get_points_per_curve( self ):

			return dumper.get_points_per_curve()

		@unreal.ufunction( override=True )
		def load_groom_data( self, groom_data, name, cached_grooms_path, save_cached=False ):

			return dumper.load_groom_data( groom_data, name, cached_grooms_path, save_cached )

	controller = GroomDumpController()

for i, ( asset, POINTS, OUT ) in enumerate( JOBS ):

	if LIST and os.path.exists( OUT ) and os.path.getsize( OUT ) > 20:

		continue

	name = asset.split( '/' )[ -1 ].split( '.' )[ 0 ]
	unreal.log( f'[GroomDump] dumping {asset} -> {OUT}' )
	path = asset if '.' in asset.split( '/' )[ -1 ] else asset + '.' + name
	unreal.SystemLibrary.execute_console_command( None, f'HairCardSolver.CacheGroom {path}' )
	if not os.path.exists( OUT ):

		unreal.log_error( f'[GroomDump] FAILED {asset}: nothing written' )

	if i % 8 == 7:

		unreal.SystemLibrary.collect_garbage()
