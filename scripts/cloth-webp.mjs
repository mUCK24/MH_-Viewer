#!/usr/bin/env node
/**
 * Puts the original WebP cloth textures back into finished (KTX2) character files, in place:
 * claude/PLAN_ALL_CHARACTERS.md, "WebP cloth". Only the cloth images change. Head, eyes, hair, geometry and the
 * saved look (the MH3DV_character_pack extension) keep their bytes.
 *
 *   node scripts/cloth-webp.mjs <folder of <C>_Groom.glb> [--only A,B] [--source Y:/MH_Build/Source]
 *        [--image <name>=<png>,...] [--out <folder>] [--dry] [--match Settings/characters.match.json] [--library O:/Projects/MH2Web/viewer/public]
 *
 * Which materials are cloth comes from the match file (role "cloth"). An image is taken from the character's
 * original library GLB. Where the build corrected it since (the bare skin painted into an outfit's atlas:
 * match-body-skin.mjs, split-body-skin.mjs; metal), i.e. where the build's Source GLB holds other bytes, the Source
 * image is used: the original would bring the neck seam back. A WebP goes in byte for byte, a PNG becomes a
 * lossless WebP, a JPEG a WebP of quality 95 at the size it has in the finished file.
 *
 * --image: for an image corrected in the finished file only, after its Source GLB was built (Gladiator_F's metal),
 * the PNG it was made from, by the image's name.
 *
 * A character whose cloth is WebP already is left alone. Each file is written beside the target and renamed, after
 * a check that every buffer view but the swapped ones is unchanged.
 */
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	return i < 0 ? def : args.splice( i, 2 )[ 1 ];

};

const flag = ( name ) => {

	const i = args.indexOf( name );
	if ( i >= 0 ) args.splice( i, 1 );
	return i >= 0;

};

const list = ( s ) => new Set( s.split( ',' ).filter( Boolean ) );
const ONLY = list( opt( '--only', '' ) );
const IMAGES = new Map( [ ...list( opt( '--image', '' ) ) ].map( ( s ) => s.split( '=' ) ) );
const SOURCE = opt( '--source', 'Y:/MH_Build/Source' );
const LIBRARY = opt( '--library', 'O:/Projects/MH2Web/viewer/public' );
const MATCH = JSON.parse( fs.readFileSync( opt( '--match', 'Settings/characters.match.json' ), 'utf8' ) );
const DRY = flag( '--dry' );
const OUT = opt( '--out', '' );
const [ FOLDER ] = args;
if ( ! FOLDER ) {

	console.error( 'usage: node scripts/cloth-webp.mjs <folder> [--only A,B] [--image <name>=<png>,...] [--out <folder>] [--dry]' );
	process.exit( 1 );

}

// ---- GLB

function readGlb( file ) {

	const b = fs.readFileSync( file );
	const n = b.readUInt32LE( 12 );
	const json = JSON.parse( b.subarray( 20, 20 + n ).toString( 'utf8' ) );
	const bin = b.subarray( 28 + n );
	return { json, views: json.bufferViews.map( ( v ) => bin.subarray( v.byteOffset ?? 0, ( v.byteOffset ?? 0 ) + v.byteLength ) ) };

}

function writeGlb( file, json, views ) {

	const parts = [];
	let at = 0;
	views.forEach( ( v, i ) => {

		json.bufferViews[ i ].byteOffset = at;
		json.bufferViews[ i ].byteLength = v.length;
		parts.push( v );
		at += v.length;
		const pad = ( 8 - at % 8 ) % 8;
		if ( pad ) parts.push( Buffer.alloc( pad ) );
		at += pad;

	} );
	json.buffers[ 0 ].byteLength = at;

	const raw = Buffer.from( JSON.stringify( json ) );
	const text = Buffer.alloc( ( raw.length + 3 ) & ~ 3, 32 );
	raw.copy( text );
	const head = Buffer.alloc( 20 ), chunk = Buffer.alloc( 8 );
	head.writeUInt32LE( 0x46546C67, 0 );
	head.writeUInt32LE( 2, 4 );
	head.writeUInt32LE( 28 + text.length + at, 8 );
	head.writeUInt32LE( text.length, 12 );
	head.writeUInt32LE( 0x4E4F534A, 16 );
	chunk.writeUInt32LE( at, 0 );
	chunk.writeUInt32LE( 0x004E4942, 4 );
	fs.writeFileSync( file, Buffer.concat( [ head, text, chunk, ...parts ] ) );

}

const imageOf = ( json, texture ) => {

	const t = json.textures[ texture ];
	return t.extensions?.KHR_texture_basisu?.source ?? t.extensions?.EXT_texture_webp?.source ?? t.source;

};

/** { slot: texture index } of a material, its extensions' slots too. */
function slotsOf( material ) {

	const out = {};
	const walk = ( o ) => {

		for ( const [ key, v ] of Object.entries( o ?? {} ) ) {

			if ( key.endsWith( 'Texture' ) && v?.index !== undefined ) out[ key ] = v.index;
			else if ( v && typeof v === 'object' ) walk( v );

		}

	};

	walk( material );
	return out;

}

/** The image a material of that name has in that slot, or null. */
function find( glb, material, slot ) {

	const m = glb.json.materials.find( ( x ) => x.name === material );
	const t = m && slotsOf( m )[ slot ];
	if ( t === undefined ) return null;
	const image = glb.json.images[ imageOf( glb.json, t ) ];
	return { data: glb.views[ image.bufferView ], mime: image.mimeType };

}

// ---- one image as WebP

const ktx2Size = ( b ) => [ b.readUInt32LE( 20 ), b.readUInt32LE( 24 ) ];

async function toWebp( { data, mime }, [ width, height ] ) {

	if ( mime === 'image/webp' ) return { data: Buffer.from( data ), how: 'as is' };
	const image = sharp( data );
	const meta = await image.metadata();
	if ( mime === 'image/png' && Math.max( meta.width, meta.height ) <= Math.max( width, height, 2048 ) ) return { data: await image.webp( { lossless: true, effort: 5 } ).toBuffer(), how: 'PNG, lossless' };
	if ( meta.width > width ) image.resize( width, height, { fit: 'fill', kernel: 'lanczos3' } );
	return { data: await image.webp( { quality: 95, smartSubsample: true, effort: 5 } ).toBuffer(), how: mime.slice( 6 ).toUpperCase() + ', q95' };

}

// ---- one character

async function convert( file ) {

	const c = path.basename( file ).replace( /( \(\d+\))?\.glb$/i, '' ).replace( /_Groom$/, '' );
	const entry = MATCH[ c ];
	if ( ! entry ) throw new Error( 'not in the match file' );
	const cloth = new Set( entry.primitives.filter( ( p ) => p.role === 'cloth' ).map( ( p ) => p.material ) );
	const target = readGlb( file ), { json, views } = target;

	// image index -> where it is used (a split body skin shares its outfit's images)
	const jobs = new Map();
	for ( const m of json.materials.filter( ( m ) => cloth.has( m.name ) ) ) {

		for ( const [ slot, t ] of Object.entries( slotsOf( m ) ) ) {

			const i = imageOf( json, t );
			if ( json.images[ i ].mimeType === 'image/ktx2' && ! jobs.has( i ) ) jobs.set( i, { material: m.name, slot } );

		}

	}

	if ( jobs.size === 0 ) return 'WebP already';

	const original = readGlb( /^[A-Z]:/i.test( entry.file ) ? entry.file : path.join( LIBRARY, entry.file ) );
	const source = readGlb( path.join( SOURCE, `${c}_Groom.glb` ) );
	const before = views.slice(), notes = [];
	for ( const [ i, { material, slot } ] of jobs ) {

		const image = json.images[ i ], now = views[ image.bufferView ], size = ktx2Size( now );
		const from = find( original, material, slot ), built = find( source, material, slot );
		if ( ! from || ! built ) throw new Error( `${material} ${slot}: no image in the ${from ? 'Source' : 'original'} GLB` );
		const corrected = ! from.data.equals( built.data );
		const given = IMAGES.get( image.name );
		const { data, how } = await toWebp( given ? { data: fs.readFileSync( given ), mime: 'image/png' } : corrected ? built : from, size );
		views[ image.bufferView ] = data;
		image.mimeType = 'image/webp';
		if ( corrected || how !== 'as is' ) notes.push( `${image.name}: ${given ? 'given' : corrected ? 'corrected' : 'original'}, ${how}` );

	}

	for ( const t of json.textures ) {

		const i = imageOf( json, json.textures.indexOf( t ) );
		if ( ! jobs.has( i ) ) continue;
		delete t.extensions.KHR_texture_basisu;
		t.extensions.EXT_texture_webp = { source: i };

	}

	for ( const key of [ 'extensionsUsed', 'extensionsRequired' ] ) json[ key ] = [ ...new Set( [ ...( json[ key ] ?? [] ), 'EXT_texture_webp' ] ) ];

	const out = path.join( OUT || path.dirname( file ), path.basename( file ) );
	const size = fs.statSync( file ).size;
	if ( DRY ) return `${jobs.size} images${notes.length ? '\n    ' + notes.join( '\n    ' ) : ''}`;

	const tmp = out + '.tmp';
	writeGlb( tmp, json, views );

	// read back: only the swapped images may differ
	const check = readGlb( tmp ), swapped = new Set( [ ...jobs.keys() ].map( ( i ) => json.images[ i ].bufferView ) );
	check.views.forEach( ( v, i ) => {

		if ( ! v.equals( swapped.has( i ) ? views[ i ] : before[ i ] ) ) throw new Error( `buffer view ${i} changed` );

	} );
	fs.renameSync( tmp, out );
	return `${jobs.size} images, ${( size / 1e6 ).toFixed( 1 )} -> ${( fs.statSync( out ).size / 1e6 ).toFixed( 1 )} MB${notes.length ? '\n    ' + notes.join( '\n    ' ) : ''}`;

}

let failed = 0;
for ( const f of fs.readdirSync( FOLDER ).filter( ( f ) => /_Groom( \(\d+\))?\.glb$/i.test( f ) ) ) {

	if ( ONLY.size && ! ONLY.has( f.replace( /_Groom( \(\d+\))?\.glb$/i, '' ) ) ) continue;
	try {

		console.log( `${f}: ${await convert( path.join( FOLDER, f ) )}` );

	} catch ( e ) {

		failed ++;
		console.log( `${f}: FAILED, ${e.message}` );

	}

}

if ( failed ) process.exit( 1 );
