/**
 * `.hair` — compact binary strand groom for the viewer (src/viewer/hair/HairStrands.js).
 *
 * Space: character space of the target model in METERS, glTF axes (+Y up, character faces +Z).
 * The viewer converts Unreal centimetre exports to meters at load (Character.normalizeUnits), so
 * the runtime maps file meters back into the model's own units before attaching to the head bone.
 *
 * Layout (little endian, every section 4-byte aligned):
 *   0   char[4]  'HAIR'
 *   4   uint32   version (1)
 *   8   uint32   strandCount
 *   12  uint32   pointsPerStrand (every strand is resampled to this count)
 *   16  float32  bboxMin[3]   (m)
 *   28  float32  bboxMax[3]   (m)
 *   40  float32  maxWidth     (m)
 *   44  uint32   flags        (bit 0: root UVs present)
 *   48  uint32   nameBytes    (utf-8 target model name, '' = any model), padded to 4
 *   ..  uint16   positions[strandCount * pointsPerStrand * 3]  unorm, relative to the bbox
 *   ..  uint16   rootUV[strandCount * 2]                       unorm 0..1 (when flag bit 0)
 *   ..  uint16   width[strandCount]                            unorm, relative to maxWidth
 *
 * Strands are stored in a shuffled order, so any prefix is a uniform subsample: the runtime
 * implements strand-decimation LOD by drawing only the first N strands.
 */

import fs from 'node:fs';

export const HAIR_MAGIC = 'HAIR';
export const HAIR_VERSION = 1;

const align4 = ( n ) => ( n + 3 ) & ~ 3;

/** Deterministic PRNG (mulberry32). */
export function rng( seed = 1 ) {

	let a = seed >>> 0;
	return () => {

		a = ( a + 0x6D2B79F5 ) >>> 0;
		let t = a;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};

}

/**
 * Resamples a polyline (flat xyz array) to `count` points evenly spaced by arc length.
 */
export function resample( pts, count ) {

	const n = pts.length / 3;
	const out = new Float32Array( count * 3 );
	if ( n < 2 ) {

		for ( let i = 0; i < count; i ++ ) out.set( pts.subarray ? pts.subarray( 0, 3 ) : pts.slice( 0, 3 ), i * 3 );
		return out;

	}

	const acc = new Float64Array( n );
	for ( let i = 1; i < n; i ++ ) {

		const dx = pts[ i * 3 ] - pts[ i * 3 - 3 ], dy = pts[ i * 3 + 1 ] - pts[ i * 3 - 2 ], dz = pts[ i * 3 + 2 ] - pts[ i * 3 - 1 ];
		acc[ i ] = acc[ i - 1 ] + Math.hypot( dx, dy, dz );

	}

	const total = acc[ n - 1 ] || 1;
	let seg = 0;
	for ( let k = 0; k < count; k ++ ) {

		const s = total * k / ( count - 1 );
		while ( seg < n - 2 && acc[ seg + 1 ] < s ) seg ++;
		const l = acc[ seg + 1 ] - acc[ seg ];
		const f = l > 0 ? Math.min( 1, Math.max( 0, ( s - acc[ seg ] ) / l ) ) : 0;
		for ( let c = 0; c < 3; c ++ ) out[ k * 3 + c ] = pts[ seg * 3 + c ] * ( 1 - f ) + pts[ seg * 3 + 3 + c ] * f;

	}

	return out;

}

/**
 * Writes a .hair file.
 * @param {string} file
 * @param {{ strands: Float32Array[], widths: number[], rootUVs?: number[][], points: number, target?: string, seed?: number }} groom
 *   strands: resampled polylines (meters, glTF character space), root first.
 */
export function writeHair( file, { strands, widths, rootUVs = null, points, target = '', seed = 7 } ) {

	const count = strands.length;
	const order = [ ...Array( count ).keys() ];
	const rand = rng( seed );
	for ( let i = count - 1; i > 0; i -- ) {

		const j = Math.floor( rand() * ( i + 1 ) );
		[ order[ i ], order[ j ] ] = [ order[ j ], order[ i ] ];

	}

	const min = [ Infinity, Infinity, Infinity ], max = [ - Infinity, - Infinity, - Infinity ];
	for ( const s of strands ) for ( let i = 0; i < s.length; i ++ ) {

		const c = i % 3;
		if ( s[ i ] < min[ c ] ) min[ c ] = s[ i ];
		if ( s[ i ] > max[ c ] ) max[ c ] = s[ i ];

	}

	const size = max.map( ( v, c ) => Math.max( v - min[ c ], 1e-6 ) );
	// a loop, not Math.max( ...widths ): a spread of ~125k strands overflows the call stack
	let maxWidth = 1e-7;
	for ( const w of widths ) if ( w > maxWidth ) maxWidth = w;
	const name = Buffer.from( target, 'utf8' );

	const headerBytes = 52 + align4( name.length );
	const posBytes = align4( count * points * 3 * 2 );
	const uvBytes = rootUVs ? align4( count * 4 ) : 0;
	const widthBytes = align4( count * 2 );
	const buf = Buffer.alloc( headerBytes + posBytes + uvBytes + widthBytes );

	buf.write( HAIR_MAGIC, 0, 'ascii' );
	buf.writeUInt32LE( HAIR_VERSION, 4 );
	buf.writeUInt32LE( count, 8 );
	buf.writeUInt32LE( points, 12 );
	for ( let c = 0; c < 3; c ++ ) {

		buf.writeFloatLE( min[ c ], 16 + c * 4 );
		buf.writeFloatLE( max[ c ], 28 + c * 4 );

	}

	buf.writeFloatLE( maxWidth, 40 );
	buf.writeUInt32LE( rootUVs ? 1 : 0, 44 );
	buf.writeUInt32LE( name.length, 48 );
	name.copy( buf, 52 );

	const q = ( v, c ) => Math.round( Math.min( 1, Math.max( 0, ( v - min[ c ] ) / size[ c ] ) ) * 65535 );
	let o = headerBytes;
	for ( const si of order ) {

		const s = strands[ si ];
		for ( let i = 0; i < points * 3; i ++, o += 2 ) buf.writeUInt16LE( q( s[ i ], i % 3 ), o );

	}

	o = headerBytes + posBytes;
	if ( rootUVs ) {

		for ( const si of order ) {

			const [ u, v ] = rootUVs[ si ];
			buf.writeUInt16LE( Math.round( Math.min( 1, Math.max( 0, u - Math.floor( u ) ) ) * 65535 ), o );
			buf.writeUInt16LE( Math.round( Math.min( 1, Math.max( 0, v - Math.floor( v ) ) ) * 65535 ), o + 2 );
			o += 4;

		}

		o = headerBytes + posBytes + uvBytes;

	}

	for ( const si of order ) {

		buf.writeUInt16LE( Math.round( widths[ si ] / maxWidth * 65535 ), o );
		o += 2;

	}

	fs.writeFileSync( file, buf );
	return { bytes: buf.length, count, points, min, max, maxWidth };

}

/** Reads a .hair file back to writeHair's input (positions dequantised, in the file's shuffled order). */
export function readHair( file ) {

	const buf = fs.readFileSync( file );
	if ( buf.toString( 'ascii', 0, 4 ) !== HAIR_MAGIC ) throw new Error( `${file}: not a .hair file` );
	const count = buf.readUInt32LE( 8 ), points = buf.readUInt32LE( 12 );
	const min = [ 0, 1, 2 ].map( ( c ) => buf.readFloatLE( 16 + c * 4 ) );
	const max = [ 0, 1, 2 ].map( ( c ) => buf.readFloatLE( 28 + c * 4 ) );
	const size = max.map( ( v, c ) => Math.max( v - min[ c ], 1e-6 ) );
	const maxWidth = buf.readFloatLE( 40 ), hasUV = buf.readUInt32LE( 44 ) & 1, nameBytes = buf.readUInt32LE( 48 );
	const target = buf.toString( 'utf8', 52, 52 + nameBytes );

	let o = 52 + align4( nameBytes );
	const strands = [];
	for ( let si = 0; si < count; si ++ ) {

		const s = new Float32Array( points * 3 );
		for ( let i = 0; i < points * 3; i ++, o += 2 ) s[ i ] = min[ i % 3 ] + buf.readUInt16LE( o ) / 65535 * size[ i % 3 ];
		strands.push( s );

	}

	o = 52 + align4( nameBytes ) + align4( count * points * 6 );
	let rootUVs = null;
	if ( hasUV ) {

		rootUVs = [];
		for ( let si = 0; si < count; si ++, o += 4 ) rootUVs.push( [ buf.readUInt16LE( o ) / 65535, buf.readUInt16LE( o + 2 ) / 65535 ] );

	}

	const widths = [];
	for ( let si = 0; si < count; si ++, o += 2 ) widths.push( buf.readUInt16LE( o ) / 65535 * maxWidth );
	return { strands, widths, rootUVs, points, target };

}

/** Joins several .hair files of one target into one (same points per strand; reshuffled, so any prefix stays a uniform subsample). */
export function mergeHair( files, out ) {

	const parts = files.map( readHair );
	const points = parts[ 0 ].points;
	if ( parts.some( ( p ) => p.points !== points ) ) throw new Error( `mergeHair: ${files.join( ', ' )} differ in points per strand` );
	const uv = parts.every( ( p ) => p.rootUVs );
	return writeHair( out, {
		strands: parts.flatMap( ( p ) => p.strands ), widths: parts.flatMap( ( p ) => p.widths ),
		rootUVs: uv ? parts.flatMap( ( p ) => p.rootUVs ) : null, points, target: parts[ 0 ].target
	} );

}

// ---- minimal glTF/GLB reader (positions / uvs / indices of one primitive) ----------------

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const TYPED = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };

export function readGLB( file ) {

	const b = fs.readFileSync( file );
	if ( b.toString( 'ascii', 0, 4 ) !== 'glTF' ) throw new Error( `${file}: not a .glb` );
	const jsonLen = b.readUInt32LE( 12 );
	const json = JSON.parse( b.toString( 'utf8', 20, 20 + jsonLen ) );
	const binStart = 20 + jsonLen + 8;
	const bin = b.subarray( binStart, binStart + b.readUInt32LE( 20 + jsonLen ) );
	// texture extensions (EXT_texture_webp, KHR_texture_basisu) don't matter here; compressed geometry does
	const geometryExt = ( json.extensionsRequired ?? [] ).filter( ( e ) => /draco|meshopt|quantization/i.test( e ) );
	if ( geometryExt.length ) throw new Error( `${file}: compressed geometry (${geometryExt}) is not supported by this reader` );

	const accessor = ( i ) => {

		const a = json.accessors[ i ];
		const view = json.bufferViews[ a.bufferView ];
		const n = COMPONENTS[ a.type ];
		const T = TYPED[ a.componentType ];
		const stride = view.byteStride || n * T.BYTES_PER_ELEMENT;
		const start = ( view.byteOffset || 0 ) + ( a.byteOffset || 0 );
		const out = new ( a.componentType === 5126 ? Float32Array : T )( a.count * n );
		const dv = new DataView( bin.buffer, bin.byteOffset + start );
		const read = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[ a.componentType ];
		for ( let e = 0; e < a.count; e ++ ) for ( let c = 0; c < n; c ++ ) out[ e * n + c ] = dv[ read ]( e * stride + c * T.BYTES_PER_ELEMENT, true );
		return out;

	};

	return { json, accessor };

}

/**
 * World-space (scene, file units) positions / normals / uvs / indices of the primitive that uses
 * the material matching `materialRe` (default: the MetaHuman "Head" / "Head.001" material).
 */
export function readHeadMesh( file, materialRe = /^head(\.\d+)?$/i ) {

	const { json, accessor } = readGLB( file );
	const parents = {};
	json.nodes.forEach( ( n, i ) => ( n.children || [] ).forEach( ( c ) => parents[ c ] = i ) );

	for ( const [ ni, node ] of json.nodes.entries() ) {

		if ( node.mesh === undefined ) continue;
		for ( const prim of json.meshes[ node.mesh ].primitives ) {

			const mat = json.materials?.[ prim.material ];
			if ( ! mat || ! materialRe.test( mat.name || '' ) ) continue;

			// node world matrix (column-major), parents first
			let m = identity();
			for ( let i = ni; i !== undefined; i = parents[ i ] ) m = mul( localMatrix( json.nodes[ i ] ), m );

			const pos = accessor( prim.attributes.POSITION );
			const nrm = prim.attributes.NORMAL !== undefined ? accessor( prim.attributes.NORMAL ) : null;
			const uv = prim.attributes.TEXCOORD_0 !== undefined ? accessor( prim.attributes.TEXCOORD_0 ) : null;
			const index = prim.indices !== undefined ? accessor( prim.indices ) : null;
			for ( let i = 0; i < pos.length; i += 3 ) {

				const [ x, y, z ] = [ pos[ i ], pos[ i + 1 ], pos[ i + 2 ] ];
				pos[ i ] = m[ 0 ] * x + m[ 4 ] * y + m[ 8 ] * z + m[ 12 ];
				pos[ i + 1 ] = m[ 1 ] * x + m[ 5 ] * y + m[ 9 ] * z + m[ 13 ];
				pos[ i + 2 ] = m[ 2 ] * x + m[ 6 ] * y + m[ 10 ] * z + m[ 14 ];
				if ( nrm ) {

					const [ a, b, c ] = [ nrm[ i ], nrm[ i + 1 ], nrm[ i + 2 ] ];
					const nx = m[ 0 ] * a + m[ 4 ] * b + m[ 8 ] * c, ny = m[ 1 ] * a + m[ 5 ] * b + m[ 9 ] * c, nz = m[ 2 ] * a + m[ 6 ] * b + m[ 10 ] * c;
					const l = Math.hypot( nx, ny, nz ) || 1;
					nrm[ i ] = nx / l; nrm[ i + 1 ] = ny / l; nrm[ i + 2 ] = nz / l;

				}

			}

			return { position: pos, normal: nrm, uv, index, name: node.name, material: mat.name };

		}

	}

	throw new Error( `${file}: no primitive with a material matching ${materialRe}` );

}

/** Same height heuristic as Character.normalizeUnits: returns meters per file unit. */
export function unitScaleFromHeight( height ) {

	if ( height > 50 && height < 400 ) return 0.01;
	if ( height > 400 && height < 4000 ) return 0.001;
	if ( height < 0.3 || height > 4 ) return 1.8 / height;
	return 1;

}

/** Height of every POSITION accessor's bounds in the scene (bind pose, matches the viewer). */
export function modelHeight( file ) {

	const { json } = readGLB( file );
	let lo = Infinity, hi = - Infinity;
	for ( const mesh of json.meshes ) for ( const p of mesh.primitives ) {

		const a = json.accessors[ p.attributes.POSITION ];
		if ( a.min && a.max ) {

			lo = Math.min( lo, a.min[ 1 ] );
			hi = Math.max( hi, a.max[ 1 ] );

		}

	}

	return hi - lo;

}

function identity() {

	return [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ];

}

function mul( a, b ) {

	const o = new Array( 16 );
	for ( let c = 0; c < 4; c ++ ) for ( let r = 0; r < 4; r ++ ) {

		let s = 0;
		for ( let k = 0; k < 4; k ++ ) s += a[ k * 4 + r ] * b[ c * 4 + k ];
		o[ c * 4 + r ] = s;

	}

	return o;

}

function localMatrix( n ) {

	if ( n.matrix ) return n.matrix.slice();
	const [ x, y, z, w ] = n.rotation || [ 0, 0, 0, 1 ];
	const [ sx, sy, sz ] = n.scale || [ 1, 1, 1 ];
	const [ tx, ty, tz ] = n.translation || [ 0, 0, 0 ];
	return [
		( 1 - 2 * ( y * y + z * z ) ) * sx, 2 * ( x * y + z * w ) * sx, 2 * ( x * z - y * w ) * sx, 0,
		2 * ( x * y - z * w ) * sy, ( 1 - 2 * ( x * x + z * z ) ) * sy, 2 * ( y * z + x * w ) * sy, 0,
		2 * ( x * z + y * w ) * sz, 2 * ( y * z - x * w ) * sz, ( 1 - 2 * ( x * x + y * y ) ) * sz, 0,
		tx, ty, tz, 1
	];

}

// ---- nearest-vertex grid ----------------------------------------------------------------

/** Uniform hash grid over a point set for nearest-neighbour queries. */
export class PointGrid {

	constructor( points, cell ) {

		this.p = points;
		this.cell = cell;
		this.map = new Map();
		for ( let i = 0; i < points.length / 3; i ++ ) {

			const k = this.key( points[ i * 3 ], points[ i * 3 + 1 ], points[ i * 3 + 2 ] );
			let list = this.map.get( k );
			if ( ! list ) this.map.set( k, list = [] );
			list.push( i );

		}

	}

	key( x, y, z ) {

		const c = this.cell;
		return `${Math.floor( x / c )},${Math.floor( y / c )},${Math.floor( z / c )}`;

	}

	/** Index of the nearest point (searches outward ring by ring), or -1. */
	nearest( x, y, z, maxRings = 6 ) {

		const c = this.cell;
		const cx = Math.floor( x / c ), cy = Math.floor( y / c ), cz = Math.floor( z / c );
		let best = - 1, bestD = Infinity;
		for ( let r = 0; r <= maxRings; r ++ ) {

			for ( let i = - r; i <= r; i ++ ) for ( let j = - r; j <= r; j ++ ) for ( let k = - r; k <= r; k ++ ) {

				if ( Math.max( Math.abs( i ), Math.abs( j ), Math.abs( k ) ) !== r ) continue;
				const list = this.map.get( `${cx + i},${cy + j},${cz + k}` );
				if ( ! list ) continue;
				for ( const pi of list ) {

					const p = this.p;
					const d = ( p[ pi * 3 ] - x ) ** 2 + ( p[ pi * 3 + 1 ] - y ) ** 2 + ( p[ pi * 3 + 2 ] - z ) ** 2;
					if ( d < bestD ) {

						bestD = d;
						best = pi;

					}

				}

			}

			// anything in a further ring is at least r*c away
			if ( best >= 0 && Math.sqrt( bestD ) <= r * c ) break;

		}

		return best;

	}

}
