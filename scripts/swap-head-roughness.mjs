#!/usr/bin/env node
/**
 * Puts each built character's head SRM map from <build>/maps back into its GLBs, without rebuilding
 * them: the image of the head material (extras packedSpecular "r") gets
 *   <build>/Source/<C>_Groom.glb   the JPEG itself (as `prepare-maps.mjs strip --srm` puts it there)
 *   <build>/KTX2/<C>_Groom.glb     its KTX2, encoded like ktx2-textures.mjs (2048², UASTC λ1), and the
 *                                  texture's skinMeans recomputed (from the Source GLB's head albedo)
 * Everything else in the files stays as it is (the body-skin match, the dropped teeth images).
 * Then run `prepare-pack.mjs pack` and `check` to publish.
 *
 *   node scripts/swap-head-roughness.mjs [--build Y:/MH_Build] [--only A,B] [--jobs 4]
 *
 * Written for the SRM maps that `prepare-maps.mjs convert` had resampled premultiplied by the SRMF's
 * alpha (claude/NOTES.md): rerun convert, then this.
 */
import fs from 'fs';
import path from 'path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { encodeKtx2, findKtx } from './ktx2-encode.mjs';
import { skinMeans } from './lib/skin-means.mjs';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	return i < 0 ? def : args[ i + 1 ];

};

const BUILD = opt( '--build', 'Y:/MH_Build' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const JOBS = parseInt( opt( '--jobs', '4' ) );
const ROUGH_SIZE = 2048, ROUGH_RDO = 1; // prepare-pack.mjs ktx2 -> ktx2-textures.mjs defaults
const KTX = findKtx();

const SOURCE = path.join( BUILD, 'Source' ), KTX2 = path.join( BUILD, 'KTX2' ), MAPS = path.join( BUILD, 'maps' );
const io = new NodeIO().registerExtensions( ALL_EXTENSIONS );

const characters = fs.readdirSync( SOURCE ).filter( ( f ) => f.endsWith( '_Groom.glb' ) ).map( ( f ) => f.replace( /_Groom\.glb$/, '' ) )
	.filter( ( c ) => ! ONLY.length || ONLY.includes( c ) );

/** The head materials' roughness textures (the packed SRM ones). */
const headRoughness = ( doc ) => doc.getRoot().listMaterials()
	.filter( ( m ) => m.getExtras()?.packedSpecular === 'r' && m.getMetallicRoughnessTexture() )
	.map( ( m ) => ( { material: m, rough: m.getMetallicRoughnessTexture(), albedo: m.getBaseColorTexture() } ) );

// written next to the file, then renamed over it: a failure never leaves half a GLB
async function writeOver( file, doc ) {

	// writeBinary: io.write picks the format by extension, and '.tmp' would make it a .gltf + .bin
	const tmp = file + '.tmp';
	fs.writeFileSync( tmp, await io.writeBinary( doc ) );
	fs.renameSync( tmp, file );

}

async function swap( c ) {

	const map = path.join( MAPS, `${c}_T_Head_SRM.jpg` );
	const srcFile = path.join( SOURCE, `${c}_Groom.glb` ), ktxFile = path.join( KTX2, `${c}_Groom.glb` );
	if ( ! fs.existsSync( map ) ) return { skipped: 'no SRM map (no SRMF in its BP)' };
	if ( ! fs.existsSync( ktxFile ) ) return { error: `no ${ktxFile}` };

	const t = Date.now();
	const jpg = fs.readFileSync( map );

	// Source GLB
	const src = await io.read( srcFile );
	const heads = headRoughness( src );
	if ( heads.length === 0 ) return { skipped: 'no packedSpecular head material' };
	const names = new Set( heads.map( ( h ) => h.rough.getName() ) );
	const albedo = heads[ 0 ].albedo?.getImage();
	for ( const { rough } of heads ) rough.setImage( new Uint8Array( jpg ) ).setMimeType( 'image/jpeg' );
	await writeOver( srcFile, src );

	// KTX2 GLB
	const means = ( await skinMeans( jpg, albedo ) ).map( ( v ) => + v.toFixed( 5 ) );
	const { data } = await encodeKtx2( jpg, { kind: 'data', maxSize: ROUGH_SIZE, roughRdo: ROUGH_RDO, ktx: KTX } );
	const ktx = await io.read( ktxFile );
	const targets = headRoughness( ktx ).filter( ( h ) => names.has( h.rough.getName() ) );
	if ( targets.length === 0 ) return { error: `KTX2 GLB has no head roughness texture named ${[ ...names ].join( ', ' )}` };
	const before = targets[ 0 ].rough.getExtras()?.skinMeans;
	for ( const { rough } of targets ) rough.setImage( new Uint8Array( data ) ).setMimeType( 'image/ktx2' ).setExtras( { ...rough.getExtras(), skinMeans: means } );
	await writeOver( ktxFile, ktx );

	return { s: + ( ( Date.now() - t ) / 1000 ).toFixed( 1 ), mb: + ( data.length / 1048576 ).toFixed( 1 ), meansBefore: before, meansAfter: means };

}

const t0 = Date.now();
const report = {};
let next = 0, failed = 0;
await Promise.all( Array.from( { length: JOBS }, async () => {

	while ( next < characters.length ) {

		const c = characters[ next ++ ];
		try {

			report[ c ] = await swap( c );

		} catch ( e ) {

			report[ c ] = { error: e.message.split( '\n' )[ 0 ] };

		}

		if ( report[ c ].error ) failed ++;
		console.log( `${report[ c ].error ? '!!' : '  '} ${c.padEnd( 17 )} ${JSON.stringify( report[ c ] )}` );

	}

} ) );

fs.writeFileSync( path.join( BUILD, 'swap-roughness.report.json' ), JSON.stringify( report, null, '\t' ) );
console.log( `\n${characters.length} characters, ${failed} failed, in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s` );
if ( failed ) process.exitCode = 1;
