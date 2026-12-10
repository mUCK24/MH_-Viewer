/**
 * Simulation guides for a strand groom (see claude/GROOM_SIM_PLAN.md, phase 1).
 *
 * Like Unreal's generated guides: a subset of the groom's own strands, one per cluster of similar
 * strands, resampled to a fixed point count. Every rendered strand then follows the 3 guides
 * closest to it (root position first, strand shape second) with inverse-distance weights.
 *
 * Clustering is k-means on a short feature vector per strand: its root, plus the offsets from the
 * root to the points at 1/3, 2/3 and the tip, scaled by `shapeWeight` (so guides stay local on the
 * scalp but a parting or a curl separates neighbours that go different ways). Searches only look
 * at centres whose root lies in the neighbouring cells of a hash grid, so it stays fast for 100k
 * strands and 2,000 guides.
 */

import { resample, rng } from './hairfile.mjs';

const D = 12; // root (3) + 3 shape samples (3 each)

function features( strands, points, shapeWeight ) {

	const n = strands.length;
	const f = new Float32Array( n * D );
	const samples = [ 1 / 3, 2 / 3, 1 ].map( ( t ) => Math.round( t * ( points - 1 ) ) );
	for ( let s = 0; s < n; s ++ ) {

		const p = strands[ s ], o = s * D;
		f[ o ] = p[ 0 ]; f[ o + 1 ] = p[ 1 ]; f[ o + 2 ] = p[ 2 ];
		samples.forEach( ( i, k ) => {

			for ( let c = 0; c < 3; c ++ ) f[ o + 3 + k * 3 + c ] = ( p[ i * 3 + c ] - p[ c ] ) * shapeWeight;

		} );

	}

	return f;

}

const dist2 = ( a, ai, b, bi ) => {

	let d = 0;
	for ( let c = 0; c < D; c ++ ) {

		const x = a[ ai * D + c ] - b[ bi * D + c ];
		d += x * x;

	}

	return d;

};

/** Hash grid over the root (first 3 features) of a set of feature vectors. */
class RootGrid {

	constructor( f, ids, cell ) {

		this.cell = cell;
		this.map = new Map();
		for ( const i of ids ) {

			const k = this.key( f[ i * D ], f[ i * D + 1 ], f[ i * D + 2 ] );
			let list = this.map.get( k );
			if ( ! list ) this.map.set( k, list = [] );
			list.push( i );

		}

	}

	key( x, y, z ) {

		const c = this.cell;
		return ( ( Math.floor( x / c ) + 1024 ) * 2048 + ( Math.floor( y / c ) + 1024 ) ) * 2048 + ( Math.floor( z / c ) + 1024 );

	}

	/** Calls fn( id ) for every entry in the 3×3×3 cells around a point. */
	near( x, y, z, fn ) {

		const c = this.cell;
		const cx = Math.floor( x / c ) + 1024, cy = Math.floor( y / c ) + 1024, cz = Math.floor( z / c ) + 1024;
		for ( let i = - 1; i <= 1; i ++ ) for ( let j = - 1; j <= 1; j ++ ) for ( let k = - 1; k <= 1; k ++ ) {

			const list = this.map.get( ( ( cx + i ) * 2048 + ( cy + j ) ) * 2048 + ( cz + k ) );
			if ( list ) for ( const id of list ) fn( id );

		}

	}

}

/** Median distance from a sample of centre roots to their nearest other centre root (m). */
function spacing( f, ids, rand ) {

	const sample = [];
	for ( let k = 0; k < Math.min( 200, ids.length ); k ++ ) sample.push( ids[ Math.floor( rand() * ids.length ) ] );
	const d = sample.map( ( a ) => {

		let best = Infinity;
		for ( const b of ids ) {

			if ( b === a ) continue;
			const x = f[ a * D ] - f[ b * D ], y = f[ a * D + 1 ] - f[ b * D + 1 ], z = f[ a * D + 2 ] - f[ b * D + 2 ];
			best = Math.min( best, x * x + y * y + z * z );

		}

		return Math.sqrt( best );

	} ).sort( ( a, b ) => a - b );
	return Math.max( d[ d.length >> 1 ], 1e-4 );

}

/**
 * Picks simulation guides and per-strand weights.
 * @param {Float32Array[]} strands polylines in meters, root first, all with `points` points
 * @param {{ points: number, count?: number, ratio?: number, guidePoints?: number, iterations?: number, shapeWeight?: number, seed?: number }} opts
 *   count: guides (default strands / ratio, ratio default 75, clamped to 16..65535)
 * @returns {{ points: number, strands: Float32Array[], guideIds: number[], strandGuides: Uint16Array, strandWeights: Float32Array, stats: object }}
 */
export function pickGuides( strands, opts ) {

	const { points, ratio = 75, guidePoints = 16, iterations = 8, shapeWeight = 0.35, seed = 11 } = opts;
	const n = strands.length;
	const K = Math.min( n, 65535, Math.max( 16, Math.round( opts.count ?? n / ratio ) ) );
	const rand = rng( seed );
	const f = features( strands, points, shapeWeight );

	// initial centres: K distinct random strands
	const ids = [ ...Array( n ).keys() ];
	for ( let i = n - 1; i > 0; i -- ) {

		const j = Math.floor( rand() * ( i + 1 ) );
		[ ids[ i ], ids[ j ] ] = [ ids[ j ], ids[ i ] ];

	}

	const centres = new Float32Array( K * D );
	for ( let k = 0; k < K; k ++ ) centres.set( f.subarray( ids[ k ] * D, ids[ k ] * D + D ), k * D );
	const centreIds = [ ...Array( K ).keys() ];
	const assign = new Int32Array( n );
	const best = new Float64Array( n );

	// nearest centre among those with a root in the neighbouring cells (all centres as a fallback)
	const nearestCentre = ( grid, s ) => {

		let bi = - 1, bd = Infinity;
		const visit = ( k ) => {

			const d = dist2( f, s, centres, k );
			if ( d < bd ) {

				bd = d;
				bi = k;

			}

		};

		grid.near( f[ s * D ], f[ s * D + 1 ], f[ s * D + 2 ], visit );
		if ( bi < 0 ) for ( let k = 0; k < K; k ++ ) visit( k );
		best[ s ] = bd;
		return bi;

	};

	let cell = 2.5 * spacing( centres, centreIds, rand );
	for ( let it = 0; it < iterations; it ++ ) {

		const grid = new RootGrid( centres, centreIds, cell );
		for ( let s = 0; s < n; s ++ ) assign[ s ] = nearestCentre( grid, s );

		const sum = new Float64Array( K * D ), members = new Uint32Array( K );
		for ( let s = 0; s < n; s ++ ) {

			const k = assign[ s ];
			members[ k ] ++;
			for ( let c = 0; c < D; c ++ ) sum[ k * D + c ] += f[ s * D + c ];

		}

		// empty clusters restart on the strand worst served by its centre
		const worst = [ ...Array( n ).keys() ].sort( ( a, b ) => best[ b ] - best[ a ] );
		let w = 0;
		for ( let k = 0; k < K; k ++ ) {

			if ( members[ k ] ) for ( let c = 0; c < D; c ++ ) centres[ k * D + c ] = sum[ k * D + c ] / members[ k ];
			else centres.set( f.subarray( worst[ w ] * D, worst[ w ++ ] * D + D ), k * D );

		}

		cell = 2.5 * spacing( centres, centreIds, rand );

	}

	// guide = the member strand closest to its cluster centre
	const grid = new RootGrid( centres, centreIds, cell );
	for ( let s = 0; s < n; s ++ ) assign[ s ] = nearestCentre( grid, s );
	const guideOf = new Int32Array( K ).fill( - 1 ), guideD = new Float64Array( K ).fill( Infinity );
	for ( let s = 0; s < n; s ++ ) {

		const k = assign[ s ];
		const d = dist2( f, s, centres, k );
		if ( d < guideD[ k ] ) {

			guideD[ k ] = d;
			guideOf[ k ] = s;

		}

	}

	const guideIds = [ ...guideOf ].filter( ( s ) => s >= 0 );
	const G = guideIds.length;
	const gf = new Float32Array( G * D );
	guideIds.forEach( ( s, g ) => gf.set( f.subarray( s * D, s * D + D ), g * D ) );

	// every strand: its 3 nearest guides (feature distance), inverse-distance weights smoothed by
	// a fraction of the guide spacing, so neighbouring strands blend across cluster borders instead
	// of snapping to one guide each (seams once the guides move). A guide more than two spacings
	// further than the nearest one gets no weight, so a strand is never pulled between two distant
	// clumps (it then repeats the nearest guide).
	const gGrid = new RootGrid( gf, [ ...Array( G ).keys() ], cell );
	const strandGuides = new Uint16Array( n * 3 ), strandWeights = new Float32Array( n * 3 );
	const guideSpacing = cell / 2.5;
	const eps = 0.5 * guideSpacing;
	const cap = 2 * guideSpacing;
	const rootDist = new Float32Array( n );
	let far = 0;
	for ( let s = 0; s < n; s ++ ) {

		const top = [ [ Infinity, - 1 ], [ Infinity, - 1 ], [ Infinity, - 1 ] ];
		const visit = ( g ) => {

			const d = dist2( f, s, gf, g );
			if ( d >= top[ 2 ][ 0 ] ) return;
			top[ 2 ] = [ d, g ];
			top.sort( ( a, b ) => a[ 0 ] - b[ 0 ] );

		};

		gGrid.near( f[ s * D ], f[ s * D + 1 ], f[ s * D + 2 ], visit );
		if ( top[ 0 ][ 1 ] < 0 ) {

			far ++;
			for ( let g = 0; g < G; g ++ ) visit( g );

		}

		const d0 = Math.sqrt( top[ 0 ][ 0 ] );
		let total = 0;
		const w = top.map( ( [ d2, g ] ) => {

			const d = Math.sqrt( d2 );
			const v = g < 0 || d > d0 + cap ? 0 : 1 / ( ( d + eps ) * ( d + eps ) );
			total += v;
			return v;

		} );
		for ( let k = 0; k < 3; k ++ ) {

			strandGuides[ s * 3 + k ] = top[ k ][ 1 ] >= 0 && w[ k ] > 0 ? top[ k ][ 1 ] : top[ 0 ][ 1 ];
			strandWeights[ s * 3 + k ] = w[ k ] / total;

		}

		const g0 = top[ 0 ][ 1 ];
		rootDist[ s ] = Math.hypot( f[ s * D ] - gf[ g0 * D ], f[ s * D + 1 ] - gf[ g0 * D + 1 ], f[ s * D + 2 ] - gf[ g0 * D + 2 ] );

	}

	const sorted = Float32Array.from( rootDist ).sort();
	const used = new Uint32Array( G );
	let single = 0;
	for ( let s = 0; s < n; s ++ ) {

		used[ strandGuides[ s * 3 ] ] ++;
		if ( strandWeights[ s * 3 ] > 0.95 ) single ++;

	}

	const perGuide = Float32Array.from( used ).sort();

	return {
		points: guidePoints,
		strands: guideIds.map( ( s ) => resample( strands[ s ], guidePoints ) ),
		guideIds,
		strandGuides,
		strandWeights,
		stats: {
			guides: G,
			strandsPerGuide: n / G,
			spacingMM: guideSpacing * 1000,
			// strands that follow a single guide (weight > 0.95)
			singleGuide: single / n,
			// distance from each strand's root to its main guide's root (mm)
			rootMeanMM: sorted.reduce( ( a, v ) => a + v, 0 ) / n * 1000,
			rootP95MM: sorted[ Math.floor( n * 0.95 ) ] * 1000,
			rootMaxMM: sorted[ n - 1 ] * 1000,
			// strands whose main guide is this one: median and largest
			mainMedian: perGuide[ G >> 1 ],
			mainMax: perGuide[ G - 1 ],
			fallbackSearches: far
		}
	};

}
