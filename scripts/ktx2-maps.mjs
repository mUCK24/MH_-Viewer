#!/usr/bin/env node
/**
 * Phase 4 of claude/PLAN_ALL_CHARACTERS.md: the maps the viewer loads beside a character's .glb, as
 * KTX2 next to their images (the images stay: they are the sources):
 *
 *   Models/Eyes/<C>_{Iris,Sclera}_{BC,N}.*   EyeMaps.js
 *   Models/Face/<C>_Blink_CM1.*, Blink_Mask.*  AnimatedMaps.js
 *   Models/Teeth/Common_Teeth_{BC,N,SRM}.*   TeethMaps.js
 *
 *   node scripts/ktx2-maps.mjs [--only A,B] [--jobs 4] [--force]
 *
 * Encoding as the character textures (ktx2-encode.mjs): *_BC colour → ETC1S sRGB, *_N normal → UASTC
 * linear, the rest (blink CM1 delta, blink mask, teeth SRM) → UASTC linear at full size (CM1 is a delta
 * around 0.5, which ETC1S would shift). The viewer prefers a map's .ktx2 to its image (HeadMaps.js
 * ktx2Last), builds ship only the .ktx2 (vite.config.js), and pack-character.mjs packs the .ktx2.
 * Skips a map whose .ktx2 is newer than its image (--force redoes it), and the characters left as they
 * were (Pia, Stephane, Chinese_F_V1).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { encodeKtx2, findKtx } from './ktx2-encode.mjs';

const root = path.resolve( path.dirname( fileURLToPath( import.meta.url ) ), '..' );
const args = process.argv.slice( 2 );
const option = ( name, fallback ) => args.includes( name ) ? args[ args.indexOf( name ) + 1 ] : fallback;
const ONLY = option( '--only', '' ).split( ',' ).filter( Boolean );
const JOBS = parseInt( option( '--jobs', '4' ) );
const FORCE = args.includes( '--force' );
const KTX = findKtx( option( '--ktx', null ) );
const LEAVE_ALONE = [ 'Pia', 'Stephane', 'Chinese_F_V1' ];

const FOLDERS = [ 'Eyes', 'Face', 'Teeth' ];
const IMAGE = /\.(png|jpe?g|webp)$/i;
const kindOf = ( f ) => /_bc\.\w+$/i.test( f ) ? 'color' : /_n\.\w+$/i.test( f ) ? 'normal' : 'data';
const owner = ( f ) => LEAVE_ALONE.find( ( c ) => f.toLowerCase().startsWith( c.toLowerCase() + '_' ) );

const jobs = [];
for ( const folder of FOLDERS ) {

	const dir = path.join( root, 'Models', folder );
	if ( ! fs.existsSync( dir ) ) continue;
	for ( const f of fs.readdirSync( dir ).filter( ( f ) => IMAGE.test( f ) ) ) {

		if ( owner( f ) ) continue;
		if ( ONLY.length && ! ONLY.some( ( c ) => f.toLowerCase().startsWith( c.toLowerCase() + '_' ) ) ) continue;
		const src = path.join( dir, f ), out = src.replace( IMAGE, '.ktx2' );
		if ( ! FORCE && fs.existsSync( out ) && fs.statSync( out ).mtimeMs >= fs.statSync( src ).mtimeMs ) continue;
		jobs.push( { src, out, kind: kindOf( f ) } );

	}

}

const t0 = Date.now();
let next = 0, before = 0, after = 0, failed = 0;
await Promise.all( Array.from( { length: JOBS }, async () => {

	while ( next < jobs.length ) {

		const { src, out, kind } = jobs[ next ++ ];
		try {

			const source = fs.readFileSync( src );
			const { data, width, height } = await encodeKtx2( source, { kind, ktx: KTX } );
			fs.writeFileSync( out, data );
			before += source.length; after += data.length;
			console.log( `  ${path.relative( root, out )} ${width}x${height} ${kind}: ${( source.length / 1024 ).toFixed( 0 )} -> ${( data.length / 1024 ).toFixed( 0 )} KB` );

		} catch ( e ) {

			failed ++;
			console.log( `!! ${path.relative( root, src )}: ${e.message.split( '\n' )[ 0 ]}` );

		}

	}

} ) );

const mb = ( b ) => ( b / 1048576 ).toFixed( 1 );
console.log( `${jobs.length - failed} of ${jobs.length} maps to KTX2 (${mb( before )} -> ${mb( after )} MB) in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s${failed ? `, ${failed} failed` : ''}` );
