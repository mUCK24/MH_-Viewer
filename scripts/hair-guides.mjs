#!/usr/bin/env node
/**
 * Adds simulation guides to existing .hair files (claude/GROOM_SIM_PLAN.md, phase 1), in place.
 *
 *   node scripts/hair-guides.mjs <file.hair> [more.hair ...] [options]
 *
 * The strands, root UVs and widths are kept byte for byte: the guide sections are appended after
 * them and flag bit 1 is set, so a groom looks exactly as before and older viewers still load it.
 * A file that already has guides is skipped unless --force (its guide sections are then replaced).
 * New grooms can get guides straight from scripts/groom2hair.mjs (--guides).
 *
 * Options
 *   --ratio <n>      strands per guide (default 75)
 *   --guides <n>     guide count (overrides --ratio)
 *   --points <n>     points per guide (default 16)
 *   -o <file.hair>   output (one input only; default: overwrite the input)
 *   --force          recompute guides on a file that has them
 */

import fs from 'node:fs';
import path from 'node:path';
import { readHair, encodeGuides, FLAG_GUIDES } from './lib/hairfile.mjs';
import { pickGuides } from './lib/hairguides.mjs';

const args = process.argv.slice( 2 );
const opts = { ratio: 75, points: 16, force: false };
const files = [];
for ( let i = 0; i < args.length; i ++ ) {

	const a = args[ i ];
	if ( a === '--ratio' ) opts.ratio = parseFloat( args[ ++ i ] );
	else if ( a === '--guides' ) opts.count = parseInt( args[ ++ i ] );
	else if ( a === '--points' ) opts.points = parseInt( args[ ++ i ] );
	else if ( a === '-o' ) opts.out = args[ ++ i ];
	else if ( a === '--force' ) opts.force = true;
	else files.push( a );

}

if ( ! files.length || ( opts.out && files.length > 1 ) ) {

	console.error( 'usage: node scripts/hair-guides.mjs <file.hair> [...] [--ratio 75 | --guides n] [--points 16] [-o out.hair] [--force]' );
	process.exit( 1 );

}

for ( const file of files ) {

	const t0 = performance.now();
	const buf = fs.readFileSync( file );
	const hair = readHair( buf );
	if ( hair.guides && ! opts.force ) {

		console.log( `${path.basename( file )}: has ${hair.guides.count} guides already (--force to recompute)` );
		continue;

	}

	const strands = hair.strands();
	const tRead = performance.now();
	const guides = pickGuides( strands, { points: hair.points, guidePoints: opts.points, ratio: opts.ratio, count: opts.count } );
	const tPick = performance.now();

	// strands are already in file order: the per-strand sections go in as they are
	const section = encodeGuides( guides, hair.min, hair.size );
	const body = buf.subarray( 0, hair.bodyBytes );
	const out = Buffer.concat( [ body, section ] );
	out.writeUInt32LE( hair.flags | FLAG_GUIDES, 44 );
	fs.writeFileSync( opts.out ?? file, out );

	const s = guides.stats;
	const growth = ( out.length / hair.bodyBytes - 1 ) * 100;
	console.log( [
		`${path.basename( file )}: ${hair.count.toLocaleString()} strands × ${hair.points} pts -> ${s.guides} guides × ${guides.points} pts (${s.strandsPerGuide.toFixed( 0 )} strands each)`,
		`  root to main guide: mean ${s.rootMeanMM.toFixed( 1 )} mm, p95 ${s.rootP95MM.toFixed( 1 )} mm, max ${s.rootMaxMM.toFixed( 1 )} mm · guide spacing ${s.spacingMM.toFixed( 1 )} mm · on one guide ${( s.singleGuide * 100 ).toFixed( 0 )} % · strands per main guide: median ${s.mainMedian}, max ${s.mainMax}${s.fallbackSearches ? ` · ${s.fallbackSearches} full searches` : ''}`,
		`  file ${( hair.bodyBytes / 1e6 ).toFixed( 2 )} MB -> ${( out.length / 1e6 ).toFixed( 2 )} MB (+${growth.toFixed( 1 )} %) · read ${( ( tRead - t0 ) / 1000 ).toFixed( 1 )} s, guides ${( ( tPick - tRead ) / 1000 ).toFixed( 1 )} s`
	].join( '\n' ) );

}
