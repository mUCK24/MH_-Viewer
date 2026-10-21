#!/usr/bin/env node
/**
 * Procedural test groom: grows a short combed-back haircut on the scalp of a character's head
 * mesh (the upper vertices of the primitive using the "Head" material) and writes a .hair file,
 * so the strand renderer can be verified without an Alembic groom.
 *
 *   node scripts/procedural-groom.mjs [Models/Firefighter_M.glb] [-o Hair/Firefighter_M_Procedural.hair]
 *        [--strands 40000] [--points 16] [--length 0.055] [--width 0.00007]
 */

import path from 'node:path';
import { writeHair, readHeadMesh, modelHeight, unitScaleFromHeight, PointGrid, rng } from './lib/hairfile.mjs';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	return i >= 0 ? args[ i + 1 ] : def;

};

const model = args.find( ( a, i ) => ! a.startsWith( '-' ) && ! ( i > 0 && args[ i - 1 ].startsWith( '-' ) ) ) ?? 'Models/Firefighter_M.glb';
const target = path.basename( model ).replace( /\.(glb|gltf)$/i, '' );
const out = opt( '-o', `Hair/${target}_Procedural.hair` );
const STRANDS = parseInt( opt( '--strands', '40000' ) );
const P = parseInt( opt( '--points', '16' ) );
const LENGTH = parseFloat( opt( '--length', '0.055' ) );
const WIDTH = parseFloat( opt( '--width', '0.00007' ) );

const head = readHeadMesh( model );
const mpu = unitScaleFromHeight( modelHeight( model ) );
const pos = Float32Array.from( head.position, ( v ) => v * mpu );
const nrm = head.normal;
const uv = head.uv;
const vcount = pos.length / 3;

// ---- head frame: skull centre from the top of the head
let top = - Infinity;
for ( let i = 0; i < vcount; i ++ ) top = Math.max( top, pos[ i * 3 + 1 ] );
let zmin = Infinity, zmax = - Infinity, xmax = 0;
for ( let i = 0; i < vcount; i ++ ) {

	if ( pos[ i * 3 + 1 ] < top - 0.06 ) continue;
	zmin = Math.min( zmin, pos[ i * 3 + 2 ] );
	zmax = Math.max( zmax, pos[ i * 3 + 2 ] );
	xmax = Math.max( xmax, Math.abs( pos[ i * 3 ] ) );

}

const centre = [ 0, top - 0.105, ( zmin + zmax ) / 2 ];
console.log( `${head.name}/${head.material}: ${vcount} verts, top ${top.toFixed( 3 )} m, skull centre`, centre.map( ( v ) => v.toFixed( 3 ) ).join( ', ' ) );

// ---- scalp mask: elevation threshold that drops from the forehead (front) to the nape (back)
const DEG = Math.PI / 180;
const rand = rng( 11 );
function scalpWeight( x, y, z ) {

	const dx = x - centre[ 0 ], dy = y - centre[ 1 ], dz = z - centre[ 2 ];
	const r = Math.hypot( dx, dy, dz );
	const elev = Math.asin( dy / r );
	const az = Math.atan2( dx, dz ); // 0 = face (+Z)
	const back = ( 1 - Math.cos( az ) ) / 2; // 0 front .. 1 back
	const side = Math.abs( Math.sin( az ) );
	let thr = ( 32 - 54 * back ) * DEG; // forehead 32°, nape -22°
	thr -= side * side * ( 1 - back ) * 10 * DEG; // temples come down a bit
	// keep the ears clear: a notch at the sides, low on the head
	if ( side > 0.8 && elev < 8 * DEG ) thr = Math.max( thr, 8 * DEG );
	// soft hairline: density ramps up over ~6°
	return Math.min( 1, Math.max( 0, ( elev - thr ) / ( 6 * DEG ) ) );

}

// ---- area-weighted root sampling over masked triangles
const index = head.index ?? Uint32Array.from( { length: vcount }, ( _, i ) => i );
const tris = [];
let totalArea = 0;
for ( let t = 0; t < index.length; t += 3 ) {

	const [ a, b, c ] = [ index[ t ], index[ t + 1 ], index[ t + 2 ] ];
	const w = ( scalpWeight( pos[ a * 3 ], pos[ a * 3 + 1 ], pos[ a * 3 + 2 ] ) + scalpWeight( pos[ b * 3 ], pos[ b * 3 + 1 ], pos[ b * 3 + 2 ] ) + scalpWeight( pos[ c * 3 ], pos[ c * 3 + 1 ], pos[ c * 3 + 2 ] ) ) / 3;
	if ( w <= 0 ) continue;
	const e1 = [ 0, 1, 2 ].map( ( k ) => pos[ b * 3 + k ] - pos[ a * 3 + k ] );
	const e2 = [ 0, 1, 2 ].map( ( k ) => pos[ c * 3 + k ] - pos[ a * 3 + k ] );
	const cr = [ e1[ 1 ] * e2[ 2 ] - e1[ 2 ] * e2[ 1 ], e1[ 2 ] * e2[ 0 ] - e1[ 0 ] * e2[ 2 ], e1[ 0 ] * e2[ 1 ] - e1[ 1 ] * e2[ 0 ] ];
	const area = Math.hypot( ...cr ) / 2 * w;
	totalArea += area;
	tris.push( { a, b, c, cdf: totalArea } );

}

console.log( `scalp: ${tris.length} triangles, ${( totalArea * 1e4 ).toFixed( 0 )} cm²` );

// collision proxy: scalp vertices with their normals
const scalpIdx = [];
for ( let i = 0; i < vcount; i ++ ) if ( pos[ i * 3 + 1 ] > centre[ 1 ] - 0.08 ) scalpIdx.push( i );
const scalpPts = new Float32Array( scalpIdx.length * 3 );
scalpIdx.forEach( ( vi, k ) => scalpPts.set( pos.subarray( vi * 3, vi * 3 + 3 ), k * 3 ) );
const grid = new PointGrid( scalpPts, 0.008 );

const norm = ( v ) => {

	const l = Math.hypot( v[ 0 ], v[ 1 ], v[ 2 ] ) || 1;
	return [ v[ 0 ] / l, v[ 1 ] / l, v[ 2 ] / l ];

};

const strands = [], widths = [], rootUVs = [];
const seg = LENGTH / ( P - 1 );
for ( let s = 0; s < STRANDS; s ++ ) {

	// pick a triangle by area, then a uniform point in it
	const x = rand() * totalArea;
	let lo = 0, hi = tris.length - 1;
	while ( lo < hi ) {

		const mid = ( lo + hi ) >> 1;
		if ( tris[ mid ].cdf < x ) lo = mid + 1;
		else hi = mid;

	}

	const { a, b, c } = tris[ lo ];
	let u = rand(), v = rand();
	if ( u + v > 1 ) {

		u = 1 - u;
		v = 1 - v;

	}

	const w = 1 - u - v;
	const lerp3 = ( arr, k ) => arr[ a * 3 + k ] * w + arr[ b * 3 + k ] * u + arr[ c * 3 + k ] * v;
	let p = [ lerp3( pos, 0 ), lerp3( pos, 1 ), lerp3( pos, 2 ) ];
	const n = norm( [ lerp3( nrm, 0 ), lerp3( nrm, 1 ), lerp3( nrm, 2 ) ] );
	rootUVs.push( [ uv[ a * 2 ] * w + uv[ b * 2 ] * u + uv[ c * 2 ] * v, uv[ a * 2 + 1 ] * w + uv[ b * 2 + 1 ] * u + uv[ c * 2 + 1 ] * v ] );

	// comb direction: backwards over the crown, down-and-back at the sides, tangent to the scalp
	const rel = [ p[ 0 ] - centre[ 0 ], p[ 1 ] - centre[ 1 ], p[ 2 ] - centre[ 2 ] ];
	const comb0 = norm( [ rel[ 0 ] * 0.6, - 0.35, - 1 ] );
	const tangentOf = ( dir, nn ) => {

		const d = dir[ 0 ] * nn[ 0 ] + dir[ 1 ] * nn[ 1 ] + dir[ 2 ] * nn[ 2 ];
		return norm( [ dir[ 0 ] - nn[ 0 ] * d, dir[ 1 ] - nn[ 1 ] * d, dir[ 2 ] - nn[ 2 ] * d ] );

	};

	const len = LENGTH * ( 0.75 + 0.5 * rand() ) * ( 1 - 0.35 * Math.max( 0, rel[ 2 ] / 0.1 ) ); // shorter at the front
	const step = len / ( P - 1 );
	let comb = tangentOf( comb0, n );
	let d = norm( [ n[ 0 ] * 0.7 + comb[ 0 ], n[ 1 ] * 0.7 + comb[ 1 ], n[ 2 ] * 0.7 + comb[ 2 ] ] );
	const jitter = () => ( rand() - 0.5 ) * 0.25;
	const pts = new Float32Array( P * 3 );
	pts.set( p, 0 );
	for ( let i = 1; i < P; i ++ ) {

		const t = i / ( P - 1 );
		const ni = grid.nearest( p[ 0 ], p[ 1 ], p[ 2 ], 8 );
		const vn = ni >= 0 ? norm( [ nrm[ scalpIdx[ ni ] * 3 ], nrm[ scalpIdx[ ni ] * 3 + 1 ], nrm[ scalpIdx[ ni ] * 3 + 2 ] ] ) : n;
		comb = tangentOf( comb0, vn );
		d = norm( [ d[ 0 ] + comb[ 0 ] * 0.35 + jitter(), d[ 1 ] + comb[ 1 ] * 0.35 - 0.08 + jitter(), d[ 2 ] + comb[ 2 ] * 0.35 + jitter() ] );
		p = [ p[ 0 ] + d[ 0 ] * step, p[ 1 ] + d[ 1 ] * step, p[ 2 ] + d[ 2 ] * step ];

		// keep the strand above the scalp, with a little volume that grows along the strand
		if ( ni >= 0 ) {

			const q = scalpPts.subarray( ni * 3, ni * 3 + 3 );
			const h = ( p[ 0 ] - q[ 0 ] ) * vn[ 0 ] + ( p[ 1 ] - q[ 1 ] ) * vn[ 1 ] + ( p[ 2 ] - q[ 2 ] ) * vn[ 2 ];
			const minH = 0.0015 + 0.006 * t;
			if ( h < minH ) p = [ p[ 0 ] + vn[ 0 ] * ( minH - h ), p[ 1 ] + vn[ 1 ] * ( minH - h ), p[ 2 ] + vn[ 2 ] * ( minH - h ) ];

		}

		pts.set( p, i * 3 );

	}

	strands.push( pts );
	widths.push( WIDTH * ( 0.8 + 0.4 * rand() ) );

}

void seg;
const info = writeHair( out, { strands, widths, rootUVs, points: P, target } );
console.log( `wrote ${out}: ${info.count} strands x ${info.points} points, ${( info.bytes / 1048576 ).toFixed( 1 )} MB` );
