/**
 * A character in one file: the character's .glb with what the viewer otherwise finds by name in
 * other folders (its strand grooms from Hair/, Unreal's eye / blink maps from Models/Eyes, Face; no
 * teeth maps: every character uses the common set, TeethMaps.js, though an older file's Teeth/ set
 * still loads), head skin maps swapped in at runtime (Head/<kind>/<file>, HeadMaps.js; their state in
 * settings.headMaps) and its look (skin, eyes, teeth, lashes, cloth, grooms and their colour), stored in
 * the GLB's binary chunk under the MH3DV_character_pack extension:
 *
 *   "extensions": { "MH3DV_character_pack": {
 *     "version": 1, "name": "Kioko Groom",
 *     "files": [ { "path": "Hair/Hair_L_AfroCurly.hair", "bufferView": 41, "mimeType": "application/octet-stream" }, … ],
 *     "settings": { "skin": {…}, "hair": { "groom": "Hair L AfroCurly", … }, … }
 *   } }
 *
 * The extension is optional (extensionsUsed only): other glTF viewers show the character without
 * the extras. Packing appends the files after the existing binary data, so meshes and textures are
 * untouched (only glTF animations are dropped, see dropAnimations); re-packing a packed file replaces
 * its pack. Pack last: tools that rewrite the glTF
 * (gltf-transform, scripts/ktx2-textures.mjs) drop the extension. No three.js here: the Node script
 * (scripts/pack-character.mjs) shares it.
 */
export const PACK_EXTENSION = 'MH3DV_character_pack';

// the sections of a settings snapshot (Settings.js) that describe the character, not the scene
export const LOOK_SECTIONS = [ 'skin', 'eyes', 'cloth', 'teeth', 'lashes', 'hair', 'brows', 'lashStrands', 'beard', 'mustache' ];

const MAGIC = 0x46546C67, JSON_CHUNK = 0x4E4F534A, BIN_CHUNK = 0x004E4942;
const MIME = { hair: 'application/octet-stream', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', ktx2: 'image/ktx2' };

/** The character-look part of a settings snapshot (Settings.js captureSettings). */
export function lookSettings( snapshot ) {

	const look = { version: snapshot.version };
	for ( const k of LOOK_SECTIONS ) if ( snapshot[ k ] ) look[ k ] = snapshot[ k ];
	if ( snapshot.character?.skinNormalStrength !== undefined ) look.character = { skinNormalStrength: snapshot.character.skinNormalStrength };
	return look;

}

function readGlb( bytes ) {

	const dv = new DataView( bytes.buffer, bytes.byteOffset, bytes.byteLength );
	if ( dv.getUint32( 0, true ) !== MAGIC ) throw new Error( 'not a .glb file' );
	let json = null, bin = new Uint8Array( 0 );
	for ( let o = 12; o + 8 <= dv.byteLength; ) {

		const length = dv.getUint32( o, true ), type = dv.getUint32( o + 4, true );
		const chunk = bytes.subarray( o + 8, o + 8 + length );
		if ( type === JSON_CHUNK ) json = JSON.parse( new TextDecoder().decode( chunk ) );
		else if ( type === BIN_CHUNK ) bin = chunk;
		o += 8 + length;

	}

	if ( ! json ) throw new Error( 'the .glb has no JSON chunk' );
	return { json, bin };

}

/** Removes an earlier pack whose files sit at the end of the binary chunk (as packGlb writes them). */
function dropPack( json, bin ) {

	const pack = json.extensions?.[ PACK_EXTENSION ];
	if ( ! pack ) return bin;
	delete json.extensions[ PACK_EXTENSION ];
	if ( Object.keys( json.extensions ).length === 0 ) delete json.extensions;
	json.extensionsUsed = json.extensionsUsed?.filter( ( e ) => e !== PACK_EXTENSION );
	if ( json.extensionsUsed?.length === 0 ) delete json.extensionsUsed;

	const views = pack.files.map( ( f ) => f.bufferView ).sort( ( a, b ) => a - b );
	const first = views[ 0 ];
	const trailing = views.every( ( v, i ) => v === first + i ) && first + views.length === json.bufferViews.length;
	if ( ! trailing ) return bin; // not where packGlb puts them: leave the bytes, they're unreferenced
	const start = Math.min( ...views.map( ( v ) => json.bufferViews[ v ].byteOffset ?? 0 ) );
	json.bufferViews.length = first;
	return bin.subarray( 0, start );

}

/**
 * Removes the glTF animations (clips) and the data only they use: a character file carries no
 * animation, the viewer plays its own (Animations/, FaceAnimations/). Accessors used by nothing
 * else go, so do buffer views used by nothing else, and the binary chunk is rebuilt from the buffer
 * views left (8-byte aligned). Returns the new binary chunk (`bin` itself when there was nothing to do).
 */
export function dropAnimations( json, bin ) {

	if ( ! json.animations?.length ) {

		delete json.animations;
		return bin;

	}

	const animated = new Set( json.animations.flatMap( ( a ) => a.samplers.flatMap( ( s ) => [ s.input, s.output ] ) ) );
	delete json.animations;

	// where else glTF refers to accessors: mesh attributes / indices / morph targets, skins, instancing
	const accessorRefs = [];
	for ( const mesh of json.meshes ?? [] ) for ( const p of mesh.primitives ) {

		accessorRefs.push( [ p.attributes ] );
		if ( p.indices !== undefined ) accessorRefs.push( [ p, 'indices' ] );
		for ( const t of p.targets ?? [] ) accessorRefs.push( [ t ] );

	}

	for ( const skin of json.skins ?? [] ) if ( skin.inverseBindMatrices !== undefined ) accessorRefs.push( [ skin, 'inverseBindMatrices' ] );
	for ( const node of json.nodes ?? [] ) if ( node.extensions?.EXT_mesh_gpu_instancing ) accessorRefs.push( [ node.extensions.EXT_mesh_gpu_instancing.attributes ] );
	const each = ( fn ) => {

		for ( const [ o, key ] of accessorRefs ) {

			if ( key ) o[ key ] = fn( o[ key ] );
			else for ( const k in o ) o[ k ] = fn( o[ k ] );

		}

	};

	const used = new Set();
	each( ( i ) => ( used.add( i ), i ) );
	const accessorMap = [];
	let next = 0;
	json.accessors = ( json.accessors ?? [] ).filter( ( acc, i ) => {

		const keep = used.has( i ) || ! animated.has( i );
		if ( keep ) accessorMap[ i ] = next ++;
		return keep;

	} );
	each( ( i ) => accessorMap[ i ] );
	if ( json.accessors.length === 0 ) delete json.accessors;

	// buffer views: every `bufferView` property in the document (accessors, sparse, images, extensions)
	const walk = ( o, fn ) => {

		if ( Array.isArray( o ) ) o.forEach( ( v ) => walk( v, fn ) );
		else if ( o && typeof o === 'object' ) {

			for ( const k in o ) {

				if ( k === 'bufferView' && typeof o[ k ] === 'number' ) o[ k ] = fn( o[ k ] );
				else if ( k !== 'bufferViews' ) walk( o[ k ], fn );

			}

		}

	};

	const usedViews = new Set();
	walk( json, ( v ) => ( usedViews.add( v ), v ) );
	const views = json.bufferViews ?? [];
	const viewMap = [];
	const kept = [];
	views.forEach( ( v, i ) => {

		// a view of another (external) buffer stays where it is
		if ( usedViews.has( i ) || ( v.buffer ?? 0 ) !== 0 ) {

			viewMap[ i ] = kept.length;
			kept.push( v );

		}

	} );
	walk( json, ( v ) => viewMap[ v ] );

	const align = ( n ) => ( n + 7 ) & ~ 7;
	let size = 0;
	for ( const v of kept ) if ( ( v.buffer ?? 0 ) === 0 ) size = align( size ) + v.byteLength;
	const out = new Uint8Array( align( size ) );
	size = 0;
	for ( const v of kept ) {

		if ( ( v.buffer ?? 0 ) !== 0 ) continue;
		const at = align( size );
		out.set( bin.subarray( v.byteOffset ?? 0, ( v.byteOffset ?? 0 ) + v.byteLength ), at );
		v.byteOffset = at;
		size = at + v.byteLength;

	}

	json.bufferViews = kept;
	if ( json.buffers?.[ 0 ] ) json.buffers[ 0 ].byteLength = out.byteLength;
	return out;

}

/**
 * Returns a new .glb: `glb` with `files` ({ path, data: Uint8Array | ArrayBuffer }) and `settings`
 * added as a character pack (an existing pack is replaced).
 */
export function packGlb( glb, { name, files = [], settings = null } ) {

	const { json, bin: oldBin } = readGlb( glb instanceof Uint8Array ? glb : new Uint8Array( glb ) );
	const base = dropAnimations( json, dropPack( json, oldBin ) );

	const align = ( n ) => ( n + 7 ) & ~ 7;
	let size = align( base.byteLength );
	const placed = files.map( ( f ) => {

		const data = f.data instanceof Uint8Array ? f.data : new Uint8Array( f.data );
		const at = size;
		size = align( size + data.byteLength );
		return { ...f, data, at };

	} );

	const bin = new Uint8Array( size );
	bin.set( base );
	json.buffers ??= [];
	if ( json.buffers.length === 0 ) json.buffers.push( { byteLength: 0 } );
	json.bufferViews ??= [];
	const entries = placed.map( ( f ) => {

		bin.set( f.data, f.at );
		json.bufferViews.push( { buffer: 0, byteOffset: f.at, byteLength: f.data.byteLength } );
		const ext = f.path.split( '.' ).pop().toLowerCase();
		return { path: f.path, bufferView: json.bufferViews.length - 1, mimeType: MIME[ ext ] ?? 'application/octet-stream' };

	} );
	json.buffers[ 0 ].byteLength = size;
	json.extensions ??= {};
	json.extensions[ PACK_EXTENSION ] = { version: 1, name, files: entries, settings };
	json.extensionsUsed = [ ...new Set( [ ...( json.extensionsUsed ?? [] ), PACK_EXTENSION ] ) ];

	const raw = new TextEncoder().encode( JSON.stringify( json ) );
	const text = new Uint8Array( ( raw.byteLength + 3 ) & ~ 3 ).fill( 0x20 ); // padded with spaces
	text.set( raw );

	const out = new Uint8Array( 12 + 8 + text.byteLength + 8 + bin.byteLength );
	const dv = new DataView( out.buffer );
	dv.setUint32( 0, MAGIC, true );
	dv.setUint32( 4, 2, true );
	dv.setUint32( 8, out.byteLength, true );
	dv.setUint32( 12, text.byteLength, true );
	dv.setUint32( 16, JSON_CHUNK, true );
	out.set( text, 20 );
	const b = 20 + text.byteLength;
	dv.setUint32( b, bin.byteLength, true );
	dv.setUint32( b + 4, BIN_CHUNK, true );
	out.set( bin, b + 8 );
	return out;

}

/**
 * The pack of a loaded glTF (GLTFLoader's parser), or null: { name, settings, files: [ { path,
 * name (file name), folder, file (a File) } ] }.
 */
export async function readPack( parser ) {

	const pack = parser.json.extensions?.[ PACK_EXTENSION ];
	if ( ! pack ) return null;
	const files = await Promise.all( pack.files.map( async ( f ) => {

		const data = await parser.getDependency( 'bufferView', f.bufferView );
		const parts = f.path.split( '/' );
		const name = parts.pop();
		return { path: f.path, name, folder: parts.join( '/' ), file: new File( [ data ], name, { type: f.mimeType } ) };

	} ) );
	return { name: pack.name ?? null, settings: pack.settings ?? null, files };

}
