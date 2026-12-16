import { packGlb, lookSettings } from './CharacterPack.js';
import { captureSettings } from './Settings.js';
import { eyeMapSet } from './EyeMaps.js';
import { blinkMapSet } from './AnimatedMaps.js';
import { headMapsForPack } from './HeadMaps.js';

/**
 * The loaded character as one file (CharacterPack.js): its .glb (as loaded, e.g. the KTX2 version),
 * the strand grooms it wears, the Unreal eye / blink maps it uses and its current look.
 * Files are named by role (`<set>_Iris_BC.jpg`, …), not by URL: a build serves them under hashed
 * names the viewer couldn't match. `notes` (an array) collects what the user should know (e.g. a face
 * map that could not be compressed).
 */
export async function exportCharacterFile( viewer, { name, notes = [] } ) {

	const ch = viewer.character;
	const blobOf = async ( source, what ) => {

		if ( typeof source !== 'string' ) return source;
		const res = await fetch( source ).catch( () => {

			throw new Error( `${what} could not be read. Is the dev server still running?` );

		} );
		if ( ! res.ok ) throw new Error( `${what}: HTTP ${res.status}` );
		return res.blob();

	};

	// the maps the character uses: its pack's own, or the library set matched by name
	const packed = ( folder ) => {

		const list = ch.pack?.files.filter( ( f ) => f.folder === folder ).map( ( f ) => [ f.name, f.file ] );
		return list?.length ? list : null;

	};

	const files = [];
	const add = async ( folder, fileName, source ) => {

		const data = await ( await blobOf( source, fileName ) ).arrayBuffer();
		files.push( { path: `${folder}/${fileName}.${imageExtension( data )}`, data } );

	};

	const eyes = viewer.eyeMaps ? eyeMapSet( name, packed( 'Eyes' ) ) : null;
	if ( eyes ) {

		const roles = { iris: 'Iris_BC', irisNormal: 'Iris_N', sclera: 'Sclera_BC', scleraNormal: 'Sclera_N' };
		for ( const [ key, role ] of Object.entries( roles ) ) if ( eyes.urls[ key ] ) await add( 'Eyes', `${eyes.name}_${role}`, eyes.urls[ key ] );

	}

	// no teeth maps: every character uses the common set, which ships with the viewer (TeethMaps.js)

	const blink = viewer.blinkMaps ? blinkMapSet( name, packed( 'Face' ) ) : null;
	if ( blink ) {

		await add( 'Face', `${blink.name}_Blink_CM1`, blink.url );
		await add( 'Face', 'Blink_Mask', blink.mask );

	}

	// the grooms it wears (a hidden one stays out: the look says it is off). A layer keeps its last
	// groom as `current` on a character without one, so only a drawn groom (mesh) counts.
	const look = lookSettings( captureSettings( viewer ) );
	const hair = viewer.hair;
	for ( const layer of [ hair, ...hair.facialLayers ] ) {

		const worn = layer.current && layer.mesh;
		if ( worn && layer.enabled ) files.push( { path: `Hair/${layer.current.fileName}`, data: await layer._fetch( layer.current ) } );
		const section = layer.kind === 'lashes' ? 'lashStrands' : layer.kind; // `lashes` is the card material
		if ( ! worn && look[ section ] ) look[ section ].groom = null;

	}

	// face maps swapped in at runtime (Look > Head maps): the .glb as loaded still has the originals.
	// They go in compressed (KTX2) when the dev server can encode them.
	const head = await headMapsForPack( ch._headMaps?.root === ch.root ? ch._headMaps : null, { compress: ( kind, file ) => compressHeadMap( kind, file, notes ) } );
	if ( head ) {

		files.push( ...head.files );
		look.headMaps = head.settings;

	}

	// the bytes the viewer loaded, not its URL again: the dev server may have stopped since, or an opened
	// file changed on disk, and either fails the fetch ("Failed to fetch")
	return packGlb( await ch.source.arrayBuffer(), { name, files, settings: look } );

}

// the dev server's KTX2 encoder (vite.config.js /__ktx2), once per image: a re-export reuses it
const compressed = new WeakMap();

/** A head map as a .ktx2 File, or null (no dev server, no `ktx`): the export then keeps the image. */
function compressHeadMap( kind, file, notes ) {

	if ( ! import.meta.env.DEV ) {

		notes.push( 'face maps kept uncompressed (compressing needs the dev server)' );
		return null;

	}

	if ( ! compressed.has( file ) ) {

		compressed.set( file, ( async () => {

			const res = await fetch( `/__ktx2?kind=${kind}`, { method: 'POST', body: file } );
			if ( ! res.ok ) throw new Error( ( await res.json().catch( () => null ) )?.error ?? `HTTP ${res.status}` );
			return new File( [ await res.blob() ], file.name.replace( /\.\w+$/, '' ) + '.ktx2', { type: 'image/ktx2' } );

		} )() );

	}

	return compressed.get( file ).catch( ( e ) => {

		compressed.delete( file );
		console.warn( `Compressing ${file.name} failed, exporting it as it is:`, e );
		notes.push( `${file.name} kept uncompressed (${e.message})` );
		return null;

	} );

}

/**
 * A map's file extension from its bytes: the loaders pick the decoder by extension (KTX2Loader for
 * .ktx2), and a served file's MIME type can't be trusted for it (a .ktx2 often comes as
 * application/octet-stream).
 */
function imageExtension( data ) {

	const b = new Uint8Array( data, 0, Math.min( 12, data.byteLength ) );
	const is = ( ...bytes ) => bytes.every( ( v, i ) => b[ i ] === v );
	if ( is( 0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB ) ) return 'ktx2'; // «KTX 20»
	if ( is( 0x89, 0x50, 0x4E, 0x47 ) ) return 'png';
	if ( is( 0x52, 0x49, 0x46, 0x46 ) && String.fromCharCode( ...b.subarray( 8, 12 ) ) === 'WEBP' ) return 'webp';
	return 'jpg';

}
