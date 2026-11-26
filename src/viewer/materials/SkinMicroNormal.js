import * as THREE from 'three/webgpu';
import { texture, uniform } from 'three/tsl';

/**
 * Tiling skin micro-normal, the counterpart of the MetaHuman face material's "Micro Skin Detail"
 * normal: fine relief (pores and the criss-cross grooves between skin plateaus) far below the
 * resolution of the baked head normal map. Every MetaHuman head shares one UV layout, so a single
 * tile repeated over the UVs fits every character.
 *
 * A user-supplied tile at /Textures/SkinMicroNormal.png (tangent-space, OpenGL green-up, tileable)
 * replaces the procedural one when present; otherwise the tile is generated here: rgb = normal,
 * a = height (0 = deepest pore), used as micro-cavity for the specular.
 */

const SIZE = 512;

/** Average of the tile's height (alpha), so the micro-cavity averages to 1. */
export const microHeightMean = uniform( 1 );

function hash2( x, y, seed ) {

	let h = Math.imul( x, 374761393 ) + Math.imul( y, 668265263 ) + Math.imul( seed, 2147483647 );
	h = Math.imul( h ^ ( h >>> 13 ), 1274126177 );
	h ^= h >>> 16;
	return ( h >>> 0 ) / 4294967296;

}

/** Tileable Worley noise: [ F1, F2 ] distances in cell units, `cells` cells per tile side. */
function worley( u, v, cells, seed ) {

	const x = u * cells, y = v * cells;
	const cx = Math.floor( x ), cy = Math.floor( y );
	let f1 = 9, f2 = 9;
	for ( let j = - 1; j <= 1; j ++ ) {

		for ( let i = - 1; i <= 1; i ++ ) {

			const gx = cx + i, gy = cy + j;
			const wx = ( ( gx % cells ) + cells ) % cells, wy = ( ( gy % cells ) + cells ) % cells;
			const px = gx + hash2( wx, wy, seed ), py = gy + hash2( wx, wy, seed + 1 );
			const d = Math.hypot( px - x, py - y );
			if ( d < f1 ) {

				f2 = f1;
				f1 = d;

			} else if ( d < f2 ) f2 = d;

		}

	}

	return [ f1, f2 ];

}

const smoothstep = ( a, b, x ) => {

	const t = Math.min( 1, Math.max( 0, ( x - a ) / ( b - a ) ) );
	return t * t * ( 3 - 2 * t );

};

function proceduralTile() {

	const h = new Float32Array( SIZE * SIZE );
	for ( let y = 0; y < SIZE; y ++ ) {

		for ( let x = 0; x < SIZE; x ++ ) {

			const u = ( x + 0.5 ) / SIZE, v = ( y + 0.5 ) / SIZE;
			// grooves between skin plateaus (two scales), pores pitted into the plateaus
			const [ a1, a2 ] = worley( u, v, 10, 1 );
			const [ b1, b2 ] = worley( u, v, 23, 7 );
			const [ p1 ] = worley( u, v, 38, 13 );
			const grooves = 0.6 * ( 1 - smoothstep( 0, 0.12, a2 - a1 ) ) + 0.4 * ( 1 - smoothstep( 0, 0.1, b2 - b1 ) );
			const poreSize = 0.16 + 0.12 * hash2( Math.floor( u * 38 ), Math.floor( v * 38 ), 5 );
			const pore = 1 - smoothstep( poreSize * 0.3, poreSize, p1 );
			const grain = hash2( x, y, 21 ) - 0.5;
			h[ y * SIZE + x ] = 1 - 0.45 * grooves - 0.75 * pore + 0.06 * grain;

		}

	}

	let sum = 0;
	for ( const v of h ) sum += Math.min( 1, Math.max( 0, v ) );
	microHeightMean.value = sum / h.length;

	const data = new Uint8Array( SIZE * SIZE * 4 );
	const at = ( x, y ) => h[ ( ( y + SIZE ) % SIZE ) * SIZE + ( ( x + SIZE ) % SIZE ) ];
	const k = 2.2; // slope scale of the height field
	for ( let y = 0; y < SIZE; y ++ ) {

		for ( let x = 0; x < SIZE; x ++ ) {

			const dx = ( at( x + 1, y ) - at( x - 1, y ) ) * k;
			// texture rows run top-down while v (and OpenGL green) points up
			const dy = ( at( x, y - 1 ) - at( x, y + 1 ) ) * k;
			const l = Math.hypot( dx, dy, 1 );
			const i = ( y * SIZE + x ) * 4;
			data[ i ] = ( - dx / l * 0.5 + 0.5 ) * 255;
			data[ i + 1 ] = ( - dy / l * 0.5 + 0.5 ) * 255;
			data[ i + 2 ] = ( 1 / l * 0.5 + 0.5 ) * 255;
			data[ i + 3 ] = Math.min( 1, Math.max( 0, at( x, y ) ) ) * 255;

		}

	}

	const tex = new THREE.DataTexture( data, SIZE, SIZE, THREE.RGBAFormat );
	tex.flipY = false;
	return tex;

}

function setup( tex ) {

	tex.name = 'SkinMicroNormal';
	tex.colorSpace = THREE.NoColorSpace;
	tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
	tex.magFilter = THREE.LinearFilter;
	tex.minFilter = THREE.LinearMipmapLinearFilter;
	// mip levels average the relief towards flat, which fades it out with distance (no shimmer)
	tex.generateMipmaps = true;
	tex.anisotropy = 8;
	tex.needsUpdate = true;
	return tex;

}

/** The tile; procedural until the user's tile (if any) has loaded. */
let tile = setup( proceduralTile() );
const nodes = new Set();

/** A texture node sampling the shared tile at `uvNode`; follows the swap to the user's tile. */
export function skinMicroNormalNode( uvNode ) {

	const node = texture( tile, uvNode );
	nodes.add( node );
	return node;

}

new THREE.TextureLoader().load( '/Textures/SkinMicroNormal.png', ( t ) => {

	t.flipY = false;
	tile = setup( t );
	tile.userData.external = true;
	microHeightMean.value = 1; // assume no height in a supplied tile's alpha (opaque = 1)
	for ( const node of nodes ) node.value = tile;

}, undefined, () => {} );
