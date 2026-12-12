#!/usr/bin/env node
/**
 * Cuts a .glb down to some of its meshes, for quick test models (e.g. only a character's head and
 * hair). No dependencies: rewrites the glTF JSON and repacks the binary chunk.
 *
 *   node scripts/strip-glb.mjs <in.glb> <out.glb> --keep BaseHead,Blend,Clip [--static]
 *
 * --keep    comma-separated node names whose meshes stay (exact match, case-insensitive).
 *           Every other node keeps its place in the hierarchy (bones!) but loses its mesh.
 * --static  marks the file as a static test model (scene extras `staticPose: true`): the viewer
 *           then plays no idle / body / face animation and no procedural face or body motion.
 * --image   ImageName=file.png|jpg (repeatable): replaces that embedded image (by its glTF image
 *           name, e.g. T_Head_C) with the file, keeping every texture that uses it.
 * --drop-material  comma-separated material names (exact, case-insensitive): the primitives
 *           using them are removed from the kept meshes (e.g. Lashes.001, a character's lash
 *           cards, when it wears a strand lash groom).
 * --srm     ImageName=file.png|jpg: like --image for a roughness image, with a packed MetaHuman
 *           SRM map (R = specular, G = roughness, B = metalness); the materials using it as
 *           metallicRoughnessTexture get extras.packedSpecular = "r" (read by the viewer's skin).
 *
 * Animations in the file are always dropped. Meshes, materials, textures, images, samplers,
 * accessors and buffer views nothing uses any more are removed.
 */
import fs from 'fs';

const [ input, output, ...rest ] = process.argv.slice( 2 );
const keepArg = rest[ rest.indexOf( '--keep' ) + 1 ];
if ( ! input || ! output || ! rest.includes( '--keep' ) || ! keepArg ) {

	console.error( 'usage: node scripts/strip-glb.mjs <in.glb> <out.glb> --keep NodeA,NodeB [--static]' );
	process.exit( 1 );

}

const keep = new Set( keepArg.split( ',' ).map( ( s ) => s.trim().toLowerCase() ) );
const makeStatic = rest.includes( '--static' );
const dropMaterials = new Set( rest.flatMap( ( a, i ) => a === '--drop-material' ? rest[ i + 1 ].split( ',' ) : [] ).map( ( s ) => s.trim().toLowerCase() ) );
const imageSwaps = rest.flatMap( ( a, i ) => a === '--image' || a === '--srm' ? [ { arg: rest[ i + 1 ], srm: a === '--srm' } ] : [] ).map( ( { arg: s, srm } ) => {

	const eq = s?.indexOf( '=' ) ?? - 1;
	if ( eq < 1 ) throw new Error( `--image needs ImageName=file, got ${s}` );
	const file = s.slice( eq + 1 );
	const mimeType = /\.png$/i.test( file ) ? 'image/png' : /\.jpe?g$/i.test( file ) ? 'image/jpeg' : null;
	if ( ! mimeType ) throw new Error( `--image ${file}: only .png and .jpg are valid glTF images` );
	return { name: s.slice( 0, eq ), file, mimeType, srm };

} );

// ---- read GLB
const glb = fs.readFileSync( input );
if ( glb.readUInt32LE( 0 ) !== 0x46546C67 ) throw new Error( 'not a .glb' );
let json, bin;
for ( let o = 12; o < glb.length; ) {

	const len = glb.readUInt32LE( o );
	const type = glb.readUInt32LE( o + 4 );
	const data = glb.subarray( o + 8, o + 8 + len );
	if ( type === 0x4E4F534A ) json = JSON.parse( data.toString( 'utf8' ) );
	else if ( type === 0x004E4942 ) bin = data;
	o += 8 + len;

}

if ( json.extensionsRequired?.length ) console.warn( 'note: required extensions', json.extensionsRequired, '(kept as is)' );

// ---- drop meshes of nodes not kept, and all animations
const kept = [];
for ( const node of json.nodes ) {

	if ( node.mesh === undefined ) continue;
	if ( keep.has( String( node.name ).toLowerCase() ) ) kept.push( node.name );
	else {

		delete node.mesh;
		delete node.skin;
		delete node.weights;

	}

}

const missing = [ ...keep ].filter( ( k ) => ! kept.some( ( n ) => n.toLowerCase() === k ) );
if ( missing.length ) throw new Error( `no mesh node named: ${missing.join( ', ' )}` );
delete json.animations;

// ---- drop primitives by material name
if ( dropMaterials.size ) {

	const dropped = new Set();
	for ( const node of json.nodes ) {

		if ( node.mesh === undefined ) continue;
		const mesh = json.meshes[ node.mesh ];
		mesh.primitives = mesh.primitives.filter( ( p ) => {

			const name = String( json.materials?.[ p.material ]?.name ?? '' );
			if ( ! dropMaterials.has( name.toLowerCase() ) ) return true;
			dropped.add( name );
			return false;

		} );

	}

	const none = [ ...dropMaterials ].filter( ( m ) => ! [ ...dropped ].some( ( d ) => d.toLowerCase() === m ) );
	if ( none.length ) throw new Error( `no primitive with material: ${none.join( ', ' )}` );
	console.log( `dropped the primitives using ${[ ...dropped ].join( ', ' )}` );

}

// ---- mark used objects, then remap indices
const used = { meshes: new Set(), skins: new Set(), materials: new Set(), textures: new Set(), images: new Set(), samplers: new Set(), accessors: new Set(), bufferViews: new Set() };

for ( const node of json.nodes ) {

	if ( node.mesh !== undefined ) used.meshes.add( node.mesh );
	if ( node.skin !== undefined ) used.skins.add( node.skin );

}

for ( const s of used.skins ) if ( json.skins[ s ].inverseBindMatrices !== undefined ) used.accessors.add( json.skins[ s ].inverseBindMatrices );

for ( const m of used.meshes ) {

	for ( const p of json.meshes[ m ].primitives ) {

		Object.values( p.attributes ).forEach( ( a ) => used.accessors.add( a ) );
		if ( p.indices !== undefined ) used.accessors.add( p.indices );
		for ( const t of p.targets ?? [] ) Object.values( t ).forEach( ( a ) => used.accessors.add( a ) );
		if ( p.material !== undefined ) used.materials.add( p.material );

	}

}

// textures: any { index } under a key ending in "Texture" (core and extension material textures)
function eachTextureRef( obj, fn ) {

	if ( ! obj || typeof obj !== 'object' ) return;
	for ( const [ k, v ] of Object.entries( obj ) ) {

		if ( /texture$/i.test( k ) && v && typeof v.index === 'number' ) fn( v );
		else eachTextureRef( v, fn );

	}

}

for ( const m of used.materials ) eachTextureRef( json.materials[ m ], ( ref ) => used.textures.add( ref.index ) );

for ( const t of used.textures ) {

	const tex = json.textures[ t ];
	if ( tex.source !== undefined ) used.images.add( tex.source );
	if ( tex.sampler !== undefined ) used.samplers.add( tex.sampler );
	for ( const ext of Object.values( tex.extensions ?? {} ) ) if ( ext.source !== undefined ) used.images.add( ext.source );

}

for ( const i of used.images ) if ( json.images[ i ].bufferView !== undefined ) used.bufferViews.add( json.images[ i ].bufferView );

for ( const a of used.accessors ) {

	const acc = json.accessors[ a ];
	if ( acc.bufferView !== undefined ) used.bufferViews.add( acc.bufferView );
	if ( acc.sparse ) {

		used.bufferViews.add( acc.sparse.indices.bufferView );
		used.bufferViews.add( acc.sparse.values.bufferView );

	}

}

const remap = {};
for ( const key of Object.keys( used ) ) {

	const list = json[ key ] ?? [];
	const map = new Map();
	const next = [];
	list.forEach( ( item, i ) => {

		if ( used[ key ].has( i ) ) {

			map.set( i, next.length );
			next.push( item );

		}

	} );
	remap[ key ] = map;
	if ( json[ key ] ) json[ key ] = next;

}

for ( const node of json.nodes ) {

	if ( node.mesh !== undefined ) node.mesh = remap.meshes.get( node.mesh );
	if ( node.skin !== undefined ) node.skin = remap.skins.get( node.skin );

}

for ( const skin of json.skins ?? [] ) if ( skin.inverseBindMatrices !== undefined ) skin.inverseBindMatrices = remap.accessors.get( skin.inverseBindMatrices );

for ( const mesh of json.meshes ) {

	for ( const p of mesh.primitives ) {

		for ( const k of Object.keys( p.attributes ) ) p.attributes[ k ] = remap.accessors.get( p.attributes[ k ] );
		if ( p.indices !== undefined ) p.indices = remap.accessors.get( p.indices );
		for ( const t of p.targets ?? [] ) for ( const k of Object.keys( t ) ) t[ k ] = remap.accessors.get( t[ k ] );
		if ( p.material !== undefined ) p.material = remap.materials.get( p.material );

	}

}

for ( const m of json.materials ?? [] ) eachTextureRef( m, ( ref ) => ( ref.index = remap.textures.get( ref.index ) ) );

for ( const tex of json.textures ?? [] ) {

	if ( tex.source !== undefined ) tex.source = remap.images.get( tex.source );
	if ( tex.sampler !== undefined ) tex.sampler = remap.samplers.get( tex.sampler );
	for ( const ext of Object.values( tex.extensions ?? {} ) ) if ( ext.source !== undefined ) ext.source = remap.images.get( ext.source );

}

for ( const img of json.images ?? [] ) if ( img.bufferView !== undefined ) img.bufferView = remap.bufferViews.get( img.bufferView );

for ( const acc of json.accessors ) {

	if ( acc.bufferView !== undefined ) acc.bufferView = remap.bufferViews.get( acc.bufferView );
	if ( acc.sparse ) {

		acc.sparse.indices.bufferView = remap.bufferViews.get( acc.sparse.indices.bufferView );
		acc.sparse.values.bufferView = remap.bufferViews.get( acc.sparse.values.bufferView );

	}

}

// ---- replacement images: their buffer view gets the new file's bytes
const viewData = new Map();
for ( const swap of imageSwaps ) {

	const img = json.images?.find( ( im ) => im.name === swap.name );
	if ( ! img || img.bufferView === undefined ) throw new Error( `--image: no embedded image named ${swap.name}` );
	if ( json.images.some( ( im ) => im !== img && im.bufferView === img.bufferView ) ) throw new Error( `--image ${swap.name}: its data is shared with another image` );
	viewData.set( img.bufferView, fs.readFileSync( swap.file ) );
	img.mimeType = swap.mimeType;
	console.log( `image ${swap.name} <- ${swap.file}` );
	// textures reaching it only through EXT_texture_webp now point at a png / jpg: make that the plain source
	const imageIndex = json.images.indexOf( img );
	for ( const t of json.textures ?? [] ) {

		if ( t.extensions?.EXT_texture_webp?.source !== imageIndex ) continue;
		t.source = imageIndex;
		delete t.extensions.EXT_texture_webp;
		if ( Object.keys( t.extensions ).length === 0 ) delete t.extensions;

	}

	if ( swap.srm ) {

		for ( const m of json.materials ?? [] ) {

			const t = m.pbrMetallicRoughness?.metallicRoughnessTexture;
			if ( t === undefined || json.textures[ t.index ].source !== imageIndex ) continue;
			m.extras = { ...m.extras, packedSpecular: 'r' };
			console.log( `material ${m.name}: specular from the red channel` );

		}

	}

}

// ---- repack the binary chunk (every view 4-byte aligned, all in buffer 0)
const pad4 = ( n ) => ( n + 3 ) & ~ 3;
const chunks = [];
let offset = 0;
for ( const [ index, view ] of json.bufferViews.entries() ) {

	if ( view.buffer !== 0 ) throw new Error( 'only single-buffer .glb files are supported' );
	const data = viewData.get( index ) ?? bin.subarray( view.byteOffset ?? 0, ( view.byteOffset ?? 0 ) + view.byteLength );
	view.byteLength = data.length;
	view.byteOffset = offset;
	chunks.push( data );
	const padded = pad4( offset + data.length );
	if ( padded > offset + data.length ) chunks.push( Buffer.alloc( padded - offset - data.length ) );
	offset = padded;

}

const newBin = Buffer.concat( chunks );
json.buffers = [ { byteLength: newBin.length } ];

if ( makeStatic ) {

	const scene = json.scenes[ json.scene ?? 0 ];
	scene.extras = { ...scene.extras, staticPose: true };

}

json.asset.extras = { ...json.asset.extras, strippedBy: 'scripts/strip-glb.mjs', keep: kept };

// ---- write GLB
const jsonBuf = Buffer.from( JSON.stringify( json ), 'utf8' );
const jsonPadded = Buffer.concat( [ jsonBuf, Buffer.alloc( pad4( jsonBuf.length ) - jsonBuf.length, 0x20 ) ] );
const header = Buffer.alloc( 12 );
const total = 12 + 8 + jsonPadded.length + 8 + newBin.length;
header.writeUInt32LE( 0x46546C67, 0 );
header.writeUInt32LE( 2, 4 );
header.writeUInt32LE( total, 8 );
const chunkHeader = ( len, type ) => {

	const b = Buffer.alloc( 8 );
	b.writeUInt32LE( len, 0 );
	b.writeUInt32LE( type, 4 );
	return b;

};

fs.writeFileSync( output, Buffer.concat( [ header, chunkHeader( jsonPadded.length, 0x4E4F534A ), jsonPadded, chunkHeader( newBin.length, 0x004E4942 ), newBin ] ) );

const mb = ( n ) => ( n / 1048576 ).toFixed( 1 ) + ' MB';
console.log( `${output}: kept ${kept.join( ', ' )}; ${json.meshes.length} meshes, ${json.materials?.length ?? 0} materials, ${json.images?.length ?? 0} images; ${mb( glb.length )} -> ${mb( total )}${makeStatic ? ' (static pose)' : ''}` );
