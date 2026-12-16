#!/usr/bin/env node
/**
 * Neck to match the face, within the head's own texture. A MetaHuman head mesh carries its neck and
 * upper chest, and some `T_Head_BC` maps paint them in another tone (Nurse_F: 25 % darker and yellower
 * under the jaw than the cheeks, redder again on the chest), which no body match can fix.
 *
 *   node scripts/match-neck-tone.mjs <source.glb> [--into <packed.glb> <out.glb>]... [--strength 0.9] [--preview <out.png>]
 *
 * Below the jaw line (in the MetaHuman head UV layout, faded in over 7 % of the map) the low
 * frequencies of the albedo are brought to the skin tone of the lower face (linear RGB, per channel,
 * the nose and lips left out); the pores, moles and creases are a ratio on top and stay.
 *
 * Reads the uncompressed head map of <source.glb> (Y:/MH_Build/Source/<C>_Groom.glb), writes the fixed
 * one back there (marked extras.neckTone, so it isn't applied twice) and, per --into, as KTX2 in a copy
 * of a packed character: everything else in that file stays byte for byte.
 */
import fs from 'fs';
import sharp from 'sharp';
import { encodeKtx2, findKtx } from './ktx2-encode.mjs';
import { albedoMean } from './lib/skin-means.mjs';

const args = process.argv.slice( 2 ), into = [];
let strength = 0.9, preview = null, source = null;
while ( args.length ) {

	const a = args.shift();
	if ( a === '--into' ) into.push( [ args.shift(), args.shift() ] );
	else if ( a === '--strength' ) strength = Number( args.shift() );
	else if ( a === '--preview' ) preview = args.shift();
	else source = a;

}

if ( ! source || into.some( ( p ) => ! p[ 1 ] ) ) {

	console.error( 'usage: node scripts/match-neck-tone.mjs <source.glb> [--into <packed.glb> <out.glb>]... [--strength 0.9] [--preview <out.png>]' );
	process.exit( 1 );

}

const BLUR = 0.03; // of the map's width: what counts as tone rather than detail
const FADE = 0.07;

function read( file ) {

	const b = fs.readFileSync( file ), n = b.readUInt32LE( 12 );
	const json = JSON.parse( b.subarray( 20, 20 + n ) ), bin = b.subarray( 28 + n );
	const views = json.bufferViews.map( ( v ) => bin.subarray( v.byteOffset ?? 0, ( v.byteOffset ?? 0 ) + v.byteLength ) );
	const head = json.materials.find( ( m ) => /^head(\.\d+)?$/i.test( m.name ) );
	const t = json.textures[ head.pbrMetallicRoughness.baseColorTexture.index ];
	const image = json.images[ t.extensions?.KHR_texture_basisu?.source ?? t.extensions?.EXT_texture_webp?.source ?? t.source ];
	return { json, views, image };

}

function write( file, { json, views } ) {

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

	const raw = Buffer.from( JSON.stringify( json ) ), text = Buffer.alloc( ( raw.length + 3 ) & ~ 3, 32 );
	raw.copy( text );
	const header = Buffer.alloc( 20 ), chunk = Buffer.alloc( 8 );
	header.write( 'glTF', 0 );
	header.writeUInt32LE( 2, 4 );
	header.writeUInt32LE( 28 + text.length + at, 8 );
	header.writeUInt32LE( text.length, 12 );
	header.write( 'JSON', 16 );
	chunk.writeUInt32LE( at, 0 );
	chunk.writeUInt32LE( 0x004e4942, 4 );
	fs.writeFileSync( `${file}.tmp`, Buffer.concat( [ header, text, chunk, ...parts ] ) );
	fs.renameSync( `${file}.tmp`, file );

}

const toLinear = Float32Array.from( { length: 256 }, ( _, i ) => i / 255 <= 0.04045 ? i / 255 / 12.92 : ( ( i / 255 + 0.055 ) / 1.055 ) ** 2.4 );
const toSRGB = ( x ) => 255 * ( x <= 0.0031308 ? x * 12.92 : 1.055 * x ** ( 1 / 2.4 ) - 0.055 );
const smooth = ( a, b, x ) => {

	const t = Math.min( 1, Math.max( 0, ( x - a ) / ( b - a ) ) );
	return t * t * ( 3 - 2 * t );

};

const src = read( source );
let fixed = src.views[ src.image.bufferView ];
if ( src.image.extras?.neckTone ) console.log( `${source}: already matched` );
else {

	const { data, info } = await sharp( fixed ).removeAlpha().raw().toBuffer( { resolveWithObject: true } );
	const { width: W, height: H } = info;
	const low = await sharp( data, { raw: { width: W, height: H, channels: 3 } } ).blur( W * BLUR ).raw().toBuffer();

	// the lower face: the cheeks to the jaw, without the nose and lips
	const samples = [[], [], []];
	for ( let y = Math.round( 0.5 * H ); y < 0.69 * H; y += 4 ) {

		for ( let x = Math.round( 0.24 * W ); x < 0.76 * W; x += 4 ) {

			if ( Math.abs( x / W - 0.5 ) < 0.11 && y < 0.65 * H ) continue;
			for ( let c = 0; c < 3; c ++ ) samples[ c ].push( toLinear[ data[ ( y * W + x ) * 3 + c ] ] );

		}

	}

	const tone = samples.map( ( s ) => s.sort( ( a, b ) => a - b )[ s.length >> 1 ] );

	for ( let y = 0; y < H; y ++ ) {

		for ( let x = 0; x < W; x ++ ) {

			const side = Math.min( 1, Math.abs( x / W - 0.5 ) / 0.33 );
			const jaw = 0.67 - 0.02 * side * side;
			const k = strength * smooth( jaw, jaw + FADE, y / H );
			if ( k === 0 ) continue;
			for ( let c = 0, i = ( y * W + x ) * 3; c < 3; c ++, i ++ ) {

				const gain = ( tone[ c ] / Math.max( 0.002, toLinear[ low[ i ] ] ) ) ** k;
				data[ i ] = Math.round( Math.min( 255, toSRGB( toLinear[ data[ i ] ] * gain ) ) );

			}

		}

	}

	fixed = await sharp( data, { raw: { width: W, height: H, channels: 3 } } ).jpeg( { quality: 96, chromaSubsampling: '4:4:4' } ).toBuffer();
	src.views[ src.image.bufferView ] = fixed;
	src.image.mimeType = 'image/jpeg';
	src.image.extras = { ...src.image.extras, neckTone: tone.map( ( v ) => + v.toFixed( 4 ) ) };
	write( source, src );
	console.log( `${source}: neck to ${tone.map( ( v ) => v.toFixed( 3 ) ).join( ' ' )}` );

}

if ( preview ) await sharp( fixed ).resize( 1100 ).png().toFile( preview );

if ( into.length ) {

	const { data } = await encodeKtx2( Buffer.from( fixed ), { kind: 'color', srgb: true, maxSize: 0, ktx: findKtx( null ) } );
	const mean = await albedoMean( fixed );
	for ( const [ from, to ] of into ) {

		const g = read( from );
		const before = g.views[ g.image.bufferView ].length;
		g.views[ g.image.bufferView ] = Buffer.from( data );
		if ( mean && g.image.extras?.skinAlbedoMean ) g.image.extras.skinAlbedoMean = mean.map( ( v ) => + v.toFixed( 5 ) );
		write( to, g );
		console.log( `${to}: head map ${( before / 1024 ).toFixed( 0 )} -> ${( data.length / 1024 ).toFixed( 0 )} KB` );

	}

}
