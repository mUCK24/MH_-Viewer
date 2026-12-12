#!/usr/bin/env python3
"""
Builds the Pia cut of the demo video (Video/Demo_Script.md, ~2:00) from the recorded takes and composites:

	bash Video/composite.sh      # first: the wipes and the split
	python Video/narrate.py      # the voice-over (optional)
	python Video/cut_pia.py

Out: Video/Captures/Cut/pia_cut.mp4 (1920x1080 @ 60, H.264) with the narration as a subtitle track,
and pia_cut.srt beside it. Once Video/narrate.py has voiced the narration, the voice is its audio and
the subtitles follow the spoken sentences.

Each section is encoded on its own with the same settings, then joined without re-encoding, so
changing one section only re-renders that one: python Video/cut_pia.py 4 (its position in SECTIONS).
"""
import json
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path( __file__ ).resolve().parent
CAPTURES = ROOT / 'Captures'
OUT = CAPTURES / 'Cut'
TEXT = OUT / 'text'
TEXT.mkdir( parents = True, exist_ok = True ) # the section list below writes its text files

# fonts: Euclid Circular B (installed for this user, not in the repo), else Segoe UI
_USER_FONTS = pathlib.Path( os.environ.get( 'LOCALAPPDATA', '' ) ) / 'Microsoft/Windows/Fonts'


def _font( euclid, segoe ):

	path = _USER_FONTS / f'Euclid Circular B {euclid}.ttf'
	return str( path ).replace( '\\', '/' ) if path.exists() else f'C:/Windows/Fonts/{segoe}.ttf'


FONTS = { 'regular': _font( 'Regular', 'segoeui' ), 'semibold': _font( 'SemiBold', 'seguisb' ), 'light': _font( 'Light', 'segoeuil' ) }
ffesc = lambda path: path.replace( ':', '\\:' ) # ':' escaped for ffmpeg's filter syntax
FONT, FONT_SEMIBOLD, FONT_LIGHT = ( ffesc( FONTS[ k ] ) for k in ( 'regular', 'semibold', 'light' ) )
ACCENT = '0xe8b46a' # the viewer's accent colour

ENCODE = [ '-c:v', 'libx264', '-preset', 'slow', '-crf', '15', '-pix_fmt', 'yuv420p', '-r', '60', '-an' ]
DIP = 0.3 # fade to / from black between sections (s)

# the viewer's background gradient (Settings/Testing.json) for the slates
SLATE = 'gradients=s=1920x1080:r=60:c0=0x2d424e:c1=0x080f13:x0=960:y0=0:x1=960:y1=1080:speed=0:d={d},vignette=PI/4.5'


def duration( path ):

	out = subprocess.run( [ 'ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str( path ) ],
		capture_output = True, text = True, check = True ).stdout
	return float( out )


_texts = 0


def text( s, x, y, size, t0, t1, font = FONT, color = 'white', fade = 0.5, box = None, extra = '' ):
	"""drawtext from a file (no escaping), faded in at t0 and out at t1 (section time, seconds)."""

	global _texts
	t0, t1 = round( t0, 2 ), round( t1, 2 )
	_texts += 1
	path = TEXT / f'{_texts}.txt'
	path.write_text( s, encoding = 'utf-8' )
	alpha = f'if(lt(t,{t0}),0,if(lt(t,{t0 + fade}),(t-{t0})/{fade},if(lt(t,{t1 - fade}),1,if(lt(t,{t1}),({t1}-t)/{fade},0))))'
	f = ( f"drawtext=fontfile='{font}':textfile='{path.relative_to( CAPTURES ).as_posix()}':expansion=none"
		f":fontsize={size}:fontcolor={color}:x='{x}':y='{y}':alpha='{alpha}'"
		f":shadowcolor=black@0.55:shadowx=2:shadowy=2:enable='between(t,{t0},{t1})'" )
	if box: f += f':box=1:boxcolor={box}:boxborderw=26|34'
	return f + extra


_measure = {}


def advances( s, font, size ):
	"""
	x offset of every character of s (prefix widths) and the total width, in pixels. Measured at 10×
	the size: at small sizes PIL rounds each advance to whole pixels (hinting), while drawtext keeps
	the fractions, and the difference adds up to a space over a line.
	"""

	from PIL import ImageFont
	key = ( font, size )
	if key not in _measure: _measure[ key ] = ImageFont.truetype( FONTS[ font ], size * 10 )
	f = _measure[ key ]
	return [ f.getlength( s[ :i ] ) / 10 for i in range( len( s ) ) ], f.getlength( s ) / 10


def anim( s, x, y, size, t0, t1, font = 'regular', color = 'white', by = 'letters', center = False ):
	"""
	Animated text: each letter (or word) fades in and rises a little, one after another, while the
	letter spacing settles from slightly open to normal; all of it fades out and drifts up at t1.
	x is the left edge, or the centre with center=True; y the top of the line (font ascent).
	"""

	t0, t1 = round( t0, 2 ), round( t1, 2 )
	offsets, width = advances( s, font, size )
	if center: x = x - width / 2
	if by == 'letters':

		units = [ ( i, c ) for i, c in enumerate( s ) if not c.isspace() ]
		stagger, dur, rise = 0.035, 0.7, 0.22 * size

	else:

		units = [ ( m.start(), m.group() ) for m in re.finditer( r'\S+', s ) ]
		stagger, dur, rise = 0.07, 0.8, 0.3 * size

	track = 0.1 * size if by == 'letters' else 0.05 * size # extra spacing per gap at the start
	n = len( units )
	settle = f'pow(1-clip((t-{t0})/1.2,0,1),3)' # 1 -> 0, ease out
	out = f'clip(({t1}-t)/0.5,0,1)'
	fontfile = ffesc( FONTS[ font ] )
	filters = []
	global _texts
	for k, ( i, unit ) in enumerate( units ):

		_texts += 1
		path = TEXT / f'{_texts}.txt'
		path.write_text( unit, encoding = 'utf-8' )
		ti = round( t0 + k * stagger, 3 )
		e = f'(1-pow(1-clip((t-{ti})/{dur},0,1),3))' # 0 -> 1, ease out
		gap = k - ( n - 1 ) / 2 if center else k
		filters.append( f"drawtext=fontfile='{fontfile}':textfile='{path.relative_to( CAPTURES ).as_posix()}':expansion=none"
			f":fontsize={size}:fontcolor={color}:y_align=font"
			f":x='{x + offsets[ i ]:.1f}+{track:.1f}*({gap})*{settle}'"
			f":y='{y}+{rise:.1f}*(1-{e})-{0.15 * size:.1f}*(1-{out})'"
			f":alpha='{e}*{out}':shadowcolor=black@0.45:shadowx=2:shadowy=2:enable='between(t,{ti},{t1})'" )

	return filters


def accent( x, y, length, t0, t1, center = False ):
	"""A thin accent-coloured line that draws out from the left (ease out) and retracts at t1."""

	n = max( 8, round( length / 3 ) )
	seg = length / n
	if center: x -= length / 2
	filters = []
	for j in range( n ):

		on = round( t0 + 0.8 * ( 1 - ( 1 - j / n ) ** ( 1 / 3 ) ), 3 )
		off = round( t1 - 0.45 * ( j / n ), 3 )
		filters.append( f"drawbox=x={x + j * seg:.1f}:y={y}:w={seg + 0.5:.1f}:h=3:color={ACCENT}@0.95:t=fill:enable='between(t,{on},{off})'" )

	return filters


def heading( title, line, t0 = 0.5, t1 = 6, x = 72, y = 56 ):
	"""A section heading in the top-left corner: title, accent line, one line of detail."""

	return [
		*anim( title, x, y, 64, t0, t1, 'semibold' ),
		*accent( x + 2, y + 94, 56, t0 + 0.35, t1 ),
		*anim( line, x + 2, y + 114, 30, t0 + 0.55, t1, 'regular', 'white@0.88', by = 'words' ),
	]


def centred( title, line, y, t0, t1, size = 96, line_size = 36 ):
	"""A centred title card: title, accent line, optional line of detail."""

	return [
		*anim( title, 960, y, size, t0, t1, 'semibold', center = True ),
		*accent( 960, round( y + size * 1.42 ), 64, t0 + 0.4, t1, center = True ),
		*( anim( line, 960, round( y + size * 1.42 + 24 ), line_size, t0 + 0.6, t1, 'regular', 'white@0.88', by = 'words', center = True ) if line else [] ),
	]


def node( label, cx, t0, size, font, color, box = None, y = 440, t1 = 30.6 ):
	"""A diagram node: text centred in a fixed 300 x 84 box (transparent without box) centred on cx."""

	return text( label, cx - 150, y, size, t0, t1, font, color,
		extra = f":box=1:boxcolor={box or 'black@0'}:boxborderw=0:boxw=300:boxh=84:text_align=M+C:y_align=font" )


def backdrop( t0, t1, sigma = 26 ):
	"""Filters that blur and dim the picture between t0 and t1 (0.6 s fades), for a graphic over it."""

	return ( f'split[sharp][soft];[soft]gblur=sigma={sigma},eq=brightness=-0.13:saturation=0.75,format=yuva420p,'
		f'fade=t=in:st={t0}:d=0.6:alpha=1,fade=t=out:st={t1 - 0.6}:d=0.6:alpha=1[blur];[sharp][blur]overlay=format=auto' )


def pipeline( t0, t1, y = 440, step = 0.6 ):
	"""The .hair pipeline diagram: five nodes, one after another, with arrows and a caption under each."""

	return [
		*[ node( label, 240 + i * 360, t0 + i * step, 40, FONT_SEMIBOLD, 'white', 'white@0.10', y, t1 ) for i, label in enumerate( [
			'Unreal groom', '.ucurves', 'groom2hair', '.hair', 'WebGPU' ] ) ],
		*[ node( '→', 420 + i * 360, t0 + 0.35 + i * step, 44, FONT, 'white@0.6', None, y, t1 ) for i in range( 4 ) ],
		*[ node( label, 240 + i * 360, t0 + 0.2 + i * step, 26, FONT, 'white@0.75', None, y + 100, t1 ) for i, label in enumerate( [
			'editor dump', 'raw strands', 'fit roots · pack', '12 bytes / point', 'one draw per layer' ] ) ],
	]


# The script's sections: clips (in Captures/) or a slate, on-screen text, narration (from Demo_Script.md)
SECTIONS = [
	{
		'name': '0 Opening',
		'clips': [ ( '00_cold_open_lit.mp4', 0, 7 ) ],
		'text': centred( 'MetaHuman Viewer', 'Unreal MetaHumans  ·  three.js  ·  WebGPU', 720, 1.2, 6.6, 104 ),
		'vo': 'An Unreal MetaHuman, running in real time in a browser tab.',
		'vo_at': { 0: 1.0 },
	},
	{
		'name': '1 Comparison',
		'clips': [ ( 'Composites/02_baseline_wipe.mp4', 0, 11 ) ],
		'text': heading( 'Custom shaders', 'skin  ·  eyes  ·  strand hair  ·  same file, same lights', 7.0, 10.6 ),
		'vo': "Stock three.js materials give you plastic skin, painted eyes and flat hair cards. Here it is with our shaders.",
		'vo_at': { 1: 4.6 },
	},
	{
		'name': '2 Live tuning',
		'clips': [ '05b_skin_tune_lit.mp4', '05b_hair_tune_lit.mp4' ],
		'text': heading( 'Live tuning', 'every slider is a shader value', 0.4, 4.6 ),
		'vo': 'Nothing is baked: every skin setting is a live shader value. Hair colour and shine work the same way.',
		'vo_at': { 1: 9.0 },
	},
	{
		'name': '3 Skin',
		'clips': [ ( 'Composites/03_skin_split_wipe.mp4', 0, 7 ) ],
		'text': heading( 'Skin', 'subsurface scattering  ·  per-pore specular', 0.5, 6.6 ),
		'vo': 'Light scatters inside the skin, so shadow edges turn soft and warm.',
	},
	{
		'name': '4 Eyes',
		'clips': [ ( 'Composites/04_eye_wipe.mp4', 0, 10 ) ],
		'text': heading( 'Eyes', 'refractive cornea  ·  iris depth  ·  strand lashes', 0.5, 9.6 ),
		'vo': 'The eyes refract through the cornea onto a recessed iris, so it has real depth as the camera moves.',
		'vo_at': { 0: 2.2 },
	},
	{
		'name': '5 Hair',
		'clips': [ 'Composites/05_hair_orbit_wipe.mp4', ( '05_hair_closeup_lit.mp4', 0, 9 ), ( '05_hair_macro_lit.mp4', 0, 6 ) ],
		'text': [
			*heading( 'Hair', 'cards  →  84,913 strands from the Unreal groom', 0.5, 9.6 ),
			*anim( 'primary highlight   ·   coloured secondary highlight   ·   light through from behind', 960, 960, 32, 17.4, 24.6, by = 'words', center = True ),
		],
		'vo': "Hair is the biggest difference. Real-time engines fake it with textured cards: see-through planes that sort badly and shine like one sheet of plastic. This is the real Unreal groom, almost 85,000 strands, each one drawn on the graphics card. The shading is a strand model: a primary highlight, a coloured secondary highlight, and light passing through from behind.",
		'vo_at': { 2: 9.2 },
	},
	{
		'name': '6 The .hair format',
		'slate': 31,
		'text': [
			*heading( 'The .hair format', 'Unreal has no groom export: the strands come straight out of the editor.', 0.4, 30.6, 140, 140 ),
			# the pipeline, one node at a time: fixed-size boxes 360 px apart, text centred in them
			*pipeline( 2, 30.6, step = 1.6 ),
			*anim( '4× less graphics memory   ·   ~0.17 s load   ·   roots fitted to ~3 mm', 960, 760, 38, 11, 30.6, by = 'words', center = True ),
		],
		'vo': "Unreal has no way to export a groom, so we pull the strands straight out of the editor, fit them onto the character's scalp, and pack them into .hair: 12 bytes per strand point, read directly by the shader. Her whole haircut is 23 MB on the graphics card, a quarter of a naive mesh, and it loads in under a fifth of a second. Each file knows which character it belongs to, so you just drop it in.",
	},
	{
		'name': '7 Facial hair',
		'clips': [ ( '07_cine_face_lit.mp4', 0, 7 ) ],
		'text': heading( 'Facial hair', 'brows  ·  lashes  ·  beard  ·  moustache', 0.4, 6.6 ),
		'vo': 'Brows, lashes and beards too, bound to the skin as the face moves.',
	},
	{
		'name': '8 Outro',
		'clips': [ ( '09_outro_pia_lit.mp4', 0, 5 ) ],
		'text': centred( 'MetaHuman Viewer', None, 760, 1.0, 5, 96 ),
		'vo': 'MetaHumans, Unreal quality, in the browser.',
	},
]


def parts( s ):
	"""A section's clips as ( file, from, to ): a clip is a file, or ( file, from, to ) for part of it (seconds)."""

	return [ c if isinstance( c, tuple ) else ( c, 0, duration( CAPTURES / c ) ) for c in s[ 'clips' ] ]


def length( s ):
	"""A section's length in seconds."""

	return s[ 'slate' ] if s.get( 'slate' ) else sum( b - a for _, a, b in parts( s ) )


def build( i, s ):

	out = OUT / f'section_{i}.mp4'
	if s.get( 'slate' ):

		d = s[ 'slate' ]
		inputs = [ '-f', 'lavfi', '-i', SLATE.format( d = d ) ]
		graph = '[0:v]'

	else:

		clips = parts( s )
		d = sum( b - a for _, a, b in clips )
		inputs = sum( ( [ '-ss', f'{a}', '-t', f'{b - a}', '-i', c ] for c, a, b in clips ), [] )
		graph = ''.join( f'[{k}:v]' for k in range( len( s[ 'clips' ] ) ) ) + f'concat=n={len( s[ "clips" ] )}:v=1:a=0,'

	fade_in = 1.0 if i == 0 else DIP
	fade_out = 1.2 if i == len( SECTIONS ) - 1 else DIP
	if s.get( 'under' ): graph += s[ 'under' ] + ','
	filters = s[ 'text' ] + [ f'fade=t=in:st=0:d={fade_in}', f'fade=t=out:st={d - fade_out:.3f}:d={fade_out}', 'format=yuv420p' ]
	graph += ','.join( filters ) + '[v]'
	print( f'{out.name}: {s[ "name" ]} ({d:.1f} s)', flush = True )
	subprocess.run( [ 'ffmpeg', '-v', 'error', '-y', *inputs, '-filter_complex', graph, '-map', '[v]', *ENCODE, str( out.relative_to( CAPTURES ) ) ],
		cwd = CAPTURES, check = True )
	return d


def cues( vo, start, end ):
	"""Splits a section's narration into subtitle cues, timed by length across [start, end]."""

	parts = []
	for sentence in re.split( r'(?<=[.!?])\s+', vo.strip() ):

		while len( sentence ) > 90:

			# break a long sentence at the comma or colon nearest its middle
			cuts = [ m.end() for m in re.finditer( r'[,:]\s', sentence ) ]
			if not cuts: break
			cut = min( cuts, key = lambda c: abs( c - len( sentence ) / 2 ) )
			parts.append( sentence[ :cut ].strip() )
			sentence = sentence[ cut: ].strip()

		parts.append( sentence )

	total = sum( len( p ) for p in parts )
	t = start
	for p in parts:

		dt = ( end - start ) * len( p ) / total
		yield t, t + dt - 0.05, p
		t += dt


def stamp( t ):

	ms = round( t * 1000 )
	return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'


def main():

	only = { int( a ) for a in sys.argv[ 1: ] }
	lengths = []
	for i, s in enumerate( SECTIONS ):

		out = OUT / f'section_{i}.mp4'
		if only and i not in only and out.exists():

			lengths.append( duration( out ) )

		else:

			lengths.append( build( i, s ) )

	# the narrator (Video/narrate.py): Voice/section_<i>.wav, placed 0.4 s into its section, and when
	# each sentence is spoken; a section whose narration changed since then has no voice until re-run
	voice = {}
	timing = CAPTURES / 'Voice' / 'timing.json'
	if timing.exists():

		spoken = json.loads( timing.read_text( encoding = 'utf-8' ) )[ 'sections' ]
		for i, s in enumerate( SECTIONS ):

			v = spoken.get( str( i ) )
			if not s[ 'vo' ]: continue
			if v and ' '.join( l[ 'text' ] for l in v[ 'lines' ] ) == ' '.join( s[ 'vo' ].split() ):

				voice[ i ] = v

			else:

				print( f'  {s[ "name" ]}: narration changed since Video/narrate.py ran, no voice' )

	# subtitles: with a voice, each sentence while it's spoken; without, the narration spread over
	# the section, 0.4 s in from either end
	srt, n, t, starts = [], 0, 0.0, []
	for i, ( s, d ) in enumerate( zip( SECTIONS, lengths ) ):

		starts.append( t )
		if i in voice:

			lines = [ c for l in voice[ i ][ 'lines' ] for c in cues( l[ 'text' ], t + 0.4 + l[ 'start' ], t + 0.4 + l[ 'end' ] + 0.25 ) ]

		else:

			lines = cues( s[ 'vo' ], t + 0.4, t + d - 0.4 ) if s[ 'vo' ] else []

		for a, b, line in lines:

			n += 1
			srt.append( f'{n}\n{stamp( a )} --> {stamp( b )}\n{line}\n' )

		t += d

	( OUT / 'pia_cut.srt' ).write_text( '\n'.join( srt ), encoding = 'utf-8' )

	# join the video without re-encoding; the subtitles as a track players can switch on, and the
	# voice as the audio (levelled to -16 LUFS)
	( OUT / 'list.txt' ).write_text( ''.join( f"file 'section_{i}.mp4'\n" for i in range( len( SECTIONS ) ) ), encoding = 'utf-8' )
	inputs = [ '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-i', 'pia_cut.srt' ]
	maps = [ '-map', '0:v', '-map', '1:s' ]
	audio = []
	if voice:

		# the whole narration track first (in one pass with the video it stalls), then muxed in
		wavs, graph = [], ''
		for k, i in enumerate( voice ):

			wavs += [ '-i', str( CAPTURES / 'Voice' / f'section_{i}.wav' ) ]
			ms = round( ( starts[ i ] + 0.4 ) * 1000 )
			graph += f'[{k}:a]aresample=48000,adelay={ms}:all=1[v{k}];'

		graph += ''.join( f'[v{k}]' for k in range( len( voice ) ) ) + f'amix=inputs={len( voice )}:normalize=0,'
		graph += f'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad=whole_dur={t:.3f}[vo]'
		subprocess.run( [ 'ffmpeg', '-v', 'error', '-y', *wavs, '-filter_complex', graph, '-map', '[vo]', '-t', f'{t:.3f}',
			'-c:a', 'pcm_s16le', 'narration.wav' ], cwd = OUT, check = True )
		inputs += [ '-i', 'narration.wav' ]
		maps += [ '-map', '2:a' ]
		audio = [ '-c:a', 'aac', '-aac_coder', 'twoloop', '-ac', '2', '-b:a', '192k', '-metadata:s:a:0', 'language=eng' ] # the default coder can hang on long digital silence

	subprocess.run( [ 'ffmpeg', '-v', 'error', '-y', *inputs, *maps, '-c:v', 'copy', '-c:s', 'mov_text',
		'-metadata:s:s:0', 'language=eng', *audio, '-movflags', '+faststart', 'pia_cut.tmp.mp4' ], cwd = OUT, check = True )
	try:

		os.replace( OUT / 'pia_cut.tmp.mp4', OUT / 'pia_cut.mp4' )

	except PermissionError:

		# open in a player: keep the new cut beside it
		os.replace( OUT / 'pia_cut.tmp.mp4', OUT / 'pia_cut_new.mp4' )
		print( 'pia_cut.mp4 is open in another program: the new cut is pia_cut_new.mp4' )

	words = { s[ 'name' ]: len( s[ 'vo' ].split() ) for s in SECTIONS }
	print( f'pia_cut.mp4: {t:.1f} s' + ( f', narrated ({len( voice )} sections)' if voice else '' ) )
	for s, d in zip( SECTIONS, lengths ):

		# the voice's length, or ~2.4 words per second for a calm voice-over before it's been voiced
		i = SECTIONS.index( s )
		need = voice[ i ][ 'length' ] + 0.8 if i in voice else words[ s[ 'name' ] ] / 2.4
		flag = '  <- narration longer than the picture' if need > d else ''
		print( f'  {s[ "name" ]:<20} {d:5.1f} s   narration {"" if i in voice else "~"}{need:4.1f} s{flag}' )


if __name__ == '__main__':

	main()
