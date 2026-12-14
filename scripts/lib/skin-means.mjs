/**
 * Skin averages of a character's head maps, read before they're compressed (a KTX2 texture can't be
 * read back): the same sampling as skinRoughnessMean / skinAlbedoMean in CharacterMaterials.js.
 * Used by scripts/ktx2-textures.mjs and scripts/swap-head-roughness.mjs. Images are encoded bytes
 * (png / jpg / webp).
 */
import sharp from 'sharp';

const SRGB_TO_LINEAR = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
const pixels = ( image, size ) => sharp( Buffer.from( image ) ).resize( size, size, { fit: 'fill' } ).ensureAlpha().raw().toBuffer();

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

/** Per-channel average (0–1) of a roughness image over the albedo's skin texels (all texels without an albedo). */
export async function skinMeans( roughImage, albedoImage ) {

	if ( ! albedoImage ) {

		const d = await pixels( roughImage, 64 );
		return [ 0, 1, 2 ].map( ( c ) => {

			let s = 0;
			for ( let i = c; i < d.length; i += 4 ) s += d[ i ];
			return s / ( d.length / 4 ) / 255;

		} );

	}

	const r = await pixels( roughImage, 128 ), texels = skinTexels( await pixels( albedoImage, 128 ) );
	const sum = [ 0, 0, 0 ];
	for ( const i of texels ) for ( let c = 0; c < 3; c ++ ) sum[ c ] += r[ i + c ];
	return texels.length > 100 ? sum.map( ( s ) => s / texels.length / 255 ) : skinMeans( roughImage, null );

}

/** Geometric mean of the albedo's skin texels, linear RGB (null when too few). */
export async function albedoMean( albedoImage ) {

	const d = await pixels( albedoImage, 128 ), texels = skinTexels( d );
	const sum = [ 0, 0, 0 ];
	for ( const i of texels ) for ( let k = 0; k < 3; k ++ ) sum[ k ] += Math.log( Math.max( SRGB_TO_LINEAR( d[ i + k ] ), 1e-4 ) );
	return texels.length > 100 ? sum.map( ( v ) => Math.exp( v / texels.length ) ) : null;

}
