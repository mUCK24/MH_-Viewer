#!/usr/bin/env node
/**
 * Converts a character's large textures to KTX2 (Basis Universal UASTC + Zstandard), so the GPU
 * keeps them compressed: BC7 on desktop, 1 byte per texel instead of 4 (a 4096² head map is 21 MB
 * of GPU memory instead of 85), with the mipmaps prebuilt and no image decode at load.
 *
 *   node scripts/ktx2-textures.mjs <in.glb> <out.glb> [--min 2048] [--rough-size 2048] [--rough-rdo 1] [--drop-images A,B] [--ktx <path to ktx.exe>]
 *
 * Only textures at least `--min` texels on a side are converted (the head and cloth maps carry
 * almost all of the memory); smaller ones stay as they are, `--min 1` converts every one (a shipped
 * character, claude/PLAN_ALL_CHARACTERS.md Phase 4). Encoding per kind of map: see ktx2-encode.mjs.
 * `--drop-images` removes those images (glTF image names) from every material using them first,
 * e.g. the teeth images the common teeth set replaces at load (TeethMaps.js).
 * `--rough-size` scales the roughness map down to that many texels on a side (0 keeps its size);
 * `--rough-rdo` trades its file size for quality (higher: smaller, noisier).
 *
 * The viewer reads a few averages from the skin's maps on the CPU (CharacterMaterials
 * skinRoughnessMean / skinAlbedoMean), which a compressed texture can't give: they're computed here
 * from the source images and stored in the image's extras (three puts them in texture.userData).
 *
 * Needs KTX-Software 4.x (`ktx`, https://github.com/KhronosGroup/KTX-Software/releases).
 */
import fs from 'fs';
import sharp from 'sharp';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRTextureBasisu } from '@gltf-transform/extensions';
import { getTextureColorSpace, listTextureSlots } from '@gltf-transform/functions';
import { encodeKtx2, findKtx } from './ktx2-encode.mjs';

const args = process.argv.slice( 2 );
const option = ( name, fallback ) => args.includes( name ) ? args[ args.indexOf( name ) + 1 ] : fallback;
const [ input, output ] = args.filter( ( a, i ) => ! a.startsWith( '--' ) && ! args[ i - 1 ]?.startsWith( '--' ) );
if ( ! input || ! output ) {

	console.error( 'usage: node scripts/ktx2-textures.mjs <in.glb> <out.glb> [--min 2048] [--rough-size 2048] [--rough-rdo 1] [--ktx <path to ktx.exe>]' );
	process.exit( 1 );

}

const MIN = Number( option( '--min', 2048 ) );
const ROUGH_SIZE = Number( option( '--rough-size', 2048 ) );
const ROUGH_RDO = Number( option( '--rough-rdo', 1 ) );
const KTX = findKtx( option( '--ktx', null ) );
const DROP = new Set( ( option( '--drop-images', '' ) ).split( ',' ).map( ( s ) => s.trim().toLowerCase() ).filter( Boolean ) );

const io = new NodeIO().registerExtensions( ALL_EXTENSIONS );
const doc = await io.read( input );

// ---- images nothing should ship (disposing a texture unlinks it from every material and extension)

let dropped = 0;
for ( const tex of doc.getRoot().listTextures() ) {

	if ( ! DROP.has( ( tex.getName() ?? '' ).toLowerCase() ) ) continue;
	tex.dispose();
	dropped ++;

}

// ---- skin averages (same sampling as CharacterMaterials, before the images are compressed)

const SRGB_TO_LINEAR = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
const pixels = ( tex, size ) => sharp( Buffer.from( tex.getImage() ) ).resize( size, size, { fit: 'fill' } ).ensureAlpha().raw().toBuffer();
// texels that hold skin: not the empty UV space, not painted hair (luminance under 0.2 of the median,
// e.g. CineMale02's painted hairline); the same rule as skinTexels() in CharacterMaterials.js
function skinTexels( a ) {

	const luma = ( i ) => 0.2126 * SRGB_TO_LINEAR( a[ i ] ) + 0.7152 * SRGB_TO_LINEAR( a[ i + 1 ] ) + 0.0722 * SRGB_TO_LINEAR( a[ i + 2 ] );
	const texels = [];
	for ( let i = 0; i < a.length; i += 4 ) if ( ! ( a[ i + 3 ] < 128 || a[ i ] + a[ i + 1 ] + a[ i + 2 ] < 60 ) ) texels.push( i );
	if ( texels.length === 0 ) return texels;
	const median = texels.map( luma ).sort( ( x, y ) => x - y )[ texels.length >> 1 ];
	return texels.filter( ( i ) => luma( i ) > 0.2 * median );

}

async function skinMeans( roughTex, albedoTex ) {

	if ( ! albedoTex ) {

		const d = await pixels( roughTex, 64 );
		return [ 0, 1, 2 ].map( ( c ) => {

			let s = 0;
			for ( let i = c; i < d.length; i += 4 ) s += d[ i ];
			return s / ( d.length / 4 ) / 255;

		} );

	}

	const r = await pixels( roughTex, 128 ), texels = skinTexels( await pixels( albedoTex, 128 ) );
	const sum = [ 0, 0, 0 ];
	for ( const i of texels ) for ( let c = 0; c < 3; c ++ ) sum[ c ] += r[ i + c ];
	return texels.length > 100 ? sum.map( ( s ) => s / texels.length / 255 ) : skinMeans( roughTex, null );

}

async function albedoMean( tex ) {

	const d = await pixels( tex, 128 ), texels = skinTexels( d );
	const sum = [ 0, 0, 0 ];
	for ( const i of texels ) for ( let k = 0; k < 3; k ++ ) sum[ k ] += Math.log( Math.max( SRGB_TO_LINEAR( d[ i + k ] ), 1e-4 ) );
	return texels.length > 100 ? sum.map( ( v ) => Math.exp( v / texels.length ) ) : null;

}

const large = new Set( doc.getRoot().listTextures().filter( ( t ) => {

	const [ w, h ] = t.getSize() ?? [ 0, 0 ];
	return Math.max( w, h ) >= MIN && t.getMimeType() !== 'image/ktx2';

} ) );

for ( const m of doc.getRoot().listMaterials() ) {

	const rough = m.getMetallicRoughnessTexture(), albedo = m.getBaseColorTexture();
	if ( rough && large.has( rough ) ) rough.setExtras( { ...rough.getExtras(), skinMeans: ( await skinMeans( rough, albedo ) ).map( ( v ) => + v.toFixed( 5 ) ) } );
	if ( albedo && large.has( albedo ) ) {

		const mean = await albedoMean( albedo );
		if ( mean ) albedo.setExtras( { ...albedo.getExtras(), skinAlbedoMean: mean.map( ( v ) => + v.toFixed( 5 ) ) } );

	}

}

// ---- encode (settings and measurements: ktx2-encode.mjs)

let before = 0, after = 0, gpuBefore = 0, gpuAfter = 0;
for ( const tex of large ) {

	const name = tex.getName() || tex.getURI() || 'texture';
	const srgb = getTextureColorSpace( tex ) === 'srgb';
	const normal = listTextureSlots( tex ).includes( 'normalTexture' );
	const kind = srgb ? 'color' : normal ? 'normal' : 'data';
	const source = Buffer.from( tex.getImage() );

	const t0 = Date.now();
	// the roughness map may be scaled down (its values are linear: plain filtering is right)
	const { data, width: w, height: h, sourceWidth: sw, sourceHeight: sh } = await encodeKtx2( source, { kind, srgb, maxSize: kind === 'data' ? ROUGH_SIZE : 0, roughRdo: ROUGH_RDO, ktx: KTX } );
	tex.setImage( new Uint8Array( data ) ).setMimeType( 'image/ktx2' );

	const mips = 4 / 3;
	before += source.length; after += data.length;
	gpuBefore += sw * sh * 4 * mips; gpuAfter += w * h * mips;
	console.log( `  ${name} ${w}x${h}${w !== sw || h !== sh ? ` (from ${sw}x${sh})` : ''} ${srgb ? 'sRGB' : 'linear'}${normal ? ' normal' : ''}: ${( source.length / 1048576 ).toFixed( 1 )} -> ${( data.length / 1048576 ).toFixed( 1 )} MB (${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s)` );

}

if ( large.size ) doc.createExtension( KHRTextureBasisu ).setRequired( true );
await io.write( output, doc );

const mb = ( b ) => ( b / 1048576 ).toFixed( 1 );
console.log( `${output}: ${dropped ? `${dropped} images dropped, ` : ''}${large.size} textures to KTX2, ${mb( before )} -> ${mb( after )} MB in the file, GPU ${mb( gpuBefore )} -> ${mb( gpuAfter )} MB; file ${mb( fs.statSync( input ).size )} -> ${mb( fs.statSync( output ).size )} MB` );
