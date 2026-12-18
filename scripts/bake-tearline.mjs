#!/usr/bin/env node
/**
 * Binds Unreal's tear line mesh (eyeEdge: the wet strip along both lid margins and over the inner corner)
 * to the MetaHuman head of the character files, which don't have it: src/viewer/eyes/tearline.json,
 * rebuilt on every character by src/viewer/eyes/TearLine.js.
 *
 *   node scripts/bake-tearline.mjs [Y:/MH_Build/heads/CineFemale01_dst.tri] [<library>/CineFemale01_Groom/CineFemale01_Groom.glb]
 *
 * The .tri is ue_dump_mesh.py's dump of the face mesh of the same character as the GLB (64 bytes a triangle:
 * int32 material, 3 × float32[3] position in cm with Z up, 3 × float32[2] uv; material 7 is eyeEdge).
 *
 * All heads of that layout (12227 vertices, one vertex order) share the binding: every strip vertex is a
 * point of a head triangle plus an offset in that triangle's frame, in units of the triangle's size.
 *
 * Output, per vertex: tri (3 head vertices), bary (2: weights of the 2nd and 3rd), offset (3), across
 * (0 = on the lid's margin … 1 = on the eyeball). lids: for each eye the margin's vertices from the inner
 * to the outer corner, along the upper and along the lower lid. head: count + a few uvs, to recognise the layout.
 */
import fs from 'fs';

const [ triFile = 'Y:/MH_Build/heads/CineFemale01_dst.tri', glbFile = 'O:/Projects/MH2Web/viewer/public/CineFemale01_Groom/CineFemale01_Groom.glb' ] = process.argv.slice( 2 );
const EYE_EDGE = 7;

const sub = ( a, b ) => [ a[ 0 ] - b[ 0 ], a[ 1 ] - b[ 1 ], a[ 2 ] - b[ 2 ] ];
const add = ( a, b, s = 1 ) => [ a[ 0 ] + b[ 0 ] * s, a[ 1 ] + b[ 1 ] * s, a[ 2 ] + b[ 2 ] * s ];
const dot = ( a, b ) => a[ 0 ] * b[ 0 ] + a[ 1 ] * b[ 1 ] + a[ 2 ] * b[ 2 ];
const cross = ( a, b ) => [ a[ 1 ] * b[ 2 ] - a[ 2 ] * b[ 1 ], a[ 2 ] * b[ 0 ] - a[ 0 ] * b[ 2 ], a[ 0 ] * b[ 1 ] - a[ 1 ] * b[ 0 ] ];
const len = ( a ) => Math.hypot( ...a );
const unit = ( a ) => a.map( ( x ) => x / len( a ) );
const round = ( x, d = 5 ) => + x.toFixed( d );

// ---- the strip, welded by position
const raw = fs.readFileSync( triFile );
const verts = [], ids = new Map(), index = [];
for ( let o = 0; o < raw.length; o += 64 ) {

	if ( raw.readInt32LE( o ) !== EYE_EDGE ) continue;
	for ( let k = 0; k < 3; k ++ ) {

		const f = ( i ) => raw.readFloatLE( o + 4 + ( k * 3 + i ) * 4 );
		const p = [ f( 0 ), f( 2 ), f( 1 ) ]; // Unreal's Z up -> the GLB's Y up
		const key = p.map( ( x ) => x.toFixed( 3 ) ).join();
		if ( ! ids.has( key ) ) ids.set( key, verts.push( p ) - 1 );
		index.push( ids.get( key ) );

	}

}

// ---- the head
const head = readHead( glbFile );
const H = ( i ) => head.position.slice( i * 3, i * 3 + 3 );

// ---- boundary loops: per eye the margin (outer) and the eyeball's side (inner)
const edges = new Map();
for ( let t = 0; t < index.length; t += 3 ) for ( let k = 0; k < 3; k ++ ) {

	const a = index[ t + k ], b = index[ t + ( k + 1 ) % 3 ], key = a < b ? `${a},${b}` : `${b},${a}`;
	edges.set( key, ( edges.get( key ) ?? 0 ) + 1 );

}

const next = new Map();
for ( const [ key, n ] of edges ) if ( n === 1 ) {

	const [ a, b ] = key.split( ',' ).map( Number );
	next.set( a, [ ...( next.get( a ) ?? [] ), b ] );
	next.set( b, [ ...( next.get( b ) ?? [] ), a ] );

}

const loops = [], done = new Set();
for ( const start of next.keys() ) {

	if ( done.has( start ) ) continue;
	const loop = [];
	for ( let c = start; c !== undefined; c = next.get( c ).find( ( x ) => ! done.has( x ) ) ) {

		done.add( c );
		loop.push( c );

	}

	const xs = loop.map( ( i ) => verts[ i ][ 0 ] );
	loops.push( { loop, side: Math.sign( xs[ 0 ] ), width: Math.max( ...xs ) - Math.min( ...xs ) } );

}

if ( loops.length !== 4 ) throw new Error( `expected 4 boundary loops, found ${loops.length}` );
const across = new Array( verts.length ), lids = [];
for ( const side of [ - 1, 1 ] ) {

	const [ outer, inner ] = loops.filter( ( l ) => l.side === side ).sort( ( a, b ) => b.width - a.width ).map( ( l ) => l.loop );
	const near = ( p, loop ) => loop.reduce( ( m, i, k ) => Math.min( m, toSegment( p, verts[ i ], verts[ loop[ ( k + 1 ) % loop.length ] ] ) ), Infinity );
	verts.forEach( ( p, i ) => {

		if ( Math.sign( p[ 0 ] ) !== side ) return;
		const a = near( p, outer ), b = near( p, inner );
		across[ i ] = outer.includes( i ) ? 0 : inner.includes( i ) ? 1 : a / ( a + b );

	} );

	// the margin, cut at its two corners
	const x = ( i ) => verts[ i ][ 0 ] * side;
	const from = outer.reduce( ( a, i ) => x( i ) < x( a ) ? i : a ), to = outer.reduce( ( a, i ) => x( i ) > x( a ) ? i : a );
	const turned = [ ...outer.slice( outer.indexOf( from ) ), ...outer.slice( 0, outer.indexOf( from ) ) ];
	const one = turned.slice( 0, turned.indexOf( to ) + 1 ), other = [ from, ...turned.slice( turned.indexOf( to ) ).reverse() ];
	const mean = ( l ) => l.reduce( ( s, i ) => s + verts[ i ][ 1 ], 0 ) / l.length;
	lids.push( mean( one ) > mean( other ) ? { upper: one, lower: other } : { upper: other, lower: one } );

}

// ---- the binding
const tri = [], bary = [], offset = [];
let worst = 0;
for ( const p of verts ) {

	let best = null;
	for ( let t = 0; t < head.index.length; t += 3 ) {

		const ids = [ head.index[ t ], head.index[ t + 1 ], head.index[ t + 2 ] ];
		const [ a, b, c ] = ids.map( H );
		if ( Math.abs( a[ 0 ] - p[ 0 ] ) > 1 || Math.abs( a[ 1 ] - p[ 1 ] ) > 1 ) continue;
		const [ u, v ] = closest( p, a, b, c );
		const q = add( add( a, sub( b, a ), u ), sub( c, a ), v );
		const d = len( sub( p, q ) );
		if ( ! best || d < best.d ) best = { d, ids, a, b, c, u, v, q };

	}

	worst = Math.max( worst, best.d );
	const t = unit( sub( best.b, best.a ) ), face = cross( sub( best.b, best.a ), sub( best.c, best.a ) );
	const n = unit( face ), size = Math.sqrt( len( face ) ), d = sub( p, best.q );
	tri.push( ...best.ids );
	bary.push( round( best.u ), round( best.v ) );
	offset.push( ...[ t, cross( n, t ), n ].map( ( e ) => round( dot( d, e ) / size, 4 ) ) );

}

const samples = [ 0, 1777, 4021, 6533, 9001, 12011 ].map( ( i ) => [ i, round( head.uv[ i * 2 ], 4 ), round( head.uv[ i * 2 + 1 ], 4 ) ] );
const out = { head: { count: head.position.length / 3, uv: samples }, tri, bary, offset, across: across.map( ( x ) => round( x, 3 ) ), index, lids };
const file = new URL( '../src/viewer/eyes/tearline.json', import.meta.url );
fs.writeFileSync( file, JSON.stringify( out ) );
console.log( `${verts.length} vertices, ${index.length / 3} triangles, at most ${( worst * 10 ).toFixed( 2 )} mm from the head; ${( fs.statSync( file ).size / 1024 ).toFixed( 1 )} kB` );

function toSegment( p, a, b ) {

	const ab = sub( b, a ), t = Math.min( 1, Math.max( 0, dot( sub( p, a ), ab ) / Math.max( dot( ab, ab ), 1e-12 ) ) );
	return len( sub( p, add( a, ab, t ) ) );

}

/** Barycentric weights (of b and c) of the point of triangle abc closest to p. */
function closest( p, a, b, c ) {

	const ab = sub( b, a ), ac = sub( c, a ), ap = sub( p, a );
	const d00 = dot( ab, ab ), d01 = dot( ab, ac ), d11 = dot( ac, ac ), d20 = dot( ap, ab ), d21 = dot( ap, ac );
	const den = d00 * d11 - d01 * d01;
	if ( den > 1e-12 ) {

		const u = ( d11 * d20 - d01 * d21 ) / den, v = ( d00 * d21 - d01 * d20 ) / den;
		if ( u >= 0 && v >= 0 && u + v <= 1 ) return [ u, v ];

	}

	const on = ( o, e ) => Math.min( 1, Math.max( 0, dot( sub( p, o ), e ) / Math.max( dot( e, e ), 1e-12 ) ) );
	const s = on( a, ab ), t = on( a, ac ), w = on( b, sub( c, b ) );
	return [ [ s, 0 ], [ 0, t ], [ 1 - w, w ] ].map( ( [ u, v ] ) => ( { u, v, d: len( sub( p, add( add( a, ab, u ), ac, v ) ) ) } ) ).sort( ( x, y ) => x.d - y.d ).map( ( { u, v } ) => [ u, v ] )[ 0 ];

}

function readHead( file ) {

	const b = fs.readFileSync( file ), jsonLength = b.readUInt32LE( 12 );
	const json = JSON.parse( b.subarray( 20, 20 + jsonLength ) ), bin = b.subarray( 28 + jsonLength );
	const prim = json.meshes.flatMap( ( m ) => m.primitives ).find( ( p ) => /^head/i.test( json.materials[ p.material ]?.name ?? '' ) );
	const read = ( id ) => {

		const a = json.accessors[ id ], view = json.bufferViews[ a.bufferView ], n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[ a.type ];
		const [ size, get ] = { 5126: [ 4, 'readFloatLE' ], 5125: [ 4, 'readUInt32LE' ], 5123: [ 2, 'readUInt16LE' ] }[ a.componentType ];
		const start = ( view.byteOffset ?? 0 ) + ( a.byteOffset ?? 0 ), stride = view.byteStride ?? n * size;
		return Array.from( { length: a.count * n }, ( _, k ) => bin[ get ]( start + Math.floor( k / n ) * stride + ( k % n ) * size ) );

	};

	return { position: read( prim.attributes.POSITION ), uv: read( prim.attributes.TEXCOORD_0 ), index: read( prim.indices ) };

}
