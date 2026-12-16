#!/usr/bin/env node
/**
 * Phase 3 of claude/PLAN_ALL_CHARACTERS.md: every visible groom of every built character's BP
 * (Settings/characters.manifest.json), from Unreal to a .hair fitted on the character's source GLB.
 *
 *   node scripts/prepare-grooms.mjs list    [--build Y:/MH_Build] [--only A,B]   -> <build>/grooms.txt
 *   (Unreal) ue_dump_groom.py -GroomDumpList=<build>/grooms.txt -GroomDumpOut=<build>/grooms
 *   node scripts/prepare-grooms.mjs convert [--build …] [--only …] [--jobs 4]
 *        <build>/grooms/<C>__<asset>.ucurves -> <build>/Hair/<name>_<C>.hair (pack every file there, not parts/)
 *
 * Only characters with a source GLB (<build>/Source/<C>_Groom.glb, scripts/prepare-maps.mjs). The
 * BP's grooms are its own (each character's Grooms folder), so they convert with --align-only (kept
 * as authored; see convert below for the exceptions) against that GLB, whose file name becomes the target (<C>_Groom). The file name
 * carries the layer's word, as the viewer routes a groom by name (HairStrands.js kindOf): a scalp
 * groom with a facial word in its name loses it (Viking's Hair_S_BaldingStubble -> Hair_S_Balding),
 * a facial groom without one gets it prefixed. A head material not called Head / Head.NNN is
 * passed with --head-material.
 *
 * convert measures each groom as authored (--align-only): the median distance of its roots to this
 * head's skin (the done characters: 0.1–0.5 mm). Over 2 mm, when the full fit moves the roots by at
 * most 10 mm (the library GLB's head differs a little from Unreal's), it is converted with the full
 * fit (scale, shift, roots snapped onto the skin). When the fit would move them further, the groom
 * was made on another head and Unreal's binding warps it onto this one, which a rigid fit can't redo
 * (it slid the Saudi women's hair over their faces): it stays as authored and is flagged. Except a
 * groom nowhere near the head (median over 50 mm) that a scale and shift land within 4 mm of the
 * skin: made on a differently sized head, it is fitted (first check its binding for a source mesh: BOUND).
 *
 * BOUND: grooms whose Unreal binding has a Source Skeletal Mesh, i.e. made on another head and moved onto
 * this one. bind-groom.mjs does that first, from the two meshes ue_dump_mesh.py wrote to <build>/heads.
 *
 * PLAITED: grooms with long plaits, which a strand's usual 24 points flatten: dumped with more, then split.
 *
 * MOVED: a hair group that Unreal shows somewhere else than its groom has it.
 *
 * BORROWED: characters whose BP has an empty Hair component, but whose library hair cards are another
 * character's groom (same card mesh). Their hair is that groom, moved to their head (transfer-groom.mjs).
 *
 * The viewer draws one groom per layer, so several grooms of one kind (Gladiator_F's Main_Hair and
 * Back_Hair) are converted to <build>/Hair/parts and merged into one <build>/Hair file.
 */
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { mergeHair } from './lib/hairfile.mjs';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const BUILD = opt( '--build', 'Y:/MH_Build' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const JOBS = parseInt( opt( '--jobs', '4' ) );
const MATCH = opt( '--match', 'Settings/characters.match.json' );
const MANIFEST = opt( '--manifest', 'Settings/characters.manifest.json' );
const MODE = args[ 0 ];
const MAX_AUTHORED = 2; // mm: median root-to-skin distance of a groom kept as authored
const MAX_FIT_MOVE = 10; // mm: the most the fit may move the roots (else the groom stays as authored, flagged)…
const FAR = 50, MAX_FAR_FIT = 4; // mm: …unless it is nowhere near the head and the fit lands it on the skin

// the grooms whose binding has a source mesh (claude/GROOM_PIPELINE.md, "Grooms bound from another head")
// and that binding's two meshes, <build>/heads/<name>_{src,dst}.tri
const BOUND = {
	CineFemale01: { Hair: 'CineFemale01' },
	CineMale03: { Art: 'CineMale03' },
	Gladiator_F: { Back_Hair: 'Gladiator_F__Back_Hair', Main_Hair: 'Gladiator_F__Main_Hair' }
};

// grooms with long plaits that a strand's usual 24 points flatten: dumped with many more, then cut into
// shorter strands (groom2hair.mjs --split), with the group widths the GroomAsset sets
const PLAITED = {
	FactoryWorker_F: { Hair_S_Cornrows: { dump: 320, points: 16, split: 0.35, widths: '0:0.01,1:0.01' } }
};

// Pilot_F_2's NPC BP wears her high ponytail groom twice: `Hair`, and `Tail` pinned to the head bone 4.2 cm
// lower and 1.3 cm further back, so the ponytail (group 1) hangs out under her hat instead of through it.
// One copy here: the scalp hair of the first, the ponytail at the height of the second but 2 cm further forward,
// so that its base sits in the hair (the second copy's own scalp hair closes that gap in Unreal). cm, Unreal axes
const MOVED = {
	Pilot_F_2: { Hair_L_HighPonytail: '1:0,0.7,-4.18' }
};

// the donor with the same hairstyle whose head is closest (claude/PLAN_ALL_CHARACTERS.md, "Borrowed hair")
const BORROWED = {
	Busdriver_F: { from: 'Concierge_F', groom: 'Hair_M_BobStraight' },
	Formal_F3: { from: 'Formal_OW_F1', groom: 'Hair_M_BobStraight' },
	Indian_F_2: { from: 'Indian_F_1', groom: 'Hair_S_LowPonytail' },
	Nurse_F: { from: 'Deliverydriver_F', groom: 'Hair_S_LowPonytail' },
	Paramedic_F: { from: 'Doctor_F', groom: 'Hair_S_LowPonytail' }
};

const SOURCE = path.join( BUILD, 'Source' );
const CURVES = path.join( BUILD, 'grooms' );
const HAIR = path.join( BUILD, 'Hair' );

const match = JSON.parse( fs.readFileSync( MATCH, 'utf8' ) );
const manifest = JSON.parse( fs.readFileSync( MANIFEST, 'utf8' ) );
const characters = Object.keys( match ).filter( ( c ) => fs.existsSync( path.join( SOURCE, `${c}_Groom.glb` ) ) && ( ! ONLY.length || ONLY.includes( c ) ) );

// the viewer's routing (HairStrands.js kindOf), and the word that routes to each layer
const FACIAL = { mustache: /mustache|moustache/i, beard: /beard|goatee|stubble|sideburn/i, lashes: /lash/i, brows: /brow/i };
const kindOf = ( n ) => Object.keys( FACIAL ).find( ( k ) => FACIAL[ k ].test( n ) ) ?? 'hair';
const WORD = { mustache: 'Mustache', beard: 'Beard', lashes: 'Eyelashes', brows: 'Eyebrows', hair: 'Hair' };

function hairName( asset, kind ) {

	let name = asset.split( '/' ).pop();
	if ( kindOf( name ) !== kind ) {

		if ( kind === 'hair' ) for ( const re of Object.values( FACIAL ) ) name = name.replace( new RegExp( `_?(${re.source})[a-z]*`, 'gi' ), '' );
		else name = `${WORD[ kind ]}_${name}`;

	}

	if ( kindOf( name ) !== kind ) throw new Error( `${asset}: no name routes it to the ${kind} layer` );
	return name;

}

function grooms( c ) {

	const visible = manifest[ c ].grooms.filter( ( g ) => g.visible && ! g.hiddenInGame && g.kind !== 'fuzz' );
	return visible.map( ( g ) => {

		// the viewer draws one groom per layer: several of one kind (Gladiator_F's Main_Hair and
		// Back_Hair) are converted to <build>/Hair/parts and merged into one file (see merges)
		const several = visible.filter( ( x ) => x.kind === g.kind ).length > 1;
		const base = g.asset.split( '/' ).pop();
		return { ...g, curves: path.join( CURVES, `${c}__${base}.ucurves` ), hair: path.join( several ? path.join( HAIR, 'parts' ) : HAIR, `${hairName( g.asset, g.kind )}_${c}.hair` ) };

	} );

}

/** One file per layer: { kind, out, parts } for each kind with several grooms. */
function merges( c ) {

	const list = grooms( c );
	return [ ...new Set( list.map( ( g ) => g.kind ) ) ].map( ( kind ) => list.filter( ( g ) => g.kind === kind ) ).filter( ( gs ) => gs.length > 1 ).map( ( gs ) => ( {
		kind: gs[ 0 ].kind, parts: gs.map( ( g ) => g.hair ),
		out: path.join( HAIR, `${gs.map( ( g ) => hairName( g.asset, g.kind ) ).join( '_' )}_${c}.hair` )
	} ) );

}

// ---- list

function list() {

	const lines = [];
	for ( const c of characters ) for ( const g of grooms( c ) ) if ( ! fs.existsSync( g.curves ) ) lines.push( `${g.asset} ${PLAITED[ c ]?.[ g.asset.split( '/' ).pop() ]?.dump ?? g.points} ${path.basename( g.curves, '.ucurves' )}` );
	fs.mkdirSync( BUILD, { recursive: true } );
	fs.writeFileSync( path.join( BUILD, 'grooms.txt' ), lines.join( '\n' ) + '\n' );
	console.log( `${lines.length} grooms to export (${characters.length} characters) -> ${path.join( BUILD, 'grooms.txt' )}` );

}

// ---- convert

function run( argv ) {

	return new Promise( ( resolve ) => execFile( process.execPath, argv, { maxBuffer: 1 << 24 }, ( e, out, err ) => resolve( { error: e, out: out + err } ) ) );

}

const num = ( re, out ) => + ( out.match( re )?.[ 1 ] ?? NaN );

async function convertOne( c, g ) {

	if ( ! fs.existsSync( g.curves ) ) return { error: 'not exported' };
	const head = match[ c ].head.material;
	const name = g.asset.split( '/' ).pop(), isBound = BOUND[ c ]?.[ name ] !== undefined, plaited = PLAITED[ c ]?.[ name ];
	let curves = g.curves;
	if ( isBound ) {

		curves = g.curves.replace( /\.ucurves$/, '.bound.ucurves' );
		const mesh = ( x ) => path.join( BUILD, 'heads', `${BOUND[ c ][ name ]}_${x}.tri` );
		const { error, out } = await run( [ 'scripts/bind-groom.mjs', g.curves, mesh( 'src' ), mesh( 'dst' ), '-o', curves ] );
		if ( error ) return { error: out.trim().split( '\n' ).pop() };

	}

	const a = [ 'scripts/groom2hair.mjs', curves, '--fit', path.join( SOURCE, `${c}_Groom.glb` ), '--points', String( plaited?.points ?? g.points ), '-o', g.hair ];
	if ( plaited ) a.push( '--split', String( plaited.split ), '--group-widths', plaited.widths );
	if ( MOVED[ c ]?.[ name ] ) a.push( '--move-group', MOVED[ c ][ name ] );
	if ( ! /^head(\.\d+)?$/i.test( head ) ) a.push( '--head-material', `^${head.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' )}$` );
	const t = Date.now();

	// as authored first (the BP's own groom): its roots should sit on this head's skin
	let { error, out } = await run( [ ...a, '--align-only' ] );
	if ( error ) return { error: out.trim().split( '\n' ).pop() };
	const r = { strands: num( /: (\d+) strands x/, out ), authored: num( /roots to skin median ([\d.]+) mm/, out ), authored90: num( /90 % within ([\d.]+) mm/, out ),
		fitMoves: num( /moving the roots ([\d.]+) mm/, out ), method: isBound ? 'bound' : 'as authored' };
	r.fitErr = Math.min( ...[ ...out.matchAll( /mean root distance ([\d.]+) mm/g ) ].map( ( m ) => + m[ 1 ] ) );

	// a little off the skin (the GLB's head differs a bit from Unreal's): fitted instead. Further off
	// (made on another head and warped onto this one by Unreal's binding): kept and flagged, as a rigid
	// fit can't redo the warp, unless it is nowhere near the head and a scale and shift land it on the skin
	const far = r.authored > FAR && r.fitErr <= MAX_FAR_FIT;
	if ( isBound ) { /* it sits where Unreal puts it */ } else if ( ! ( r.authored <= MAX_AUTHORED ) && ! ( r.fitMoves <= MAX_FIT_MOVE ) && ! far ) r.flag = 'off the head';
	else if ( ! ( r.authored <= MAX_AUTHORED ) ) {

		( { error, out } = await run( a ) );
		if ( error ) return { ...r, error: out.trim().split( '\n' ).pop() };
		r.method = 'fitted';
		r.scale = num( /fit: scale ([\d.]+)/, out );
		r.snapped = + ( num( /, (\d+)\/\d+ roots snapped/, out ) / r.strands ).toFixed( 3 );
		r.snapMm = num( /roots snapped \(mean ([\d.]+) mm\)/, out );
		if ( r.snapped < 0.8 || ( Math.abs( r.scale - 1 ) > 0.1 && ! far ) ) r.flag = 'fit';

	}

	r.mb = num( /, ([\d.]+) MB/, out );
	r.s = + ( ( Date.now() - t ) / 1000 ).toFixed( 1 );
	return r;

}

async function convert() {

	const jobs = [];
	for ( const c of characters ) for ( const g of grooms( c ) ) jobs.push( { c, g } );
	fs.mkdirSync( path.join( HAIR, 'parts' ), { recursive: true } );
	const report = {};
	const t0 = Date.now();
	let next = 0;
	await Promise.all( Array.from( { length: JOBS }, async () => {

		while ( next < jobs.length ) {

			const { c, g } = jobs[ next ++ ];
			const r = await convertOne( c, g );
			( report[ c ] ??= {} )[ path.basename( g.hair ) ] = { kind: g.kind, ...r };
			console.log( `${r.error || r.flag ? '!!' : '  '} ${c.padEnd( 17 )} ${path.basename( g.hair ).padEnd( 44 )} ${JSON.stringify( r )}` );

		}

	} ) );

	// after every donor is converted
	for ( const c of characters ) {

		const b = BORROWED[ c ];
		if ( ! b ) continue;
		const out = path.join( HAIR, `${b.groom}_${c}.hair` ), glb = ( x ) => path.join( SOURCE, `${x}_Groom.glb` );
		const { error, out: log } = await run( [ 'scripts/transfer-groom.mjs', path.join( HAIR, `${b.groom}_${b.from}.hair` ), glb( b.from ), glb( c ), '-o', out ] );
		const r = { kind: 'hair', method: `from ${b.from}`, ...( error ? { error: log.trim().split( '\n' ).pop() } : { strands: num( /: (\d+) strands x/, log ), moved: num( /roots moved ([\d.]+) mm/, log ), authored: num( /off the skin median ([\d.]+) mm/, log ), mb: num( /, ([\d.]+) MB/, log ) } ) };
		( report[ c ] ??= {} )[ path.basename( out ) ] = r;
		console.log( `${error ? '!!' : '  '} ${c.padEnd( 17 )} ${path.basename( out ).padEnd( 44 )} ${JSON.stringify( r )}` );

	}

	// one file per layer, and the plan's check: a lash groom per character (the cards are gone)
	for ( const c of characters ) {

		const notes = [];
		for ( const m of merges( c ) ) {

			if ( ! m.parts.every( ( f ) => fs.existsSync( f ) ) ) {

				notes.push( `${m.kind}: a part failed, ${path.basename( m.out )} not merged` );
				continue;

			}

			const w = mergeHair( m.parts, m.out );
			notes.push( `${m.parts.length} ${m.kind} grooms merged into ${path.basename( m.out )} (${w.count} strands, ${( w.bytes / 1048576 ).toFixed( 1 )} MB)` );

		}

		const kinds = Object.values( report[ c ] ?? {} ).filter( ( r ) => ! r.error ).map( ( r ) => r.kind );
		if ( ! kinds.includes( 'lashes' ) ) notes.push( 'no lash groom' );
		if ( notes.length ) ( report[ c ] ??= {} ).notes = notes;

	}

	// --only updates its characters and keeps the others'
	const reportFile = path.join( BUILD, 'grooms.report.json' );
	const before = ONLY.length && fs.existsSync( reportFile ) ? JSON.parse( fs.readFileSync( reportFile, 'utf8' ) ) : {};
	fs.writeFileSync( reportFile, JSON.stringify( { ...before, ...report }, null, 1 ) + '\n' );
	const all = Object.values( report ).flatMap( ( r ) => Object.entries( r ).filter( ( [ k ] ) => k !== 'notes' ).map( ( [ , v ] ) => v ) );
	console.log( `\n${all.filter( ( r ) => ! r.error ).length} of ${jobs.length + characters.filter( ( c ) => BORROWED[ c ] ).length} converted, ${all.filter( ( r ) => r.flag ).length} flagged, in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s` );
	for ( const [ c, r ] of Object.entries( report ) ) if ( r.notes ) console.log( `  ${c}: ${r.notes.join( '; ' )}` );

}

if ( MODE === 'list' ) list();
else if ( MODE === 'convert' ) await convert();
else {

	console.error( 'usage: node scripts/prepare-grooms.mjs list | convert [--build Y:/MH_Build] [--only A,B] [--jobs 4]' );
	process.exit( 1 );

}
