#!/usr/bin/env node
/**
 * Moves a groom from one MetaHuman head to another, for a character whose hairstyle is known (its hair
 * cards are another character's) but whose BP has no groom.
 *
 *   node scripts/transfer-groom.mjs <donor.hair> <donor.glb> <target.glb> -o <out.hair> [--head-material <re>] [--compare <real.hair>]
 *
 * Unreal shapes every character's copy of a groom to its own head, so a donor's file doesn't fit as it
 * is. MetaHuman heads share one mesh layout (same UVs), which gives the same point on both: the strands
 * follow the difference between the two heads, interpolated from the scalp points around them (inverse
 * distance, softer the further a point is from the skin, so a ponytail moves as one piece).
 * --compare prints the distance to the target's real groom, where there is one (a check of the method).
 */
import path from 'node:path';
import { readHair, writeHair, readHeadMesh, modelHeight, unitScaleFromHeight, PointGrid } from './lib/hairfile.mjs';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const OUT = opt( '-o', null );
const COMPARE = opt( '--compare', null );
const headRe = opt( '--head-material', null );
const [ hairFile, donorGlb, targetGlb ] = args;
if ( ! hairFile || ! donorGlb || ! targetGlb || ! OUT ) {

	console.error( 'usage: node scripts/transfer-groom.mjs <donor.hair> <donor.glb> <target.glb> -o <out.hair> [--head-material <re>] [--compare <real.hair>]' );
	process.exit( 1 );

}

const head = ( glb ) => {

	const h = readHeadMesh( glb, headRe ? new RegExp( headRe, 'i' ) : undefined );
	const mpu = unitScaleFromHeight( modelHeight( glb ) );
	return { ...h, position: Float32Array.from( h.position, ( v ) => v * mpu ) };

};

const donor = head( donorGlb ), target = head( targetGlb );

// ---- the same point on both heads, by UV (a UV shared by two points, a mirrored or overlapping one, is skipped)
const byUV = ( h ) => {

	const map = new Map();
	for ( let i = 0; i < h.uv.length / 2; i ++ ) {

		const k = `${Math.round( h.uv[ i * 2 ] * 8192 )},${Math.round( h.uv[ i * 2 + 1 ] * 8192 )}`;
		const at = [ 0, 1, 2 ].map( ( c ) => h.position[ i * 3 + c ] );
		const o = map.get( k );
		if ( o === undefined ) map.set( k, at );
		else if ( o && Math.hypot( ...at.map( ( v, c ) => v - o[ c ] ) ) > 1e-4 ) map.set( k, null );

	}

	return map;

};

const a = byUV( donor ), b = byUV( target );
const from = [], delta = [];
const top = donor.position.reduce( ( m, v, i ) => i % 3 === 1 ? Math.max( m, v ) : m, - Infinity );
for ( const [ k, p ] of a ) {

	const q = b.get( k );
	if ( ! p || ! q || p[ 1 ] < top - 0.22 ) continue; // the head and the upper neck
	from.push( ...p );
	delta.push( q[ 0 ] - p[ 0 ], q[ 1 ] - p[ 1 ], q[ 2 ] - p[ 2 ] );

}

const n = from.length / 3;
if ( n < 2000 ) throw new Error( `only ${n} head points in common: not the same mesh layout` );

// ---- the heads' difference at any point near them
const F = Float64Array.from( from ), D = Float64Array.from( delta );
const move = ( x, y, z ) => {

	let near = Infinity;
	for ( let i = 0; i < n * 3; i += 3 ) {

		const ex = F[ i ] - x, ey = F[ i + 1 ] - y, ez = F[ i + 2 ] - z, d = ex * ex + ey * ey + ez * ez;
		if ( d < near ) near = d;

	}

	const soft = near + 1e-6; // 1 mm on the skin, the distance to it further out
	let w = 0, dx = 0, dy = 0, dz = 0;
	for ( let i = 0; i < n * 3; i += 3 ) {

		const ex = F[ i ] - x, ey = F[ i + 1 ] - y, ez = F[ i + 2 ] - z, d = ex * ex + ey * ey + ez * ez + soft;
		const k = 1 / ( d * d );
		w += k;
		dx += k * D[ i ];
		dy += k * D[ i + 1 ];
		dz += k * D[ i + 2 ];

	}

	return [ dx / w, dy / w, dz / w ];

};

// smooth, so sampled on a 5 mm grid around the groom (a node only when a strand needs it) and interpolated
const hair = readHair( hairFile );
const CELL = 0.005, lo = [ Infinity, Infinity, Infinity ], hi = [ - Infinity, - Infinity, - Infinity ];
for ( const s of hair.strands ) for ( let i = 0; i < s.length; i ++ ) {

	const g = Math.floor( s[ i ] / CELL ), c = i % 3;
	if ( g < lo[ c ] ) lo[ c ] = g;
	if ( g + 1 > hi[ c ] ) hi[ c ] = g + 1;

}

const [ nx, ny, nz ] = lo.map( ( v, c ) => hi[ c ] - v + 1 );
const field = new Float64Array( nx * ny * nz * 3 ).fill( NaN );
const node = ( i, j, k ) => {

	const o = ( ( ( k - lo[ 2 ] ) * ny + j - lo[ 1 ] ) * nx + i - lo[ 0 ] ) * 3;
	if ( Number.isNaN( field[ o ] ) ) field.set( move( i * CELL, j * CELL, k * CELL ), o );
	return o;

};

const moved = ( x, y, z ) => {

	const gx = x / CELL, gy = y / CELL, gz = z / CELL;
	const i = Math.floor( gx ), j = Math.floor( gy ), k = Math.floor( gz );
	const u = gx - i, v = gy - j, w = gz - k;
	const o = [ x, y, z ];
	for ( let c = 0; c < 8; c ++ ) {

		const d = node( i + ( c & 1 ), j + ( c >> 1 & 1 ), k + ( c >> 2 ) );
		const f = ( c & 1 ? u : 1 - u ) * ( c & 2 ? v : 1 - v ) * ( c & 4 ? w : 1 - w );
		for ( let q = 0; q < 3; q ++ ) o[ q ] += field[ d + q ] * f;

	}

	return o;

};

const skin = new PointGrid( target.position, 0.01 );
let shift = 0;
const toSkin = [];
for ( const s of hair.strands ) {

	const r = [ s[ 0 ], s[ 1 ], s[ 2 ] ];
	for ( let i = 0; i < s.length; i += 3 ) s.set( moved( s[ i ], s[ i + 1 ], s[ i + 2 ] ), i );
	shift += Math.hypot( s[ 0 ] - r[ 0 ], s[ 1 ] - r[ 1 ], s[ 2 ] - r[ 2 ] ) / hair.strands.length;

}

for ( let i = 0; i < hair.strands.length; i += 20 ) {

	const s = hair.strands[ i ], v = skin.nearest( s[ 0 ], s[ 1 ], s[ 2 ] );
	// along the normal of the nearest vertex: the vertices are ~5 mm apart
	const p = target.position, q = target.normal;
	toSkin.push( Math.abs( [ 0, 1, 2 ].reduce( ( m, c ) => m + ( s[ c ] - p[ v * 3 + c ] ) * q[ v * 3 + c ], 0 ) ) );

}

toSkin.sort( ( x, y ) => x - y );
const mm = ( v ) => ( v * 1000 ).toFixed( 1 );
const written = writeHair( OUT, { ...hair, target: path.basename( targetGlb, '.glb' ) } );
console.log( `${path.basename( OUT )}: ${written.count} strands x ${written.points}, ${n} head points in common, roots moved ${mm( shift )} mm, off the skin median ${mm( toSkin[ toSkin.length >> 1 ] )} mm, 90 % within ${mm( toSkin[ Math.floor( toSkin.length * 0.9 ) ] )} mm, ${( written.bytes / 1048576 ).toFixed( 1 )} MB` );

if ( COMPARE ) {

	// the same asset, so strand i is strand i in both files (OUT itself is shuffled once more)
	const real = readHair( COMPARE ), mine = hair, donorHair = readHair( hairFile );
	for ( const [ name, h ] of [ [ 'transferred', mine ], [ 'donor as it is', donorHair ] ] ) {

		const at = [ 0, 0.5, 1 ].map( ( f ) => {

			const i = Math.round( f * ( real.points - 1 ) ) * 3;
			const d = [];
			for ( let s = 0; s < real.strands.length; s += 10 ) d.push( Math.hypot( ...[ 0, 1, 2 ].map( ( c ) => h.strands[ s ][ i + c ] - real.strands[ s ][ i + c ] ) ) );
			d.sort( ( x, y ) => x - y );
			return `${mm( d[ d.length >> 1 ] )} / ${mm( d[ Math.floor( d.length * 0.9 ) ] )}`;

		} );
		console.log( `  ${name.padEnd( 15 )} to the real groom, median / 90 % in mm: root ${at[ 0 ]}, middle ${at[ 1 ]}, tip ${at[ 2 ]}` );

	}

}
