#!/usr/bin/env python3
"""
Voices the narration of the Pia cut (the 'vo' of each section in cut_pia.py) with Kokoro, an
open-source neural text-to-speech model that runs locally (no network, Apache 2.0):

	pip install kokoro-onnx soundfile
	# model files, into Video/Captures/Voice/models/ (from the kokoro-onnx GitHub releases, model-files-v1.0):
	#   kokoro-v1.0.onnx (~310 MB), voices-v1.0.bin (~27 MB)
	python Video/narrate.py          # then: Video/Captures/Voice/section_<i>.wav + timing.json
	python Video/cut_pia.py          # then: the cut, with the narration as its audio

Each sentence is spoken on its own and the pauses between them are set here, so timing.json holds
when every sentence starts: cut_pia.py times the subtitles to the voice from it. A section whose
voice is longer than its picture (less 0.4 s at either end) is spoken faster, up to MAX_SPEED, and
reported if it still doesn't fit.

	python Video/narrate.py --voice am_fenrir     # another voice (US male: am_michael, am_fenrir, am_puck, am_eric, am_adam, ...)
	python Video/narrate.py --samples             # Voice/samples/<voice>.wav: one line in each US male voice
"""
import argparse
import json
import pathlib
import re
import subprocess

import numpy as np
import soundfile as sf

import cut_pia

VOICE = cut_pia.CAPTURES / 'Voice'
MODELS = VOICE / 'models'
RATE = 24000         # Kokoro's sample rate
SPEED = 1.0
MAX_SPEED = 1.12
PAUSE = 0.32         # seconds between sentences
PAUSE_PARAGRAPH = 0.5  # ... after a sentence that ends a thought (before "And", "Now", "Same")
LEAD = 0.4           # the voice starts this far into its section (and cut_pia.py places it there)

# how a word is written on screen → how the narrator says it
SPOKEN = [
	( r"three\.js's", "three J S's" ),
	( r'three\.js', 'three J S' ),
	( r'WebGPU', 'Web G P U' ),
	( r'\bGPU\b', 'G P U' ),
	( r'\bPBR\b', 'P B R' ),
	( r'(?<![\w])\.hair', 'dot hair' ),
	( r'(\d+) MB\b', r'\1 megabytes' ),
	( r'blendshape', 'blend shape' ),
	( r'MetaHuman', 'Meta Human' ),
	( r'Unreal-quality', 'Unreal quality' ),
]


def spoken( text ):

	for a, b in SPOKEN: text = re.sub( a, b, text )
	return text


def sentences( vo ):

	return [ s for s in re.split( r'(?<=[.!?])\s+', vo.strip() ) if s ]


def trim( x, floor = 0.004 ):
	"""Cuts the model's leading and trailing near-silence, keeping 30 ms either side."""

	loud = np.nonzero( np.abs( x ) > floor )[ 0 ]
	if not len( loud ): return x
	pad = int( 0.03 * RATE )
	return x[ max( 0, loud[ 0 ] - pad ): loud[ -1 ] + pad ]


def speak( kokoro, voice, vo, speed, at = None ):
	"""The section's narration as one clip, and each sentence's start and end in it (seconds).
	`at` ({ sentence index: section time }) holds a sentence back until that time, e.g. until its clip."""

	parts, timing, t = [], [], 0.0
	lines = sentences( vo )
	for k, line in enumerate( lines ):

		wait = ( at or {} ).get( k, 0 ) - LEAD - t
		if wait > 0:

			parts.append( np.zeros( int( wait * RATE ), np.float32 ) )
			t += wait

		audio, rate = kokoro.create( spoken( line ), voice = voice, speed = speed, lang = 'en-us' )
		assert rate == RATE
		audio = trim( audio.astype( np.float32 ) )
		parts.append( audio )
		timing.append( { 'text': line, 'start': round( t, 3 ), 'end': round( t + len( audio ) / RATE, 3 ) } )
		t += len( audio ) / RATE
		if k < len( lines ) - 1:

			gap = PAUSE_PARAGRAPH if re.match( r'(And|Now|Same|None|Hair)\b', lines[ k + 1 ] ) else PAUSE
			parts.append( np.zeros( int( gap * RATE ), np.float32 ) )
			t += gap

	return np.concatenate( parts ), timing


def main():

	ap = argparse.ArgumentParser()
	ap.add_argument( '--voice', default = 'am_michael' )
	ap.add_argument( '--samples', action = 'store_true' )
	args = ap.parse_args()

	from kokoro_onnx import Kokoro
	kokoro = Kokoro( str( MODELS / 'kokoro-v1.0.onnx' ), str( MODELS / 'voices-v1.0.bin' ) )

	if args.samples:

		( VOICE / 'samples' ).mkdir( parents = True, exist_ok = True )
		line = cut_pia.SECTIONS[ 1 ][ 'vo' ]
		for v in [ 'am_michael', 'am_fenrir', 'am_puck', 'am_eric', 'am_adam', 'am_liam', 'am_onyx' ]:

			audio, _ = speak( kokoro, v, line, SPEED )
			sf.write( VOICE / 'samples' / f'{v}.wav', audio, RATE )
			print( f'samples/{v}.wav' )

		return

	timing = { 'voice': args.voice, 'sections': {} }
	for i, s in enumerate( cut_pia.SECTIONS ):

		wav = VOICE / f'section_{i}.wav'
		wav.unlink( missing_ok = True )
		if not s[ 'vo' ]: continue

		room = cut_pia.length( s ) - 2 * LEAD
		speed = SPEED
		audio, lines = speak( kokoro, args.voice, s[ 'vo' ], speed, s.get( 'vo_at' ) )
		while len( audio ) / RATE > room and speed < MAX_SPEED:

			speed = min( MAX_SPEED, round( speed * len( audio ) / RATE / room + 0.01, 3 ) )
			audio, lines = speak( kokoro, args.voice, s[ 'vo' ], speed, s.get( 'vo_at' ) )

		length = len( audio ) / RATE
		sf.write( wav, audio, RATE )
		timing[ 'sections' ][ str( i ) ] = { 'name': s[ 'name' ], 'length': round( length, 3 ), 'speed': speed, 'lines': lines }
		flag = '  <- longer than the picture' if length > room else ''
		print( f'  {s[ "name" ]:<20} voice {length:5.1f} s  of {room + 2 * LEAD:5.1f} s   speed {speed:.2f}{flag}' )

	( VOICE / 'timing.json' ).write_text( json.dumps( timing, indent = '\t' ), encoding = 'utf-8' )


if __name__ == '__main__':

	main()
