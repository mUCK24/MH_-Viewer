#!/usr/bin/env node
/**
 * Phase 4 of claude/PLAN_ALL_CHARACTERS.md: every built character, compressed, packed and published.
 *
 *   node scripts/prepare-pack.mjs ktx2  [--build Y:/MH_Build] [--only A,B] [--jobs 3] [--force]
 *        <build>/Source/<C>_Groom.glb -> <build>/KTX2/<C>_Groom.glb
 *   node scripts/prepare-pack.mjs pack  [--build …] [--only …] [--out <library>]
 *        <build>/KTX2/<C>_Groom.glb + <build>/Hair + Models/Eyes, Face (.ktx2) -> <library>/<C>_Groom/<C>_Groom.glb
 *   node scripts/prepare-pack.mjs check [--out <library>] [--only …]
 *
 * ktx2: scripts/ktx2-textures.mjs --min 1 (every image, the small ones too; the skin averages from
 * the source images), dropping the GLB's teeth images (the match file's strip.dropImages: the common
 * teeth set replaces them at load). Skips a character whose output is newer than its source (--force).
 * Run scripts/ktx2-maps.mjs first (the eye / blink maps the pack takes).
 *
 * pack: scripts/pack-character.mjs, last (rewriting the glTF afterwards drops the pack), with every
 * groom in <build>/Hair whose target is the character (not <build>/Hair/parts) and its maps.
 * The library defaults to the MH2Web one (the dev server's CHARACTER_LIBRARY).
 *
 * check, the acceptance test of requirement 5: walks every <library>/*_Groom/*_Groom.glb and its
 * packed files; any image that isn't KTX2 (by MIME type and by its bytes) fails it. Writes
 * <build>/pack.report.json (sizes, images, packed files per character).
 */
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { PACK_EXTENSION } from '../src/viewer/CharacterPack.js';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const BUILD = opt( '--build', 'Y:/MH_Build' );
const OUT = opt( '--out', 'O:/Projects/MH2Web/viewer/public' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const JOBS = parseInt( opt( '--jobs', '3' ) );
const MATCH = opt( '--match', 'Settings/characters.match.json' );
const FORCE = args.includes( '--force' );
const MODE = args[ 0 ];

const SOURCE = path.join( BUILD, 'Source' );
const KTX2 = path.join( BUILD, 'KTX2' );
const HAIR = path.join( BUILD, 'Hair' );

const match = JSON.parse( fs.readFileSync( MATCH, 'utf8' ) );
const characters = Object.keys( match ).filter( ( c ) => fs.existsSync( path.join( SOURCE, `${c}_Groom.glb` ) ) && ( ! ONLY.length || ONLY.includes( c ) ) );
const mb = ( b ) => + ( b / 1048576 ).toFixed( 1 );

function run( argv ) {

	return new Promise( ( resolve ) => execFile( process.execPath, argv, { maxBuffer: 1 << 26 }, ( e, out, err ) => resolve( { error: e, out: out + err } ) ) );

}

async function pool( items, fn ) {

	let next = 0;
	await Promise.all( Array.from( { length: JOBS }, async () => {

		while ( next < items.length ) await fn( items[ next ++ ] );

	} ) );

}

// ---- ktx2

async function ktx2() {

	fs.mkdirSync( KTX2, { recursive: true } );
	const t0 = Date.now();
	let done = 0, failed = 0;
	await pool( characters, async ( c ) => {

		const src = path.join( SOURCE, `${c}_Groom.glb` ), out = path.join( KTX2, `${c}_Groom.glb` );
		if ( ! FORCE && fs.existsSync( out ) && fs.statSync( out ).mtimeMs >= fs.statSync( src ).mtimeMs ) return;
		const t = Date.now();
		const drop = match[ c ].strip?.dropImages ?? [];
		const a = [ 'scripts/ktx2-textures.mjs', src, out, '--min', '1', '--rough-size', '2048' ];
		if ( drop.length ) a.push( '--drop-images', drop.join( ',' ) );
		const { error, out: log } = await run( a );
		// the summary line (gltf-transform may warn after it)
		const last = log.trim().split( '\n' ).reverse().find( ( l ) => /textures to KTX2/.test( l ) ) ?? log.trim().split( '\n' ).pop();
		if ( error ) {

			failed ++;
			fs.rmSync( out, { force: true } );
			console.log( `!! ${c.padEnd( 17 )} ${last}` );
			return;

		}

		done ++;
		console.log( `   ${c.padEnd( 17 )} ${( ( Date.now() - t ) / 1000 ).toFixed( 0 ).padStart( 4 )} s  ${last.replace( /^.*?: /, '' )}` );

	} );

	console.log( `\n${done} converted${failed ? `, ${failed} failed` : ''} in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s` );

}

// ---- pack

async function pack() {

	const t0 = Date.now();
	let done = 0, failed = 0;
	await pool( characters, async ( c ) => {

		const src = path.join( KTX2, `${c}_Groom.glb` );
		if ( ! fs.existsSync( src ) ) {

			failed ++;
			console.log( `!! ${c}: no ${src} (run ktx2 first)` );
			return;

		}

		const dir = path.join( OUT, `${c}_Groom` ), out = path.join( dir, `${c}_Groom.glb` );
		fs.mkdirSync( dir, { recursive: true } );
		const { error, out: log } = await run( [ 'scripts/pack-character.mjs', src, out, '--hair-dir', HAIR ] );
		const last = log.trim().split( '\n' ).pop();
		if ( error ) {

			failed ++;
			console.log( `!! ${c.padEnd( 17 )} ${last}` );
			return;

		}

		done ++;
		console.log( `   ${c.padEnd( 17 )} ${last.replace( /^.*?: /, '' )}` );

	} );

	console.log( `\n${done} packed into ${OUT}${failed ? `, ${failed} failed` : ''} in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s` );

}

// ---- check

const KTX2_MAGIC = Buffer.from( [ 0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A ] );
const isKtx2Bytes = ( b ) => b.length >= 12 && b.subarray( 0, 12 ).equals( KTX2_MAGIC );
// what is wrong with an image's bytes, or null: not KTX2, or a side that isn't a multiple of 4 (the
// GPU's block formats need it; WebGPU rejects the texture and the material's draw)
function ktx2Problem( b, mimeType ) {

	if ( mimeType !== 'image/ktx2' || ! isKtx2Bytes( b ) ) return mimeType;
	const w = b.readUInt32LE( 20 ), h = b.readUInt32LE( 24 );
	return w % 4 || h % 4 ? `${w}x${h}, not a multiple of 4` : null;

}

const IMAGE_FILE = /\.(png|jpe?g|webp|gif|avif|bmp|tga|ktx2)$/i;

function readGlb( file ) {

	const b = fs.readFileSync( file );
	if ( b.readUInt32LE( 0 ) !== 0x46546C67 ) throw new Error( 'not a .glb' );
	const jsonLength = b.readUInt32LE( 12 );
	const json = JSON.parse( b.subarray( 20, 20 + jsonLength ).toString( 'utf8' ) );
	const binStart = 20 + jsonLength + 8;
	const view = ( i ) => {

		const v = json.bufferViews[ i ];
		return b.subarray( binStart + ( v.byteOffset ?? 0 ), binStart + ( v.byteOffset ?? 0 ) + v.byteLength );

	};

	return { size: b.length, json, view };

}

function check() {

	const report = {};
	let bad = 0;
	const dirs = fs.readdirSync( OUT ).filter( ( d ) => /_Groom$/.test( d ) && ( ! ONLY.length || ONLY.includes( d.replace( /_Groom$/, '' ) ) ) );
	for ( const d of dirs ) {

		const file = path.join( OUT, d, `${d}.glb` );
		if ( ! fs.existsSync( file ) ) continue;
		const r = { glb: 0, images: 0, imageMB: 0, files: {}, problems: [] };
		try {

			const { size, json, view } = readGlb( file );
			r.glb = mb( size );
			for ( const [ i, img ] of ( json.images ?? [] ).entries() ) {

				const name = img.name ?? `image ${i}`;
				if ( img.uri ) {

					r.problems.push( `${name}: external ${img.uri}` );
					continue;

				}

				const bytes = view( img.bufferView );
				r.images ++;
				r.imageMB += bytes.length;
				const problem = ktx2Problem( bytes, img.mimeType );
				if ( problem ) r.problems.push( `${name}: ${problem}` );

			}

			r.imageMB = mb( r.imageMB );
			const packed = json.extensions?.[ PACK_EXTENSION ];
			if ( ! packed ) r.problems.push( 'no character pack' );
			for ( const f of packed?.files ?? [] ) {

				const bytes = view( f.bufferView );
				r.files[ f.path ] = mb( bytes.length );
				const image = IMAGE_FILE.test( f.path ) || /^image\//.test( f.mimeType );
				const problem = image && ktx2Problem( bytes, f.mimeType );
				if ( problem ) r.problems.push( `${f.path}: ${problem}` );

			}

			const kinds = Object.keys( r.files ).filter( ( p ) => p.startsWith( 'Hair/' ) );
			if ( ! kinds.some( ( p ) => /lash/i.test( p ) ) ) r.notes = [ 'no lash groom' ];
			if ( ! Object.keys( r.files ).some( ( p ) => p.startsWith( 'Eyes/' ) ) ) ( r.notes ??= [] ).push( 'no eye maps' );
			if ( ! Object.keys( r.files ).some( ( p ) => /blink_cm1/i.test( p ) ) ) ( r.notes ??= [] ).push( 'no blink map' );

		} catch ( e ) {

			r.problems.push( e.message );

		}

		if ( r.problems.length ) bad ++;
		report[ d ] = r;
		console.log( `${r.problems.length ? '!!' : '  '} ${d.padEnd( 24 )} ${String( r.glb ).padStart( 6 )} MB, ${r.images} images (${r.imageMB} MB), ${Object.keys( r.files ).length} packed files${r.notes ? `; ${r.notes.join( ', ' )}` : ''}${r.problems.length ? `\n     ${r.problems.join( '\n     ' )}` : ''}` );

	}

	fs.writeFileSync( path.join( BUILD, 'pack.report.json' ), JSON.stringify( report, null, 1 ) + '\n' );
	const total = Object.values( report ).reduce( ( s, r ) => s + r.glb, 0 );
	console.log( `\n${dirs.length - bad} of ${dirs.length} characters pass (every image KTX2, sides multiples of 4), ${total.toFixed( 0 )} MB in all` );
	if ( bad ) process.exitCode = 1;

}

if ( MODE === 'ktx2' ) await ktx2();
else if ( MODE === 'pack' ) await pack();
else if ( MODE === 'check' ) check();
else {

	console.error( 'usage: node scripts/prepare-pack.mjs ktx2 | pack | check [--build Y:/MH_Build] [--only A,B] [--jobs 3] [--out <library>] [--force]' );
	process.exit( 1 );

}
