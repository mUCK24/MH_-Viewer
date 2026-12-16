#!/usr/bin/env node
/**
 * What an Unreal groom binding with a Source Skeletal Mesh does: the groom was made on another head
 * (the source), and the binding warps it onto the character's own face mesh (the target).
 *
 *   node scripts/bind-groom.mjs <groom.ucurves> <source.tri> <target.tri> -o <bound.ucurves> [--global [--points 100]]
 *
 * The .tri files are the two meshes from scripts/ue_dump_mesh.py; the .ucurves from ue_dump_groom.py,
 * all in Unreal component space (cm, Z up). As Unreal does it (GroomBindingBuilder.cpp, HairStrandsInterpolation.usf):
 * each target vertex is found on the source by UV, which gives the target's triangles in the source head's
 * shape; a strand's root goes to the nearest of them, and the whole strand is carried rigidly from that
 * triangle's frame to the same triangle's frame on the character's head. It keeps its length and shape.
 *
 * --global: for a GroomAsset with Enable Global Interpolation on (off in every bound groom so far). Unreal then
 * warps the groom: a radial basis function through --points of the pairs (the binding's Num Interpolation
 * Points; kernel sqrt( d² + 1 ), plus an affine part) moves every strand point.
 *
 * The result is a groom made for the character's own head: convert it with groom2hair.mjs --align-only
 * (prepare-grooms.mjs does, when <C>__<groom>.bound.ucurves exists).
 */
import fs from 'node:fs';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const OUT = opt( '-o', null );
const GLOBAL = args.includes( '--global' );
if ( GLOBAL ) args.splice( args.indexOf( '--global' ), 1 );
const POINTS = parseInt( opt( '--points', '100' ) );
const [ curvesFile, sourceFile, targetFile ] = args;
if ( ! curvesFile || ! sourceFile || ! targetFile || ! OUT ) {

	console.error( 'usage: node scripts/bind-groom.mjs <groom.ucurves> <source.tri> <target.tri> -o <bound.ucurves> [--global [--points 100]]' );
	process.exit( 1 );

}

/** The triangles of the mesh's first material, the head (the binding's Matching Section 0): { p: 9 floats, uv: 6 floats } each. */
function readTri( file ) {

	const b = fs.readFileSync( file ), out = [];
	for ( let o = 0; o < b.length; o += 64 ) {

		if ( b.readInt32LE( o ) !== 0 ) continue;
		out.push( { p: Array.from( { length: 9 }, ( _, i ) => b.readFloatLE( o + 4 + i * 4 ) ), uv: Array.from( { length: 6 }, ( _, i ) => b.readFloatLE( o + 40 + i * 4 ) ) } );

	}

	return out;

}

const source = readTri( sourceFile ), target = readTri( targetFile );

// ---- the source triangle at a UV
const CELLS = 256, grid = new Map();
for ( const t of source ) {

	const c = ( f, k ) => Math.floor( f( t.uv[ k ], t.uv[ k + 2 ], t.uv[ k + 4 ] ) * CELLS );
	for ( let i = c( Math.min, 0 ); i <= c( Math.max, 0 ); i ++ ) for ( let j = c( Math.min, 1 ); j <= c( Math.max, 1 ); j ++ ) {

		const k = i * 4096 + j;
		if ( ! grid.has( k ) ) grid.set( k, [] );
		grid.get( k ).push( t );

	}

}

function sourceAt( u, v ) {

	for ( const t of grid.get( Math.floor( u * CELLS ) * 4096 + Math.floor( v * CELLS ) ) ?? [] ) {

		const [ ax, ay, bx, by, cx, cy ] = t.uv;
		const d = ( bx - ax ) * ( cy - ay ) - ( cx - ax ) * ( by - ay );
		if ( Math.abs( d ) < 1e-14 ) continue;
		const s = ( ( u - ax ) * ( cy - ay ) - ( cx - ax ) * ( v - ay ) ) / d;
		const q = ( ( bx - ax ) * ( v - ay ) - ( u - ax ) * ( by - ay ) ) / d;
		if ( s < - 1e-3 || q < - 1e-3 || s + q > 1.001 ) continue;
		return [ 0, 1, 2 ].map( ( c ) => t.p[ c ] * ( 1 - s - q ) + t.p[ 3 + c ] * s + t.p[ 6 + c ] * q );

	}

	return null;

}

const pairs = new Map();
let missed = 0;
for ( const t of target ) for ( let k = 0; k < 3; k ++ ) {

	const p = t.p.slice( k * 3, k * 3 + 3 ), id = p.map( ( v ) => v.toFixed( 3 ) ).join();
	if ( pairs.has( id ) ) continue;
	const s = sourceAt( t.uv[ k * 2 ], t.uv[ k * 2 + 1 ] );
	if ( s ) pairs.set( id, { s, t: p } );
	else missed ++;

}

const all = [ ...pairs.values() ];
if ( all.length < 2000 ) throw new Error( `only ${all.length} points in common: not the same UV layout` );
const dist = ( a, b ) => Math.hypot( a[ 0 ] - b[ 0 ], a[ 1 ] - b[ 1 ], a[ 2 ] - b[ 2 ] );
const median = ( l ) => l.slice().sort( ( a, b ) => a - b )[ l.length >> 1 ];
const p90 = ( l ) => l.slice().sort( ( a, b ) => a - b )[ Math.floor( l.length * 0.9 ) ];

// ---- evenly spread samples (farthest point first), then the RBF
const samples = [ all.reduce( ( m, q ) => q.t[ 2 ] > m.t[ 2 ] ? q : m ) ];
const near = all.map( ( q ) => dist( q.s, samples[ 0 ].s ) );
while ( samples.length < POINTS ) {

	let best = 0;
	for ( let i = 1; i < all.length; i ++ ) if ( near[ i ] > near[ best ] ) best = i;
	samples.push( all[ best ] );
	for ( let i = 0; i < all.length; i ++ ) near[ i ] = Math.min( near[ i ], dist( all[ i ].s, all[ best ].s ) );

}

const kernel = ( a, b ) => Math.sqrt( ( a[ 0 ] - b[ 0 ] ) ** 2 + ( a[ 1 ] - b[ 1 ] ) ** 2 + ( a[ 2 ] - b[ 2 ] ) ** 2 + 1 );
const N = samples.length + 4;
const M = Array.from( { length: N }, () => new Float64Array( N + 3 ) );
samples.forEach( ( a, i ) => {

	samples.forEach( ( b, j ) => {

		M[ i ][ j ] = kernel( a.s, b.s );

	} );
	[ 1, ...a.s ].forEach( ( v, c ) => {

		M[ i ][ N - 4 + c ] = M[ N - 4 + c ][ i ] = v;

	} );
	for ( let c = 0; c < 3; c ++ ) M[ i ][ N + c ] = a.t[ c ] - a.s[ c ];

} );
for ( let i = 0; i < N; i ++ ) {

	let p = i;
	for ( let r = i + 1; r < N; r ++ ) if ( Math.abs( M[ r ][ i ] ) > Math.abs( M[ p ][ i ] ) ) p = r;
	[ M[ i ], M[ p ] ] = [ M[ p ], M[ i ] ];
	for ( let r = 0; r < N; r ++ ) {

		if ( r === i ) continue;
		const f = M[ r ][ i ] / M[ i ][ i ];
		if ( f !== 0 ) for ( let c = i; c < N + 3; c ++ ) M[ r ][ c ] -= f * M[ i ][ c ];

	}

}

const W = M.map( ( r, i ) => [ 0, 1, 2 ].map( ( c ) => r[ N + c ] / r[ i ] ) );
function bound( p ) {

	const o = [ 0, 1, 2 ].map( ( c ) => p[ c ] + W[ N - 4 ][ c ] + W[ N - 3 ][ c ] * p[ 0 ] + W[ N - 2 ][ c ] * p[ 1 ] + W[ N - 1 ][ c ] * p[ 2 ] );
	for ( let i = 0; i < samples.length; i ++ ) {

		const k = kernel( p, samples[ i ].s );
		for ( let c = 0; c < 3; c ++ ) o[ c ] += W[ i ][ c ] * k;

	}

	return o;

}

// ---- rigid: the strand's root triangle, in the source head's shape (rest) and on this head
const sub = ( a, c ) => [ a[ 0 ] - c[ 0 ], a[ 1 ] - c[ 1 ], a[ 2 ] - c[ 2 ] ];
const dot = ( a, c ) => a[ 0 ] * c[ 0 ] + a[ 1 ] * c[ 1 ] + a[ 2 ] * c[ 2 ];
const cross = ( a, c ) => [ a[ 1 ] * c[ 2 ] - a[ 2 ] * c[ 1 ], a[ 2 ] * c[ 0 ] - a[ 0 ] * c[ 2 ], a[ 0 ] * c[ 1 ] - a[ 1 ] * c[ 0 ] ];
const unit = ( a ) => {

	const l = Math.hypot( ...a ) || 1;
	return a.map( ( v ) => v / l );

};

const key = ( p ) => p.map( ( v ) => v.toFixed( 3 ) ).join();
const mix = ( t, w ) => [ 0, 1, 2 ].map( ( c ) => t[ 0 ][ c ] * w[ 0 ] + t[ 1 ][ c ] * w[ 1 ] + t[ 2 ][ c ] * w[ 2 ] );
const normals = new Map();
for ( const t of target ) {

	t.v = [ 0, 3, 6 ].map( ( o ) => t.p.slice( o, o + 3 ) );
	const n = cross( sub( t.v[ 2 ], t.v[ 0 ] ), sub( t.v[ 1 ], t.v[ 0 ] ) );
	for ( const v of t.v ) normals.set( key( v ), ( normals.get( key( v ) ) ?? [ 0, 0, 0 ] ).map( ( x, c ) => x + n[ c ] ) );

}

const CELL = 1, restGrid = new Map();
const cell = ( p ) => p.map( ( v ) => Math.floor( v / CELL ) );
for ( const t of target ) {

	// per corner (a vertex on a UV seam has several UVs), as Unreal's split vertices
	t.rest = t.v.map( ( v, k ) => sourceAt( t.uv[ k * 2 ], t.uv[ k * 2 + 1 ] ) );
	if ( t.rest.some( ( v ) => ! v ) ) continue;
	t.n = t.v.map( ( v ) => unit( normals.get( key( v ) ) ) );
	const lo = cell( [ 0, 1, 2 ].map( ( c ) => Math.min( ...t.rest.map( ( v ) => v[ c ] ) ) ) ), hi = cell( [ 0, 1, 2 ].map( ( c ) => Math.max( ...t.rest.map( ( v ) => v[ c ] ) ) ) );
	if ( hi.some( ( v, c ) => v - lo[ c ] > 6 ) ) continue; // across a UV seam
	for ( let x = lo[ 0 ]; x <= hi[ 0 ]; x ++ ) for ( let y = lo[ 1 ]; y <= hi[ 1 ]; y ++ ) for ( let z = lo[ 2 ]; z <= hi[ 2 ]; z ++ ) {

		const k = [ x, y, z ].join();
		if ( ! restGrid.has( k ) ) restGrid.set( k, [] );
		restGrid.get( k ).push( t );

	}

}

/** Barycentrics of the point of triangle [ a, b, c ] closest to p (Ericson). */
function closest( [ a, b, c ], p ) {

	const ab = sub( b, a ), ac = sub( c, a ), ap = sub( p, a ), d1 = dot( ab, ap ), d2 = dot( ac, ap );
	if ( d1 <= 0 && d2 <= 0 ) return [ 1, 0, 0 ];
	const bp = sub( p, b ), d3 = dot( ab, bp ), d4 = dot( ac, bp );
	if ( d3 >= 0 && d4 <= d3 ) return [ 0, 1, 0 ];
	const vc = d1 * d4 - d3 * d2;
	if ( vc <= 0 && d1 >= 0 && d3 <= 0 ) return [ 1 - d1 / ( d1 - d3 ), d1 / ( d1 - d3 ), 0 ];
	const cp = sub( p, c ), d5 = dot( ab, cp ), d6 = dot( ac, cp );
	if ( d6 >= 0 && d5 <= d6 ) return [ 0, 0, 1 ];
	const vb = d5 * d2 - d1 * d6;
	if ( vb <= 0 && d2 >= 0 && d6 <= 0 ) return [ 1 - d2 / ( d2 - d6 ), 0, d2 / ( d2 - d6 ) ];
	const va = d3 * d6 - d5 * d4;
	if ( va <= 0 && d4 >= d3 && d5 >= d6 ) {

		const w = ( d4 - d3 ) / ( d4 - d3 + d5 - d6 );
		return [ 0, 1 - w, w ];

	}

	const s = va + vb + vc;
	return s > 1e-12 ? [ va / s, vb / s, vc / s ] : [ 1, 0, 0 ];

}

function rootTriangle( p ) {

	const c = cell( p );
	let best = null;
	for ( let r = 0; r < 40; r ++ ) {

		for ( let x = - r; x <= r; x ++ ) for ( let y = - r; y <= r; y ++ ) for ( let z = - r; z <= r; z ++ ) {

			if ( Math.max( Math.abs( x ), Math.abs( y ), Math.abs( z ) ) !== r ) continue;
			for ( const t of restGrid.get( [ c[ 0 ] + x, c[ 1 ] + y, c[ 2 ] + z ].join() ) ?? [] ) {

				const w = closest( t.rest, p ), d = dist( mix( t.rest, w ), p );
				if ( ! best || d < best.d ) best = { t, w, d };

			}

		}

		if ( best && best.d <= r * CELL ) break;

	}

	if ( ! best ) throw new Error( `a root at ${p} is not near the source head` );
	return best;

}

/** GetHairMeshBasis(): the target's vertex normals in both shapes, as the binding stores them. */
function basis( v, n, w ) {

	const N = unit( mix( n, w ) ), T = unit( cross( N, sub( v[ 2 ], v[ 0 ] ) ) );
	return { o: mix( v, w ), axes: [ T, unit( cross( T, N ) ), N ] };

}

function carrier( root ) {

	const { t, w } = rootTriangle( root ), A = basis( t.rest, t.n, w ), B = basis( t.v, t.n, w );
	return ( p ) => {

		const l = A.axes.map( ( x ) => dot( sub( p, A.o ), x ) );
		return [ 0, 1, 2 ].map( ( c ) => B.o[ c ] + l[ 0 ] * B.axes[ 0 ][ c ] + l[ 1 ] * B.axes[ 1 ][ c ] + l[ 2 ] * B.axes[ 2 ][ c ] );

	};

}

// ---- strands
const b = Buffer.from( fs.readFileSync( curvesFile ) );
if ( b.toString( 'latin1', 0, 8 ) !== 'UCURVES1' ) throw new Error( `${curvesFile}: not a .ucurves` );
const strands = b.readUInt32LE( 8 ), points = b.readUInt32LE( 12 );
const read = ( o ) => [ b.readFloatLE( o ), b.readFloatLE( o + 4 ), b.readFloatLE( o + 8 ) ];
const roots = [], moved = [];
let move = bound;
for ( let i = 0; i < strands * points; i ++ ) {

	const o = 20 + i * 12, p = read( o );
	if ( ! GLOBAL && i % points === 0 ) move = carrier( p );
	const q = move( p );
	if ( i % ( points * 20 ) === 0 ) {

		roots.push( [ p, q ] );
		moved.push( dist( p, q ) );

	}

	q.forEach( ( v, c ) => b.writeFloatLE( v, o + c * 4 ) );

}

fs.writeFileSync( OUT, b );

// ---- report: how far the roots sit from each head, before and after
const toHead = ( tris, p ) => {

	let best = Infinity;
	for ( const t of tris ) {

		const c = [ 0, 1, 2 ].map( ( k ) => ( t.p[ k ] + t.p[ 3 + k ] + t.p[ 6 + k ] ) / 3 );
		best = Math.min( best, dist( p, c ), dist( p, t.p ) );

	}

	return best;

};

const some = roots.filter( ( _, i ) => i % Math.ceil( roots.length / 300 ) === 0 );
const mm = ( l ) => `${( median( l ) * 10 ).toFixed( 1 )} / ${( p90( l ) * 10 ).toFixed( 1 )}`;
console.log( `${all.length} points in common (${missed} without), heads ${mm( all.map( ( q ) => dist( q.s, q.t ) ) )} mm apart, the warp misses by ${mm( all.map( ( q ) => dist( bound( q.s ), q.t ) ) )} mm (median / 90 %)` );
console.log( `${strands} strands x ${points}, ${GLOBAL ? 'warped' : 'rigid'}: roots moved ${mm( moved )} mm; to the nearest skin vertex: source head ${mm( some.map( ( r ) => toHead( source, r[ 0 ] ) ) )}, this head unbound ${mm( some.map( ( r ) => toHead( target, r[ 0 ] ) ) )}, bound ${mm( some.map( ( r ) => toHead( target, r[ 1 ] ) ) )} mm` );
