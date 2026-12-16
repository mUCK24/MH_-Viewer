#!/usr/bin/env node
/**
 * Offline groom converter -> .hair (see scripts/lib/hairfile.mjs for the format).
 *
 *   node scripts/groom2hair.mjs <input> [options]
 *
 * Inputs
 *   .abc       Alembic curves (Maya XGen / Houdini / Blender). Converted through Blender in the
 *              background (scripts/blender_curves_to_json.py); set BLENDER=path\to\blender.exe if
 *              it is not on PATH / in "C:\Program Files\Blender Foundation".
 *   .ucurves   Unreal GroomAsset dump written by scripts/ue_dump_groom.py (cm, Z up, left-handed).
 *   .json      { "units": "cm"|"m"|"mm"|"auto", "up": "y"|"z", "strands": [[x,y,z, x,y,z, ...], ...],
 *                "widths": [w per strand, file units] }  (Blender hair export / any curve dump)
 *   .ply       vertices (x y z [width]) + either an element "curve"/"strand" with a "vertex_count"
 *              property, or a per-vertex "strand"/"curve_id" property. ascii or binary_little_endian.
 *
 * Options
 *   -o <file.hair>        output (default Hair/<input name>.hair)
 *   --points <n>          points per strand after resampling (default 24)
 *   --units <cm|m|mm|auto> override the input units (meters per unit is derived from this)
 *   --up <y|z>            override the input up axis
 *   --fit <model.glb>     fit the groom onto that character's scalp (Head material): picks the axis
 *                         convention, solves scale + translation (ICP on the roots), snaps every root
 *                         onto the scalp and takes root UVs from the head mesh. Also sets the target.
 *   --align-only          with --fit: only pick the axis convention (and root UVs); keep the groom's own
 *                         scale/position and don't snap roots. Use it when the groom was authored on that
 *                         very character (e.g. a MetaHuman's own groom).
 *   --target <name>       model this groom belongs to (default: the --fit model's file name)
 *   --width-scale <k>     multiply strand widths
 *   --default-width <m>   width when the input has none (default 0.00008 m = 80 µm)
 *   --max-strands <n>     uniform decimation
 *   --split <mm>          keep the shape of strands that --points can't follow within this distance (the
 *                         plaits of cornrows: up to 85 cm of tight zigzag, which 24 points flatten by
 *                         up to 22 mm): they are stored as several shorter, overlapping strands. Dump the
 *                         groom with enough points (the input's count is what they are cut from)
 *   --group-widths <id>:<cm>,…  (.ucurves) the width of a hair group's strands, where the GroomAsset
 *                         overrides it (Hair Groups > Rendering > Hair Width): the dump has the imported one
 *   --move-group <id>:<x>,<y>,<z>  (.ucurves) shifts a hair group's strands (cm, Unreal axes: +Y front, +Z up)
 *   --head-material <re>  with --fit: the head's material name, a regular expression (default ^head(\.\d+)?$;
 *                         e.g. FACE_Unreal on exports whose head material isn't called Head)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeHair, resample, readHeadMesh, modelHeight, unitScaleFromHeight, PointGrid } from './lib/hairfile.mjs';

const here = path.dirname( fileURLToPath( import.meta.url ) );

function parseArgs( argv ) {

	const opts = { points: 24, widthScale: 1, defaultWidth: 0.00008 };
	const rest = [];
	for ( let i = 0; i < argv.length; i ++ ) {

		const a = argv[ i ];
		const next = () => argv[ ++ i ];
		if ( a === '-o' || a === '--out' ) opts.out = next();
		else if ( a === '--points' ) opts.points = parseInt( next() );
		else if ( a === '--units' ) opts.units = next();
		else if ( a === '--up' ) opts.up = next();
		else if ( a === '--fit' ) opts.fit = next();
		else if ( a === '--target' ) opts.target = next();
		else if ( a === '--align-only' ) opts.alignOnly = true;
		else if ( a === '--width-scale' ) opts.widthScale = parseFloat( next() );
		else if ( a === '--default-width' ) opts.defaultWidth = parseFloat( next() );
		else if ( a === '--max-strands' ) opts.maxStrands = parseInt( next() );
		else if ( a === '--split' ) opts.split = parseFloat( next() );
		else if ( a === '--move-group' ) {

			const [ id, by ] = next().split( ':' );
			opts.moveGroup = { id: Number( id ), by: by.split( ',' ).map( Number ) };

		} else if ( a === '--group-widths' ) opts.groupWidths = new Map( next().split( ',' ).map( ( x ) => x.split( ':' ).map( Number ) ) );
		else if ( a === '--head-material' ) opts.headMaterial = new RegExp( next(), 'i' );
		else rest.push( a );

	}

	opts.input = rest[ 0 ];
	return opts;

}

const UNIT_SCALE = { m: 1, cm: 0.01, mm: 0.001 };
const METAHUMAN_AXIS = 2; // axisCandidates of a left-handed, Z-up source: MetaHumans face +Y in Unreal

// ---- readers: each returns { strands: Float32Array[] (file units), widths: number[]|null, units, up, handed }

function readUCurves( file, groupWidths = new Map(), moveGroup = null ) {

	const b = fs.readFileSync( file );
	if ( b.toString( 'ascii', 0, 8 ) !== 'UCURVES1' ) throw new Error( `${file}: not a UCURVES1 dump` );
	const n = b.readUInt32LE( 8 ), P = b.readUInt32LE( 12 );
	const f32 = ( off, count ) => new Float32Array( b.buffer.slice( b.byteOffset + off, b.byteOffset + off + count * 4 ) );
	const pos = f32( 20, n * P * 3 );
	const w = f32( 20 + n * P * 12, n * P );
	const group = ( s ) => b.readInt32LE( 20 + n * P * 16 + s * 4 );
	const strands = [], widths = [];
	for ( let s = 0; s < n; s ++ ) {

		const strand = pos.subarray( s * P * 3, ( s + 1 ) * P * 3 );
		if ( moveGroup?.id === group( s ) ) for ( let i = 0; i < strand.length; i ++ ) strand[ i ] += moveGroup.by[ i % 3 ];
		strands.push( strand );
		// root width (MetaHuman grooms taper towards the tip; the runtime re-applies a taper)
		let rw = 0;
		for ( let i = 0; i < Math.min( 3, P ); i ++ ) rw = Math.max( rw, w[ s * P + i ] );
		widths.push( groupWidths.get( group( s ) ) ?? rw );

	}

	return { strands, widths, units: 'cm', up: 'z', handed: 'left' };

}

function readJSON( file ) {

	const j = JSON.parse( fs.readFileSync( file, 'utf8' ) );
	let strands;
	if ( Array.isArray( j.strands ) ) strands = j.strands.map( ( s ) => Float32Array.from( s.flat ? s.flat() : s ) );
	else if ( j.points && j.counts ) {

		strands = [];
		let o = 0;
		for ( const c of j.counts ) {

			strands.push( Float32Array.from( j.points.slice( o * 3, ( o + c ) * 3 ) ) );
			o += c;

		}

	} else throw new Error( `${file}: expected "strands" or "points"+"counts"` );

	return { strands, widths: j.widths ?? null, units: j.units ?? 'auto', up: j.up ?? 'y', handed: j.handed ?? 'right' };

}

function readPLY( file ) {

	const b = fs.readFileSync( file );
	const headerEnd = b.indexOf( 'end_header' );
	if ( b.toString( 'ascii', 0, 3 ) !== 'ply' || headerEnd < 0 ) throw new Error( `${file}: not a PLY file` );
	const header = b.toString( 'ascii', 0, headerEnd ).split( /\r?\n/ );
	let dataStart = headerEnd + 'end_header'.length;
	while ( b[ dataStart ] === 13 || b[ dataStart ] === 10 ) {

		dataStart ++;
		if ( b[ dataStart - 1 ] === 10 ) break;

	}

	const format = header.find( ( l ) => l.startsWith( 'format' ) ).split( /\s+/ )[ 1 ];
	const elements = [];
	for ( const line of header ) {

		const t = line.trim().split( /\s+/ );
		if ( t[ 0 ] === 'element' ) elements.push( { name: t[ 1 ], count: parseInt( t[ 2 ] ), props: [] } );
		else if ( t[ 0 ] === 'property' ) {

			const el = elements[ elements.length - 1 ];
			if ( t[ 1 ] === 'list' ) el.props.push( { name: t[ 4 ], list: true, countType: t[ 2 ], type: t[ 3 ] } );
			else el.props.push( { name: t[ 2 ], type: t[ 1 ] } );

		}

	}

	const SIZE = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
	const READ = { char: 'readInt8', int8: 'readInt8', uchar: 'readUInt8', uint8: 'readUInt8', short: 'readInt16LE', int16: 'readInt16LE', ushort: 'readUInt16LE', uint16: 'readUInt16LE',
		int: 'readInt32LE', int32: 'readInt32LE', uint: 'readUInt32LE', uint32: 'readUInt32LE', float: 'readFloatLE', float32: 'readFloatLE', double: 'readDoubleLE', float64: 'readDoubleLE' };

	const data = {};
	if ( format === 'ascii' ) {

		const tokens = b.toString( 'ascii', dataStart ).split( /\s+/ ).filter( Boolean ).map( Number );
		let t = 0;
		for ( const el of elements ) {

			const rows = data[ el.name ] = [];
			for ( let r = 0; r < el.count; r ++ ) {

				const row = {};
				for ( const p of el.props ) {

					if ( p.list ) {

						const n = tokens[ t ++ ];
						row[ p.name ] = tokens.slice( t, t + n );
						t += n;

					} else row[ p.name ] = tokens[ t ++ ];

				}

				rows.push( row );

			}

		}

	} else if ( format === 'binary_little_endian' ) {

		let o = dataStart;
		for ( const el of elements ) {

			const rows = data[ el.name ] = [];
			for ( let r = 0; r < el.count; r ++ ) {

				const row = {};
				for ( const p of el.props ) {

					if ( p.list ) {

						const n = b[ READ[ p.countType ] ]( o );
						o += SIZE[ p.countType ];
						const arr = [];
						for ( let k = 0; k < n; k ++, o += SIZE[ p.type ] ) arr.push( b[ READ[ p.type ] ]( o ) );
						row[ p.name ] = arr;

					} else {

						row[ p.name ] = b[ READ[ p.type ] ]( o );
						o += SIZE[ p.type ];

					}

				}

				rows.push( row );

			}

		}

	} else throw new Error( `${file}: PLY format ${format} not supported` );

	const verts = data.vertex;
	const strands = [], widths = [];
	const hasWidth = verts.length && ( 'width' in verts[ 0 ] || 'radius' in verts[ 0 ] );
	const pushStrand = ( list ) => {

		const s = new Float32Array( list.length * 3 );
		list.forEach( ( v, i ) => s.set( [ v.x, v.y, v.z ], i * 3 ) );
		strands.push( s );
		widths.push( hasWidth ? ( list[ 0 ].width ?? list[ 0 ].radius * 2 ) : null );

	};

	const curveEl = data.curve ?? data.strand ?? data.curves ?? data.strands;
	if ( curveEl ) {

		let o = 0;
		for ( const c of curveEl ) {

			const n = c.vertex_count ?? c.count ?? c.points;
			pushStrand( verts.slice( o, o + n ) );
			o += n;

		}

	} else {

		const key = [ 'strand', 'strand_id', 'curve', 'curve_id', 'curve_index' ].find( ( k ) => verts.length && k in verts[ 0 ] );
		if ( ! key ) throw new Error( `${file}: PLY needs a "curve" element with vertex_count or a per-vertex strand id` );
		let cur = [];
		for ( let i = 0; i < verts.length; i ++ ) {

			if ( i && verts[ i ][ key ] !== verts[ i - 1 ][ key ] ) {

				pushStrand( cur );
				cur = [];

			}

			cur.push( verts[ i ] );

		}

		if ( cur.length ) pushStrand( cur );

	}

	return { strands, widths: hasWidth ? widths : null, units: 'auto', up: 'y', handed: 'right' };

}

function findBlender() {

	if ( process.env.BLENDER ) return process.env.BLENDER;
	const root = 'C:\\Program Files\\Blender Foundation';
	if ( fs.existsSync( root ) ) {

		const dirs = fs.readdirSync( root ).filter( ( d ) => /^Blender/i.test( d ) ).sort().reverse();
		for ( const d of dirs ) {

			const exe = path.join( root, d, 'blender.exe' );
			if ( fs.existsSync( exe ) ) return exe;

		}

	}

	return 'blender';

}

function readAlembic( file ) {

	const json = path.join( fs.mkdtempSync( path.join( ( process.env.TEMP || '/tmp' ), 'groom-' ) ), 'curves.json' );
	const blender = findBlender();
	console.log( `Alembic -> JSON through ${blender}` );
	execFileSync( blender, [ '-b', '--factory-startup', '--python', path.join( here, 'blender_curves_to_json.py' ), '--', path.resolve( file ), json ], { stdio: 'inherit' } );
	return readJSON( json );

}

// ---- axis / unit handling ---------------------------------------------------------------

/**
 * Candidate maps from the input axes to glTF (+Y up, right-handed). A left-handed source
 * (Unreal) needs a determinant -1 map, a right-handed one a proper rotation; the horizontal
 * orientation (which way the character faces) is ambiguous, so all four yaws are candidates
 * and --fit picks the one that matches the scalp.
 */
function axisCandidates( up, handed ) {

	// Each map returns glTF [X, Y, Z] from the input (x, y, z). For Z-up sources the horizontal
	// block (x, y) -> (X, Z) of a right-handed source must have determinant -1 (Blender: (x, z, -y)),
	// a left-handed one (Unreal) +1 (Unreal forward X -> glTF front Z, Unreal right Y -> glTF -X).
	const blocks = up === 'z'
		? ( handed === 'left' ? [ [ 0, - 1, 1, 0 ], [ 0, 1, - 1, 0 ], [ 1, 0, 0, 1 ], [ - 1, 0, 0, - 1 ] ] : [ [ 1, 0, 0, - 1 ], [ - 1, 0, 0, 1 ], [ 0, 1, 1, 0 ], [ 0, - 1, - 1, 0 ] ] )
		: ( handed === 'left' ? [ [ 1, 0, 0, - 1 ], [ - 1, 0, 0, 1 ] ] : [ [ 1, 0, 0, 1 ], [ - 1, 0, 0, - 1 ] ] );
	return blocks.map( ( [ a, b, c, d ] ) => up === 'z'
		? ( x, y, z ) => [ a * x + b * y, z, c * x + d * y ]
		: ( x, y, z ) => [ a * x + b * z, y, c * x + d * z ] );

}

function autoUnits( strands ) {

	let lo = Infinity, hi = - Infinity;
	for ( const s of strands ) for ( const v of s ) {

		lo = Math.min( lo, v );
		hi = Math.max( hi, v );

	}

	const extent = hi - lo; // a groom is ~0.2-1 m across
	if ( extent > 500 ) return 'mm';
	if ( extent > 5 ) return 'cm';
	return 'm';

}

// ---- fitting onto a character scalp --------------------------------------------------------

function fitToScalp( head, mpu ) {

	// head vertices in meters; scalp = upper part of the head (above the eye line)
	const hp = Float32Array.from( head.position, ( v ) => v * mpu );
	let top = - Infinity, bottom = Infinity;
	for ( let i = 1; i < hp.length; i += 3 ) {

		top = Math.max( top, hp[ i ] );
		bottom = Math.min( bottom, hp[ i ] );

	}

	const headH = top - bottom;
	// the whole head surface: scalp hair, eyebrows and beards (chin, jaw, upper lip) all fit against it;
	// the neck bottom (under the jaw line) is left out so long hair can't snap onto the collar
	const scalpIdx = [];
	for ( let i = 0; i < hp.length / 3; i ++ ) if ( hp[ i * 3 + 1 ] > bottom + headH * 0.12 ) scalpIdx.push( i );
	const scalp = new Float32Array( scalpIdx.length * 3 );
	scalpIdx.forEach( ( vi, k ) => scalp.set( hp.subarray( vi * 3, vi * 3 + 3 ), k * 3 ) );
	const grid = new PointGrid( scalp, 0.01 );

	const centroid = ( pts ) => {

		const c = [ 0, 0, 0 ];
		for ( const p of pts ) for ( let k = 0; k < 3; k ++ ) c[ k ] += p[ k ] / pts.length;
		return c;

	};

	const scalpPts = [];
	for ( let i = 0; i < scalp.length; i += 3 ) scalpPts.push( [ scalp[ i ], scalp[ i + 1 ], scalp[ i + 2 ] ] );
	const scalpC = centroid( scalpPts );
	const scalpTop = top;

	// ICP (nearest scalp vertex) for h ≈ s r + t from a start transform
	const icp = ( roots, s, t, fixScale ) => {

		let err = Infinity;
		for ( let it = 0; it < 30; it ++ ) {

			const pairs = [];
			let sum = 0;
			for ( const r of roots ) {

				const x = r[ 0 ] * s + t[ 0 ], y = r[ 1 ] * s + t[ 1 ], z = r[ 2 ] * s + t[ 2 ];
				const ni = grid.nearest( x, y, z, 12 );
				if ( ni < 0 ) continue;
				const h = [ scalp[ ni * 3 ], scalp[ ni * 3 + 1 ], scalp[ ni * 3 + 2 ] ];
				sum += Math.hypot( h[ 0 ] - x, h[ 1 ] - y, h[ 2 ] - z );
				pairs.push( [ r, h ] );

			}

			if ( ! pairs.length ) return { s, t, err: Infinity };
			err = sum / pairs.length;
			// least-squares similarity without rotation: h ≈ s r + t
			const rm = centroid( pairs.map( ( p ) => p[ 0 ] ) ), hm = centroid( pairs.map( ( p ) => p[ 1 ] ) );
			if ( ! fixScale ) {

				let num = 0, den = 0;
				for ( const [ r, h ] of pairs ) for ( let k = 0; k < 3; k ++ ) {

					num += ( r[ k ] - rm[ k ] ) * ( h[ k ] - hm[ k ] );
					den += ( r[ k ] - rm[ k ] ) ** 2;

				}

				s = Math.min( 1.2, Math.max( 0.8, num / Math.max( den, 1e-12 ) ) );

			}

			t = [ 0, 1, 2 ].map( ( k ) => hm[ k ] - s * rm[ k ] );

		}

		return { s, t, err };

	};

	/**
	 * Two starts, keeping the better fit: the groom where it was authored (MetaHuman grooms share
	 * the template head's space) and the groom's top on the head's top (other DCC exports).
	 * Small grooms (eyebrows, beards) are a nearly flat patch, too small to estimate a scale
	 * from: translation only.
	 */
	const solve = ( roots ) => {

		const rc = centroid( roots );
		let rTop = - Infinity;
		const lo = [ Infinity, Infinity, Infinity ], hi = [ - Infinity, - Infinity, - Infinity ];
		for ( const r of roots ) {

			rTop = Math.max( rTop, r[ 1 ] );
			for ( let k = 0; k < 3; k ++ ) {

				lo[ k ] = Math.min( lo[ k ], r[ k ] );
				hi[ k ] = Math.max( hi[ k ], r[ k ] );

			}

		}

		const fixScale = Math.hypot( hi[ 0 ] - lo[ 0 ], hi[ 1 ] - lo[ 1 ], hi[ 2 ] - lo[ 2 ] ) < 0.15;
		const asAuthored = icp( roots, 1, [ 0, 0, 0 ], fixScale );
		const topAligned = icp( roots, 1, [ scalpC[ 0 ] - rc[ 0 ], scalpTop - rTop, scalpC[ 2 ] - rc[ 2 ] ], fixScale );
		return { ...( asAuthored.err <= topAligned.err ? asAuthored : topAligned ), fixScale };

	};

	// closest point on the head surface: nearest vertex, then the triangles around it
	const adjacency = new Map();
	if ( head.index ) {

		for ( let t = 0; t < head.index.length; t += 3 ) for ( let k = 0; k < 3; k ++ ) {

			const v = head.index[ t + k ];
			if ( ! adjacency.has( v ) ) adjacency.set( v, [] );
			adjacency.get( v ).push( t );

		}

	}

	const surfacePoint = ( x, y, z ) => {

		const ni = grid.nearest( x, y, z, 12 );
		if ( ni < 0 ) return null;
		const vi = scalpIdx[ ni ];
		let best = { point: [ scalp[ ni * 3 ], scalp[ ni * 3 + 1 ], scalp[ ni * 3 + 2 ] ], uv: head.uv ? [ head.uv[ vi * 2 ], head.uv[ vi * 2 + 1 ] ] : null, d: Infinity };
		best.d = Math.hypot( best.point[ 0 ] - x, best.point[ 1 ] - y, best.point[ 2 ] - z );
		for ( const t of adjacency.get( vi ) ?? [] ) {

			const ids = [ head.index[ t ], head.index[ t + 1 ], head.index[ t + 2 ] ];
			const tri = ids.map( ( i ) => [ hp[ i * 3 ], hp[ i * 3 + 1 ], hp[ i * 3 + 2 ] ] );
			const { point, bary } = closestOnTriangle( [ x, y, z ], ...tri );
			const d = Math.hypot( point[ 0 ] - x, point[ 1 ] - y, point[ 2 ] - z );
			if ( d < best.d ) {

				const uv = head.uv ? [ 0, 1 ].map( ( c ) => ids.reduce( ( acc, i, k ) => acc + bary[ k ] * head.uv[ i * 2 + c ], 0 ) ) : null;
				best = { point, uv, d };

			}

		}

		return best;

	};

	return { solve, grid, scalp, scalpIdx, surfacePoint };

}

/**
 * Cuts the strands that `points` points can't follow within `tolerance` (m) into pieces that they can,
 * and resamples the rest. The viewer thins a strand towards its tip, so each piece runs on under the
 * next one's root; where the cuts fall is random per strand, so they don't line up across a plait.
 */
function splitStrands( groom, tolerance ) {

	const OVERLAP = 0.35, MAX_PIECES = 64; // of a piece's length; per strand
	const { points } = groom;
	const strands = [], widths = [], rootUVs = groom.rootUVs ? [] : null;
	let seed = 1, cut = 0;
	const random = () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647;

	// the stretch from..to (0..1 of the length) of a strand whose points are evenly spaced
	const stretch = ( s, from, to ) => {

		const last = s.length / 3 - 1, a = from * last, b = Math.min( 1, to ) * last, out = [];
		const at = ( x ) => {

			const i = Math.min( last - 1, Math.floor( x ) ), f = x - i;
			for ( let c = 0; c < 3; c ++ ) out.push( s[ i * 3 + c ] * ( 1 - f ) + s[ i * 3 + 3 + c ] * f );

		};

		at( a );
		for ( let i = Math.floor( a ) + 1; i < b; i ++ ) at( i );
		at( b );
		return Float32Array.from( out );

	};

	// the furthest any point of `s` is from its resampled version
	const deviation = ( s, r ) => {

		let worst = 0;
		for ( let i = 0; i < s.length; i += 3 ) {

			let best = Infinity;
			const k = i / ( s.length - 3 ) * ( points - 1 );
			for ( let j = Math.max( 0, Math.floor( k ) - 1 ); j <= Math.min( points - 2, Math.floor( k ) + 1 ); j ++ ) {

				const d = [ 0, 1, 2 ].map( ( c ) => r[ j * 3 + 3 + c ] - r[ j * 3 + c ] );
				const p = [ 0, 1, 2 ].map( ( c ) => s[ i + c ] - r[ j * 3 + c ] );
				const t = Math.min( 1, Math.max( 0, ( p[ 0 ] * d[ 0 ] + p[ 1 ] * d[ 1 ] + p[ 2 ] * d[ 2 ] ) / Math.max( d[ 0 ] ** 2 + d[ 1 ] ** 2 + d[ 2 ] ** 2, 1e-18 ) ) );
				best = Math.min( best, Math.hypot( p[ 0 ] - d[ 0 ] * t, p[ 1 ] - d[ 1 ] * t, p[ 2 ] - d[ 2 ] * t ) );

			}

			worst = Math.max( worst, best );

		}

		return worst;

	};

	groom.strands.forEach( ( s, si ) => {

		let pieces;
		for ( let n = 1; n <= MAX_PIECES; n = Math.ceil( n * 1.2 ) ) {

			const phase = 0.25 + random() * 0.5, starts = [ 0 ];
			for ( let i = 0; i < n && n > 1; i ++ ) starts.push( ( i + phase ) / n );
			const raw = starts.map( ( a, i ) => stretch( s, a, ( starts[ i + 1 ] ?? 1 ) + ( i < starts.length - 1 ? OVERLAP / n : 0 ) ) );
			pieces = raw.map( ( r ) => resample( r, points ) );
			if ( raw.every( ( r, i ) => deviation( r, pieces[ i ] ) <= tolerance ) ) break;

		}

		if ( pieces.length > 1 ) cut ++;
		for ( const p of pieces ) {

			strands.push( p );
			widths.push( groom.widths[ si ] );
			rootUVs?.push( groom.rootUVs[ si ] );

		}

	} );

	console.log( `split: ${cut} of ${groom.strands.length} strands cut into ${strands.length - groom.strands.length + cut} pieces, within ${( tolerance * 1000 ).toFixed( 2 )} mm` );
	Object.assign( groom, { strands, widths, rootUVs } );

}

/** Closest point on triangle abc to p, with its barycentric coordinates. */
function closestOnTriangle( p, a, b, c ) {

	const sub = ( u, v ) => [ u[ 0 ] - v[ 0 ], u[ 1 ] - v[ 1 ], u[ 2 ] - v[ 2 ] ];
	const dot = ( u, v ) => u[ 0 ] * v[ 0 ] + u[ 1 ] * v[ 1 ] + u[ 2 ] * v[ 2 ];
	const at = ( u, v, w ) => ( { point: [ 0, 1, 2 ].map( ( k ) => a[ k ] * u + b[ k ] * v + c[ k ] * w ), bary: [ u, v, w ] } );
	const ab = sub( b, a ), ac = sub( c, a ), ap = sub( p, a );
	const d1 = dot( ab, ap ), d2 = dot( ac, ap );
	if ( d1 <= 0 && d2 <= 0 ) return at( 1, 0, 0 );
	const bp = sub( p, b ), d3 = dot( ab, bp ), d4 = dot( ac, bp );
	if ( d3 >= 0 && d4 <= d3 ) return at( 0, 1, 0 );
	const vc = d1 * d4 - d3 * d2;
	if ( vc <= 0 && d1 >= 0 && d3 <= 0 ) {

		const v = d1 / ( d1 - d3 );
		return at( 1 - v, v, 0 );

	}

	const cp = sub( p, c ), d5 = dot( ab, cp ), d6 = dot( ac, cp );
	if ( d6 >= 0 && d5 <= d6 ) return at( 0, 0, 1 );
	const vb = d5 * d2 - d1 * d6;
	if ( vb <= 0 && d2 >= 0 && d6 <= 0 ) {

		const w = d2 / ( d2 - d6 );
		return at( 1 - w, 0, w );

	}

	const va = d3 * d6 - d5 * d4;
	if ( va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0 ) {

		const w = ( d4 - d3 ) / ( ( d4 - d3 ) + ( d5 - d6 ) );
		return at( 0, 1 - w, w );

	}

	const den = 1 / ( va + vb + vc );
	const v = vb * den, w = vc * den;
	return at( 1 - v - w, v, w );

}

// ---- main -------------------------------------------------------------------------------

function main() {

	const opts = parseArgs( process.argv.slice( 2 ) );
	if ( ! opts.input ) {

		console.log( fs.readFileSync( fileURLToPath( import.meta.url ), 'utf8' ).split( '*/' )[ 0 ] );
		process.exit( 1 );

	}

	const ext = path.extname( opts.input ).toLowerCase();
	const src = ext === '.abc' ? readAlembic( opts.input )
		: ext === '.ucurves' ? readUCurves( opts.input, opts.groupWidths, opts.moveGroup )
			: ext === '.ply' ? readPLY( opts.input )
				: readJSON( opts.input );

	let strands = src.strands.filter( ( s ) => s.length >= 6 );
	let widths = src.widths ? src.widths.filter( ( _, i ) => src.strands[ i ].length >= 6 ) : null;
	if ( opts.maxStrands && strands.length > opts.maxStrands ) {

		const keep = [];
		const step = strands.length / opts.maxStrands;
		for ( let i = 0; i < opts.maxStrands; i ++ ) keep.push( Math.floor( i * step ) );
		strands = keep.map( ( i ) => strands[ i ] );
		if ( widths ) widths = keep.map( ( i ) => widths[ i ] );

	}

	const units = opts.units ?? ( src.units === 'auto' ? autoUnits( strands ) : src.units );
	const mpu = UNIT_SCALE[ units ];
	const up = opts.up ?? src.up;
	console.log( `${strands.length} strands, units ${units} (${mpu} m/unit), ${up.toUpperCase()} up, ${src.handed}-handed` );

	// resample to a fixed point count, convert to meters (--split: at the input's count until the end)
	const P = opts.split ? strands.reduce( ( m, s ) => Math.max( m, s.length / 3 ), opts.points ) : opts.points;
	const resampled = strands.map( ( s ) => {

		const r = resample( s, P );
		for ( let i = 0; i < r.length; i ++ ) r[ i ] *= mpu;
		return r;

	} );
	widths = widths ? widths.map( ( w ) => ( w ?? opts.defaultWidth / mpu ) * mpu * opts.widthScale ) : resampled.map( () => opts.defaultWidth * opts.widthScale );

	const candidates = axisCandidates( up, src.handed );
	let axis = candidates[ 0 ];
	let fit = null, head = null, scalp = null;
	let target = opts.target ?? '';

	if ( opts.fit ) {

		head = readHeadMesh( opts.fit, opts.headMaterial );
		scalp = fitToScalp( head, unitScaleFromHeight( modelHeight( opts.fit ) ) );
		const stride = Math.max( 1, Math.floor( resampled.length / 3000 ) );
		let metahuman = null;
		candidates.forEach( ( map, ci ) => {

			const roots = [];
			for ( let i = 0; i < resampled.length; i += stride ) roots.push( map( resampled[ i ][ 0 ], resampled[ i ][ 1 ], resampled[ i ][ 2 ] ) );
			const r = scalp.solve( roots );
			// --align-only keeps the groom where it is: judge each convention as it stands (roots to skin),
			// not after a scale and shift it won't get (a groom off the head can fit better turned round)
			let asIs = 0;
			for ( const [ x, y, z ] of roots ) asIs += scalp.surfacePoint( x, y, z )?.d ?? 1;
			r.asIs = asIs / roots.length;
			console.log( `  axis candidate ${ci}: scale ${r.s.toFixed( 3 )}, mean root distance ${( r.err * 1000 ).toFixed( 1 )} mm (as authored ${( r.asIs * 1000 ).toFixed( 1 )} mm)` );
			const better = opts.alignOnly ? r.asIs < fit?.asIs : r.err < fit?.err;
			if ( ! fit || better ) fit = { ...r, map };
			if ( ci === METAHUMAN_AXIS ) metahuman = { ...r, map };

		} );

		// an Unreal dump faces the way MetaHumans do, unless another convention is clearly better: on a
		// groom that sits off the head they differ by noise (it put Saudi_Woman_2's hair on backwards)
		if ( ext === '.ucurves' && ( opts.alignOnly ? metahuman.asIs < fit.asIs * 2 : metahuman.err < fit.err * 2 ) ) fit = metahuman;

		axis = fit.map;
		if ( opts.alignOnly ) {

			// how far that fit would move the roots (its scale is about the origin, so the offset alone says little)
			let moved = 0;
			for ( const st of resampled ) {

				const [ x, y, z ] = axis( st[ 0 ], st[ 1 ], st[ 2 ] );
				moved += Math.hypot( x * ( fit.s - 1 ) + fit.t[ 0 ], y * ( fit.s - 1 ) + fit.t[ 1 ], z * ( fit.s - 1 ) + fit.t[ 2 ] );

			}

			console.log( `  align only: keeping the groom's own scale and position (fit would be ×${fit.s.toFixed( 3 )}, offset ${fit.t.map( ( v ) => ( v * 1000 ).toFixed( 1 ) ).join( ', ' )} mm, moving the roots ${( moved / resampled.length * 1000 ).toFixed( 1 )} mm)` );
			fit = { ...fit, s: 1, t: [ 0, 0, 0 ], alignOnly: true };

		}

		target ||= path.basename( opts.fit ).replace( /\.(glb|gltf)$/i, '' );

	}

	// apply axis map (+ fit), then snap roots onto the scalp
	let snapped = 0, snapSum = 0;
	const authored = []; // --align-only: each root's distance to the skin as authored
	const rootUVs = head?.uv ? [] : null;

	for ( let si = 0; si < resampled.length; si ++ ) {

		const s = resampled[ si ];
		for ( let i = 0; i < P; i ++ ) {

			let [ x, y, z ] = axis( s[ i * 3 ], s[ i * 3 + 1 ], s[ i * 3 + 2 ] );
			if ( fit ) {

				x = x * fit.s + fit.t[ 0 ];
				y = y * fit.s + fit.t[ 1 ];
				z = z * fit.s + fit.t[ 2 ];

			}

			s[ i * 3 ] = x; s[ i * 3 + 1 ] = y; s[ i * 3 + 2 ] = z;

		}

		if ( ! fit ) continue;
		widths[ si ] *= fit.s;
		const hit = scalp.surfacePoint( s[ 0 ], s[ 1 ], s[ 2 ] );
		if ( ! hit ) {

			rootUVs?.push( [ 0, 0 ] );
			continue;

		}

		if ( fit.alignOnly ) authored.push( hit.d );
		const d = [ hit.point[ 0 ] - s[ 0 ], hit.point[ 1 ] - s[ 1 ], hit.point[ 2 ] - s[ 2 ] ];
		// move the strand with its root (a one-point binding): rigidly for the first 3 cm, so
		// short hair (eyebrows) keeps its angle to the skin, then fading towards the tip so long
		// hair keeps its silhouette
		if ( hit.d < 0.03 && ! fit.alignOnly ) {

			let arc = 0;
			for ( let i = 0; i < P; i ++ ) {

				if ( i ) arc += Math.hypot( s[ i * 3 ] - s[ i * 3 - 3 ], s[ i * 3 + 1 ] - s[ i * 3 - 2 ], s[ i * 3 + 2 ] - s[ i * 3 - 1 ] );
				const k = 1 - 0.5 * Math.min( 1, Math.max( 0, ( arc - 0.03 ) / 0.2 ) );
				s[ i * 3 ] += d[ 0 ] * k; s[ i * 3 + 1 ] += d[ 1 ] * k; s[ i * 3 + 2 ] += d[ 2 ] * k;

			}

			snapped ++;
			snapSum += hit.d;

		}

		rootUVs?.push( hit.uv ?? [ 0, 0 ] );

	}

	if ( fit ) console.log( `fit: scale ${fit.s.toFixed( 3 )}, ${snapped}/${resampled.length} roots snapped (mean ${( snapSum / Math.max( 1, snapped ) * 1000 ).toFixed( 1 )} mm)` );
	if ( authored.length ) {

		authored.sort( ( a, b ) => a - b );
		const mm = ( v ) => ( v * 1000 ).toFixed( 1 );
		console.log( `as authored: roots to skin median ${mm( authored[ authored.length >> 1 ] )} mm, 90 % within ${mm( authored[ Math.floor( authored.length * 0.9 ) ] )} mm (${authored.length}/${resampled.length} roots near the head)` );

	}

	const out = opts.out ?? path.join( 'Hair', path.basename( opts.input ).replace( /\.\w+$/, '' ) + '.hair' );
	fs.mkdirSync( path.dirname( out ), { recursive: true } );
	const groom = { strands: resampled, widths, rootUVs, points: opts.points, target };
	if ( opts.split ) splitStrands( groom, opts.split / 1000 );
	const info = writeHair( out, groom );
	console.log( `wrote ${out}: ${info.count} strands x ${info.points} points, ${( info.bytes / 1048576 ).toFixed( 1 )} MB, max width ${( info.maxWidth * 1e6 ).toFixed( 0 )} µm, target "${target || 'any'}"` );

}

main();
