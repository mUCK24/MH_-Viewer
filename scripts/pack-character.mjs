#!/usr/bin/env node
/**
 * Packs a character into one .glb (src/viewer/CharacterPack.js): the model, its strand grooms, its
 * Unreal eye / blink maps and its look, so it can be sent as a single file and opened in the
 * viewer like any .glb. The viewer's panel does the same for the loaded character with its current
 * look (Model > Export character file); this script is for packing several at once.
 *
 *   node scripts/pack-character.mjs <in.glb> <out.glb> [--name "Kioko Groom"] [--settings Settings/Default.json] [--hair <file.hair> … | --hair-dir <dir>]
 *
 * By default it takes every groom in Hair/ (or --hair-dir) whose target is this model (the name the
 * .hair file stores, as the viewer matches it), the eye / blink maps in Models/Eyes, Face whose
 * character name starts the model's file name (longest match, as the viewer does; a map's .ktx2,
 * scripts/ktx2-maps.mjs, instead of its image when there is one), and the look
 * (skin, eyes, cloth, teeth, lashes, grooms) from the settings file. Run it last: rewriting the glTF
 * afterwards (scripts/ktx2-textures.mjs, gltf-transform) drops the pack.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { packGlb, lookSettings } from '../src/viewer/CharacterPack.js';

const root = path.resolve( path.dirname( fileURLToPath( import.meta.url ) ), '..' );
const args = process.argv.slice( 2 );
const option = ( name, fallback ) => args.includes( name ) ? args[ args.indexOf( name ) + 1 ] : fallback;
const many = ( name ) => args.flatMap( ( a, i ) => a === name && args[ i + 1 ] ? [ args[ i + 1 ] ] : [] );
const [ input, output ] = args.filter( ( a, i ) => ! a.startsWith( '--' ) && ! args[ i - 1 ]?.startsWith( '--' ) );
if ( ! input || ! output ) {

	console.error( 'usage: node scripts/pack-character.mjs <in.glb> <out.glb> [--name "Kioko Groom"] [--settings Settings/Default.json] [--hair <file.hair> …]' );
	process.exit( 1 );

}

const base = path.basename( input ).replace( /\.glb$/i, '' );
const name = option( '--name', base.replace( /[_-]+/g, ' ' ) );
const norm = ( s ) => String( s ?? '' ).toLowerCase().replace( /[^a-z0-9]/g, '' );
const model = norm( base );

// ---- grooms (same matching and kinds as HairStrands.js)
// look sections: a lash groom's is `lashStrands` (`lashes` is the card material's)
const kindOf = ( n ) => /mustache|moustache/i.test( n ) ? 'mustache' : /beard|goatee|stubble|sideburn/i.test( n ) ? 'beard' : /lash/i.test( n ) ? 'lashStrands' : /brow/i.test( n ) ? 'brows' : 'hair';
const target = ( file ) => {

	const b = fs.readFileSync( file );
	return b.subarray( 52, 52 + b.readUInt32LE( 48 ) ).toString();

};

const hairDir = option( '--hair-dir', path.join( root, 'Hair' ) );
let grooms = many( '--hair' );
if ( grooms.length === 0 ) {

	grooms = fs.readdirSync( hairDir ).filter( ( f ) => /\.hair$/i.test( f ) && ! /procedural/i.test( f ) ).map( ( f ) => path.join( hairDir, f ) )
		.filter( ( f ) => {

			const t = norm( target( f ) );
			return t === model || t + 'head' === model;

		} );

}

// ---- Unreal maps: the set whose character name starts the model's name, longest first
const SETS = {
	Eyes: /^(.+)_(iris|sclera)_(bc|n)\.\w+$/i,
	Face: /^(.+)_blink_cm1\.\w+$/i
};

const maps = [];
for ( const [ folder, pattern ] of Object.entries( SETS ) ) {

	const dir = path.join( root, 'Models', folder );
	if ( ! fs.existsSync( dir ) ) continue;
	const all = fs.readdirSync( dir );
	const owners = [ ...new Set( all.map( ( f ) => f.match( pattern )?.[ 1 ] ).filter( Boolean ) ) ]
		.filter( ( owner ) => model.startsWith( norm( owner ) ) ).sort( ( a, b ) => b.length - a.length );
	if ( ! owners.length ) continue;
	let set = all.filter( ( f ) => f.match( pattern )?.[ 1 ] === owners[ 0 ] );
	if ( folder === 'Face' ) set.push( ...all.filter( ( f ) => /^blink_mask\.\w+$/i.test( f ) ) );
	// a map's .ktx2, not its image (the source) when both are there
	set = set.filter( ( f ) => /\.ktx2$/i.test( f ) || ! all.includes( f.replace( /\.\w+$/, '.ktx2' ) ) );
	for ( const f of set ) maps.push( { path: `${folder}/${f}`, file: path.join( dir, f ) } );

}

// ---- look: the settings file's character sections, wearing the packed grooms
const settingsFile = option( '--settings', path.join( root, 'Settings', 'Default.json' ) );
const look = fs.existsSync( settingsFile ) ? lookSettings( JSON.parse( fs.readFileSync( settingsFile, 'utf8' ) ) ) : {};
for ( const kind of [ 'hair', 'brows', 'lashStrands', 'beard', 'mustache' ] ) {

	const groom = grooms.find( ( f ) => kindOf( path.basename( f ) ) === kind );
	if ( groom ) look[ kind ] = { ...look[ kind ], groom: path.basename( groom ).replace( /\.hair$/i, '' ).replace( /[_-]+/g, ' ' ) };

}

const files = [
	...grooms.map( ( f ) => ( { path: `Hair/${path.basename( f )}`, data: fs.readFileSync( f ) } ) ),
	...maps.map( ( m ) => ( { path: m.path, data: fs.readFileSync( m.file ) } ) )
];
const out = packGlb( fs.readFileSync( input ), { name, files, settings: look } );
fs.writeFileSync( output, out );

const mb = ( n ) => ( n / 1048576 ).toFixed( 1 );
for ( const f of files ) console.log( `  ${f.path} ${mb( f.data.byteLength )} MB` );
console.log( `${output}: "${name}", ${files.length} files, ${mb( fs.statSync( input ).size )} -> ${mb( out.byteLength )} MB (look from ${path.relative( root, settingsFile )})` );
