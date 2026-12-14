#!/usr/bin/env node
/**
 * Phase 2 of claude/PLAN_ALL_CHARACTERS.md: the head, eye and blink maps of every matched character
 * (Settings/characters.match.json, from scripts/match-character.mjs), from Unreal into the source GLB.
 *
 *   node scripts/prepare-maps.mjs list    [--build Y:/MH_Build] [--only A,B]   -> <build>/export.txt
 *   (Unreal) ue_export_textures.py -TexList=<build>/export.txt -TexOut=<build>/export -TexFormat=png
 *   node scripts/prepare-maps.mjs convert [--build …] [--only …]   <build>/export -> <build>/maps, Models/Eyes, Models/Face
 *   node scripts/prepare-maps.mjs strip   [--build …] [--only …]   library GLB + maps -> <build>/Source/<C>_Groom.glb
 *
 * list: per character the head maps the match file swaps (base colour, normal, SRMF; the BP's
 * texture, except FACE_OVERRIDES) and the blink colour delta (T_Face_Basecolor_Animated_CM1) when
 * Models/Face has none yet, and the four eye maps when Models/Eyes has none yet (Face/Baked
 * T_Eye{Iris,Sclera}L_{BC,N}: also for the BPs with Unreal's refractive eye, the user's decision).
 * Lines are `<asset> <C>__<role>`. Files already in <build>/export are left out (re-run after a crash).
 *
 * convert (sharp):
 *   head base colour  -> maps/<C>_T_Head_BC.jpg  sRGB, alpha dropped, capped at 4096²
 *   head normal       -> maps/<C>_T_Head_N.png   capped at 4096², green flipped when the map is DirectX
 *                        (Unreal's convention; measured like HeadMaps.normalMapConvention, logged)
 *   head SRMF         -> maps/<C>_T_Head_SRM.jpg R specular, G roughness, B 0 (A, the fuzz mask, dropped), ≤ 4096²
 *   eye maps          -> Models/Eyes/<C>_{Iris,Sclera}_{BC,N}.jpg 1024² (normals stay DirectX: the eye shader expects it)
 *   blink delta       -> Models/Face/<C>_Blink_CM1.jpg 512², kept linear (0.5 = no change)
 *
 * strip: scripts/strip-glb.mjs with the match file's --keep / --drop-material (hair and lash cards
 * go) and the head maps (--image for base colour and normal, --srm for SRMF), then checks the
 * result: no card or lash material or image left; head, eyes, teeth and eye occlusion still there.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import sharp from 'sharp';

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
const MATCH = opt( '--match', 'Settings/characters.match.json' );
const MANIFEST = opt( '--manifest', 'Settings/characters.manifest.json' );
const LIBRARY = opt( '--library', 'O:/Projects/MH2Web/viewer/public' );
const MODE = args[ 0 ];

const EXPORT = path.join( BUILD, 'export' );
const MAPS = path.join( BUILD, 'maps' );
const SOURCE = path.join( BUILD, 'Source' );
const EYES = 'Models/Eyes', FACE = 'Models/Face';
const CAP = 4096;

// the BP samples a low-detail bake; the user chose the folder's full one (2026-12-10)
const FACE_OVERRIDES = {
	Concierge_M: { baseColor: '/Game/Metahumans/Concierge_M/Face/Baked/T_Head_BC' },
	Gladiator_F: { baseColor: '/Game/Metahumans/Gladiator_F/Face/Baked/T_Head_BC' }
};

const EYE_MAPS = { Iris_BC: 'T_EyeIrisL_BC', Iris_N: 'T_EyeIrisL_N', Sclera_BC: 'T_EyeScleraL_BC', Sclera_N: 'T_EyeScleraL_N' };

const match = JSON.parse( fs.readFileSync( MATCH, 'utf8' ) );
const manifest = JSON.parse( fs.readFileSync( MANIFEST, 'utf8' ) );
// made by hand from the MHC project: left alone unless the user asks (the plan's constraints)
const LEAVE_ALONE = [ 'Pia', 'Stephane', 'Chinese_F_V1' ];

const characters = Object.keys( match ).filter( ( c ) => match[ c ].status === 'ok' && ! LEAVE_ALONE.includes( c ) && ( ! ONLY.length || ONLY.includes( c ) ) );

// role (match file) -> what the converted map is called
const HEAD = { baseColor: 'BC', normal: 'N', srmf: 'SRM' };

function headMaps( c ) {

	const out = {};
	for ( const [ image, { role, ue } ] of Object.entries( match[ c ].strip.images ) ) {

		if ( ! HEAD[ role ] ) throw new Error( `${c}: head role ${role} has no conversion` );
		out[ role ] = { image, ue: FACE_OVERRIDES[ c ]?.[ role ] ?? ue };

	}

	return out;

}

// ---- list

function list() {

	const lines = [];
	const have = new Set( fs.existsSync( EXPORT ) ? fs.readdirSync( EXPORT ).map( ( f ) => f.replace( /\.\w+$/, '' ) ) : [] );
	const add = ( asset, name ) => {

		if ( ! have.has( name ) ) lines.push( `${asset} ${name}` );

	};

	for ( const c of characters ) {

		for ( const [ role, { ue } ] of Object.entries( headMaps( c ) ) ) add( ue, `${c}__${role}` );
		const e = manifest[ c ];
		if ( e.blinkCM1 && ! fs.existsSync( `${FACE}/${c}_Blink_CM1.jpg` ) ) add( e.blinkCM1, `${c}__blink` );
		for ( const [ name, asset ] of Object.entries( EYE_MAPS ) ) {

			if ( ! fs.existsSync( `${EYES}/${c}_${name}.jpg` ) ) add( `/Game/Metahumans/${c}/Face/Baked/${asset}`, `${c}__eye_${name}` );

		}

	}

	fs.mkdirSync( BUILD, { recursive: true } );
	fs.writeFileSync( path.join( BUILD, 'export.txt' ), lines.join( '\n' ) + '\n' );
	console.log( `${lines.length} textures to export (${characters.length} characters) -> ${path.join( BUILD, 'export.txt' )}` );

}

// ---- convert

function exported( c, role ) {

	const f = fs.readdirSync( EXPORT ).find( ( x ) => x.replace( /\.\w+$/, '' ) === `${c}__${role}` );
	return f ? path.join( EXPORT, f ) : null;

}

const capped = ( img, meta, size = CAP ) => ( meta.width > size || meta.height > size ) ? img.resize( Math.min( size, meta.width ), Math.min( size, meta.height ), { kernel: 'lanczos3' } ) : img;

// HeadMaps.normalMapConvention: curl of the XY field; > 0.1 DirectX, < -0.1 OpenGL
async function normalConvention( file ) {

	const S = 512;
	const d = await sharp( file ).resize( S, S, { fit: 'fill' } ).removeAlpha().raw().toBuffer();
	let sxy = 0, sxx = 0, syy = 0;
	for ( let y = 1; y < S - 1; y ++ ) {

		for ( let x = 1; x < S - 1; x ++ ) {

			const i = ( y * S + x ) * 3;
			const ry = d[ i + S * 3 ] - d[ i - S * 3 ];
			const gx = d[ i + 4 ] - d[ i - 2 ];
			sxy += ry * gx;
			sxx += ry * ry;
			syy += gx * gx;

		}

	}

	const corr = sxy / Math.sqrt( sxx * syy + 1e-9 );
	return { corr, convention: corr > 0.1 ? 'directx' : corr < - 0.1 ? 'opengl' : null };

}

async function convertOne( c, report ) {

	const r = report[ c ] = {};
	fs.mkdirSync( MAPS, { recursive: true } );
	for ( const role of Object.keys( headMaps( c ) ) ) {

		const src = exported( c, role );
		if ( ! src ) throw new Error( `${c}: ${role} not exported` );
		const meta = await sharp( src ).metadata();
		const out = path.join( MAPS, `${c}_T_Head_${HEAD[ role ]}.${role === 'normal' ? 'png' : 'jpg'}` );
		r[ role ] = `${meta.width}x${meta.height}`;
		// alpha goes before the resize: sharp resamples premultiplied, so where the SRMF's alpha (the fuzz
		// mask) is 0 (lips, eyelids) R and G came out 0, and blocky where it was small
		let img = sharp( src );
		if ( meta.hasAlpha ) {

			const { data, info } = await img.removeAlpha().raw().toBuffer( { resolveWithObject: true } );
			img = sharp( data, { raw: { width: info.width, height: info.height, channels: info.channels } } );

		}

		img = capped( img, meta );
		if ( role === 'baseColor' ) {

			await img.removeAlpha().toColourspace( 'srgb' ).jpeg( { quality: 95, chromaSubsampling: '4:4:4' } ).toFile( out );

		} else if ( role === 'normal' ) {

			const { corr, convention } = await normalConvention( src );
			r.normalConvention = `${convention ?? 'undecided'} (${corr.toFixed( 2 )})`;
			const flip = convention !== 'opengl'; // undecided: Unreal's DirectX
			const { data, info } = await img.removeAlpha().toColourspace( 'srgb' ).raw().toBuffer( { resolveWithObject: true } );
			if ( flip ) for ( let i = 1; i < data.length; i += info.channels ) data[ i ] = 255 - data[ i ];
			r.flipGreen = flip;
			await sharp( data, { raw: { width: info.width, height: info.height, channels: info.channels } } ).png( { compressionLevel: 6 } ).toFile( out );

		} else {

			const { data, info } = await img.removeAlpha().toColourspace( 'srgb' ).raw().toBuffer( { resolveWithObject: true } );
			for ( let i = 2; i < data.length; i += info.channels ) data[ i ] = 0;
			await sharp( data, { raw: { width: info.width, height: info.height, channels: info.channels } } ).jpeg( { quality: 95, chromaSubsampling: '4:4:4' } ).toFile( out );

		}

	}

	for ( const name of Object.keys( EYE_MAPS ) ) {

		const src = exported( c, `eye_${name}` );
		if ( ! src ) continue;
		await sharp( src ).resize( 1024, 1024, { kernel: 'lanczos3' } ).removeAlpha().toColourspace( 'srgb' ).jpeg( { quality: 95, chromaSubsampling: '4:4:4' } ).toFile( `${EYES}/${c}_${name}.jpg` );
		r.eyes = 'exported';

	}

	const blink = exported( c, 'blink' );
	if ( blink ) {

		// a colour delta: the values are data, written as they are (no colour management)
		const meta = await sharp( blink ).metadata();
		const { data, info } = await sharp( blink ).removeAlpha().raw( { depth: 'uchar' } ).toBuffer( { resolveWithObject: true } );
		await sharp( data, { raw: { width: info.width, height: info.height, channels: info.channels } } ).jpeg( { quality: 95, chromaSubsampling: '4:4:4' } ).toFile( `${FACE}/${c}_Blink_CM1.jpg` );
		r.blink = `${meta.width}x${meta.height} ${meta.depth}`;

	}

}

// ---- strip

const CARD_IMAGE = /T_Hair_|Eyelashes|Coverage|Facial_/i;

function readJson( file ) {

	const b = fs.readFileSync( file );
	return JSON.parse( b.subarray( 20, 20 + b.readUInt32LE( 12 ) ).toString( 'utf8' ) );

}

function stripOne( c, report ) {

	const m = match[ c ];
	const out = path.join( SOURCE, `${c}_Groom.glb` );
	fs.mkdirSync( SOURCE, { recursive: true } );
	const a = [ 'scripts/strip-glb.mjs', path.join( LIBRARY, m.file ), out, '--keep', m.strip.keep.join( ',' ) ];
	if ( m.strip.dropMaterial.length ) a.push( '--drop-material', m.strip.dropMaterial.join( ',' ) );
	for ( const [ role, { image } ] of Object.entries( headMaps( c ) ) ) {

		const file = path.join( MAPS, `${c}_T_Head_${HEAD[ role ]}.${role === 'normal' ? 'png' : 'jpg'}` );
		if ( ! fs.existsSync( file ) ) throw new Error( `${c}: ${file} missing (convert first)` );
		a.push( role === 'srmf' ? '--srm' : '--image', `${image}=${file}` );

	}

	execFileSync( process.execPath, a, { stdio: 'pipe' } );

	// the checks of the plan's Phase 2, step 3
	const json = readJson( out );
	const problems = [];
	const materials = json.materials.map( ( x ) => x.name );
	const dropped = new Set( m.primitives.filter( ( p ) => p.role === 'hairCard' || p.role === 'lashes' ).map( ( p ) => p.material ) );
	for ( const name of materials ) if ( dropped.has( name ) ) problems.push( `card material ${name} left` );
	for ( const img of json.images ?? [] ) if ( CARD_IMAGE.test( img.name ?? '' ) ) problems.push( `card image ${img.name} left` );
	for ( const role of [ 'head', 'eyes', 'teeth', 'eyeOcclusion' ] ) {

		const want = m.primitives.filter( ( p ) => p.role === role ).map( ( p ) => p.material );
		if ( want.length && ! want.some( ( x ) => materials.includes( x ) ) ) problems.push( `${role} (${want.join( ', ' )}) missing` );
		if ( ! want.length ) problems.push( `no ${role} in the match` );

	}

	report[ c ] = { file: out, mb: + ( fs.statSync( out ).size / 1048576 ).toFixed( 1 ), images: json.images?.length ?? 0, problems };

}

// ---- main

const report = {};
const t0 = Date.now();
if ( MODE === 'list' ) list();
else if ( MODE === 'convert' || MODE === 'strip' ) {

	let failed = 0;
	for ( const c of characters ) {

		const t = Date.now();
		try {

			if ( MODE === 'convert' ) await convertOne( c, report );
			else stripOne( c, report );

		} catch ( e ) {

			report[ c ] = { error: e.message.split( '\n' )[ 0 ] };
			failed ++;

		}

		const r = report[ c ];
		console.log( `${r.error || r.problems?.length ? '!!' : '  '} ${c.padEnd( 17 )} ${( ( Date.now() - t ) / 1000 ).toFixed( 1 ).padStart( 5 )} s  ${JSON.stringify( r )}` );

	}

	fs.mkdirSync( BUILD, { recursive: true } );
	fs.writeFileSync( path.join( BUILD, `${MODE}.report.json` ), JSON.stringify( report, null, 1 ) + '\n' );
	console.log( `\n${characters.length - failed} of ${characters.length} done in ${( ( Date.now() - t0 ) / 1000 ).toFixed( 0 )} s` );

} else {

	console.error( 'usage: node scripts/prepare-maps.mjs list | convert | strip [--build Y:/MH_Build] [--only A,B]' );
	process.exit( 1 );

}
