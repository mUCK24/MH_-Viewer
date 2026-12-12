import * as THREE from 'three/webgpu';
import { skinAlbedoMean, skinRoughnessMean } from './materials/CharacterMaterials.js';

/**
 * Runtime swapping of the head's skin maps (base colour, normal, roughness), for comparing texture
 * sets without re-exporting the .glb. Images load with the glTF convention (no flip), any format
 * the browser decodes (png / jpg / webp / avif), or KTX2 (see loadMapTexture). The skin's normalisations that depend on the
 * textures (albedo mean for the contrast pivot, roughness average) are recomputed on every swap.
 *
 * A roughness map whose file name contains "SRM" (MetaHuman's packed T_Head_SRMF: R = specular,
 * G = roughness, B = metalness) also drives the skin specular from its red channel.
 *
 * Unreal normal maps are DirectX (green = -Y); glTF wants OpenGL. A loaded normal map is checked
 * (see normalMapConvention) and its green flipped through normalScale.y when it looks DirectX.
 */
export const HEAD_MAPS = {
	map: { label: 'Base colour', colorSpace: THREE.SRGBColorSpace },
	normalMap: { label: 'Normal', colorSpace: THREE.NoColorSpace },
	roughnessMap: { label: 'Roughness', colorSpace: THREE.NoColorSpace }
};

const MAX_SIZE = 4096;

let ktx2Loader = null; // the character's KTX2Loader, once it knows the renderer (Character.load)

/** Sets the KTX2Loader loadMapTexture uses for .ktx2 maps (one per renderer: the GLTFLoader's). */
export function setKtx2Loader( loader ) {

	ktx2Loader = loader;

}

/** A .ktx2 map (URL or File)? */
export const isKtx2 = ( source ) => /\.ktx2(\?.*)?$/i.test( typeof source === 'string' ? source : source?.name ?? '' );

/**
 * [ file name, source ] pairs with the .ktx2 ones last, so that collecting them by map name lets a
 * .ktx2 win over the same map as an image (Models/Eyes, Face, Teeth hold both: the image is the source).
 */
export const ktx2Last = ( entries ) => [ ...entries ].sort( ( a, b ) => isKtx2( a[ 0 ] ) - isKtx2( b[ 0 ] ) );

/** The skin materials of the head: by name (head / face), else the face mesh (most morphs), else all skin. */
export function headSkinMaterials( root ) {

	const skin = new Map(); // material -> mesh
	root?.traverse( ( o ) => {

		if ( o.material?.isSkinMaterial && ! skin.has( o.material ) ) skin.set( o.material, o );

	} );

	const named = [ ...skin ].filter( ( [ m, o ] ) => /head|face/i.test( m.name + ' ' + o.name ) ).map( ( [ m ] ) => m );
	if ( named.length ) return named;
	const morphs = ( o ) => o.morphTargetDictionary ? Object.keys( o.morphTargetDictionary ).length : 0;
	const face = [ ...skin ].sort( ( a, b ) => morphs( b[ 1 ] ) - morphs( a[ 1 ] ) )[ 0 ];
	return face && morphs( face[ 1 ] ) > 0 ? [ face[ 0 ] ] : [ ...skin.keys() ];

}

/** An image URL as a Blob; a failure names the URL (a bare "Failed to fetch" says nothing about which). */
async function fetchImage( url ) {

	let res;
	try {

		res = await fetch( url );

	} catch ( e ) {

		throw new Error( `${decodeURIComponent( url )}: ${e.message} (is the dev server still running?)` );

	}

	if ( ! res.ok ) throw new Error( `${decodeURIComponent( url )}: HTTP ${res.status}` );
	// the dev server answers a missing file with the page itself (HTML, status 200)
	const type = res.headers.get( 'content-type' ) ?? '';
	if ( /^text\/html/i.test( type ) ) throw new Error( `${decodeURIComponent( url )}: not found` );
	return res.blob();

}

/**
 * Decodes an image (File / Blob / URL) into a texture set up like a glTF one. A .ktx2 map (by its
 * URL or File name) goes through the KTX2Loader instead: block-compressed on the GPU, mipmaps from the file.
 */
export async function loadMapTexture( source, kind, { anisotropy = 8 } = {} ) {

	if ( isKtx2( source ) ) return loadKtx2Texture( source, kind, anisotropy );
	const blob = typeof source === 'string' ? await fetchImage( source ) : source;
	const options = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
	let bitmap = await createImageBitmap( blob, options );
	if ( Math.max( bitmap.width, bitmap.height ) > MAX_SIZE ) {

		const s = MAX_SIZE / Math.max( bitmap.width, bitmap.height );
		const w = Math.round( bitmap.width * s ), hgt = Math.round( bitmap.height * s );
		bitmap.close();
		bitmap = await createImageBitmap( blob, { ...options, resizeWidth: w, resizeHeight: hgt, resizeQuality: 'high' } );

	}

	const tex = new THREE.Texture( bitmap );
	tex.flipY = false;
	tex.colorSpace = HEAD_MAPS[ kind ].colorSpace;
	tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
	tex.anisotropy = anisotropy;
	tex.name = typeof source === 'string' ? decodeURIComponent( source.split( '/' ).pop().split( '?' )[ 0 ] ) : source.name ?? 'image';
	tex.needsUpdate = true;
	return tex;

}

async function loadKtx2Texture( source, kind, anisotropy ) {

	const name = typeof source === 'string' ? decodeURIComponent( source.split( '/' ).pop().split( '?' )[ 0 ] ) : source.name;
	if ( ! ktx2Loader ) throw new Error( `${name}: no KTX2 loader yet (a character loads first)` );
	const url = typeof source === 'string' ? source : URL.createObjectURL( source );
	try {

		const tex = await ktx2Loader.loadAsync( url );
		tex.flipY = false;
		tex.colorSpace = HEAD_MAPS[ kind ].colorSpace;
		tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
		tex.anisotropy = anisotropy;
		tex.name = name;
		tex.needsUpdate = true;
		return tex;

	} finally {

		if ( url !== source ) URL.revokeObjectURL( url );

	}

}

/**
 * Green-channel convention of a tangent-space normal map, from the curl of its XY field: the
 * normals of a height field are curl free, so dR/dy and dG/dx correlate, with a sign that flips
 * with the green channel. Measured on MetaHuman maps: glTF (OpenGL) ≈ -0.3, Unreal (DirectX) ≈ +0.8.
 * Returns 'directx', 'opengl' or null (unreadable / undecided).
 */
export function normalMapConvention( tex ) {

	try {

		const S = 512;
		const c = new OffscreenCanvas( S, S );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, S, S );
		const d = g.getImageData( 0, 0, S, S ).data;
		let sxy = 0, sxx = 0, syy = 0;
		for ( let y = 1; y < S - 1; y ++ ) {

			for ( let x = 1; x < S - 1; x ++ ) {

				const i = ( y * S + x ) * 4;
				const ry = d[ i + S * 4 ] - d[ i - S * 4 ]; // dR/dy
				const gx = d[ i + 5 ] - d[ i - 3 ]; // dG/dx
				sxy += ry * gx;
				sxx += ry * ry;
				syy += gx * gx;

			}

		}

		const corr = sxy / Math.sqrt( sxx * syy + 1e-9 );
		return corr > 0.1 ? 'directx' : corr < - 0.1 ? 'opengl' : null;

	} catch {

		return null;

	}

}

/**
 * A character file (CharacterPack.js) keeps swapped head maps as Head/<kind>/<file name> (kind: map,
 * normalMap, roughnessMap), compressed to KTX2 where the export could (ExportCharacter.js), and
 * their state in its look's `headMaps`: { flipGreen, albedoMean, roughnessMeans }. A KTX2 map can't
 * be read back on the CPU, so the skin averages its normalisation needs (skinAlbedoMean,
 * skinRoughnessMean per channel) travel with it, as scripts/ktx2-textures.mjs stores them in a .glb.
 */
export const PACK_FOLDER = 'Head';

/**
 * The swapped maps of a character for its file: { files: [ { path, data } ], settings }, or null.
 * `compress( kind, file )` (optional, async) returns the map as a .ktx2 File, or null to keep it as it is.
 */
export async function headMapsForPack( headMaps, { compress = null } = {} ) {

	const kinds = Object.keys( headMaps?.files ?? {} ).filter( ( k ) => headMaps.loaded[ k ] );
	if ( kinds.length === 0 ) return null;

	// the averages of the maps as they are now (uncompressed, or carried from a file that had them)
	const m = headMaps.materials[ 0 ];
	const settings = { flipGreen: headMaps.flipGreen };
	if ( headMaps.loaded.map && m.map ) settings.albedoMean = skinAlbedoMean( m.map ) ?? undefined;
	if ( headMaps.loaded.roughnessMap && m.roughnessMap ) {

		const means = [ 0, 1, 2 ].map( ( c ) => skinRoughnessMean( m.roughnessMap, m.map, c ) );
		if ( means.every( ( v ) => v !== null ) ) settings.roughnessMeans = means;

	}

	const files = [];
	for ( const kind of kinds ) {

		let file = headMaps.files[ kind ];
		if ( compress && ! isKtx2( file ) ) file = ( await compress( kind, file ) ) ?? file;
		files.push( { path: `${PACK_FOLDER}/${kind}/${file.name}`, data: await file.arrayBuffer() } );

	}

	return { files, settings };

}

/** Puts a character file's head maps (readPack files) on its head. Returns the kinds applied. */
export async function applyPackHeadMaps( character, packFiles, settings ) {

	const found = ( packFiles ?? [] ).filter( ( f ) => f.folder.split( '/' )[ 0 ] === PACK_FOLDER && HEAD_MAPS[ f.folder.split( '/' )[ 1 ] ] );
	if ( found.length === 0 ) return [];
	const hm = character.headMaps;
	if ( ! hm.available ) return [];
	const stored = { map: { skinAlbedoMean: settings?.albedoMean }, roughnessMap: { skinMeans: settings?.roughnessMeans } };
	for ( const f of found ) {

		const kind = f.folder.split( '/' )[ 1 ];
		await hm.load( kind, f.file, { userData: stored[ kind ] } );

	}

	if ( settings?.flipGreen !== undefined ) hm.setFlipGreen( settings.flipGreen );
	return found.map( ( f ) => f.folder.split( '/' )[ 1 ] );

}

/** The head-map state of one character: what is loaded, and the originals to go back to. */
export class HeadMaps {

	constructor( character ) {

		this.character = character;
		this.root = character.root;
		this.materials = headSkinMaterials( character.root );
		const m = this.materials[ 0 ];
		this.originalPackedSpecular = m ? ( m.specPacked.value ? m.specMean.value : null ) : null;
		this.original = m ? { map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap, metalnessMap: m.metalnessMap, normalScale: ( m.userData.baseNormalScale ?? m.normalScale ).clone() } : null;
		this.loaded = {}; // kind -> texture loaded here
		this.source = {}; // kind -> URL it came from, or 'file'
		this.files = {}; // kind -> the image as a File (named like its source), for Export character file
		this.flipGreen = false;

	}

	get available() {

		return this.materials.length > 0;

	}

	/** Display name of the current map of that kind. */
	name( kind ) {

		const tex = this.materials[ 0 ]?.[ kind ];
		if ( ! tex ) return 'none';
		if ( this.loaded[ kind ] ) return tex.name;
		return ( tex.name || tex.image?.name || 'original' ) + ' (original)';

	}

	/**
	 * Loads an image (File or URL; a .ktx2 File too) as the head's map of that kind. Returns the texture.
	 * `userData` goes on the texture (a KTX2 map's stored averages, see applyPackHeadMaps).
	 */
	async load( kind, source, { userData = null } = {} ) {

		// kept as a named File: the export packs these bytes, and the name carries the SRM flag
		const file = typeof source === 'string'
			? new File( [ await fetchImage( source ) ], decodeURIComponent( source.split( '/' ).pop().split( '?' )[ 0 ] ) )
			: source instanceof File ? source : new File( [ source ], source.name ?? 'image' );
		const anisotropy = this.character.renderer?.getMaxAnisotropy?.() ?? 8;
		const compressed = isKtx2( file );
		const tex = await loadMapTexture( file, kind, { anisotropy } );
		for ( const [ k, v ] of Object.entries( userData ?? {} ) ) if ( v !== undefined ) tex.userData[ k ] = v;
		this.set( kind, tex );
		this.files[ kind ] = file;
		this.source[ kind ] = typeof source === 'string' ? source : 'file';
		// a compressed map can't be read back: its file says how its green goes (applyPackHeadMaps)
		if ( kind === 'normalMap' && ! compressed ) {

			this.normalConvention = normalMapConvention( tex );
			this.setFlipGreen( this.normalConvention === 'directx' );

		}

		return tex;

	}

	/** Back to the map the model came with. */
	reset( kind ) {

		this.set( kind, null );
		delete this.source[ kind ];
		delete this.files[ kind ];
		if ( kind === 'normalMap' ) {

			this.normalConvention = null;
			this.setFlipGreen( false );

		}

	}

	set( kind, tex ) {

		this.loaded[ kind ]?.dispose();
		this.loaded[ kind ] = tex;
		const next = tex ?? this.original[ kind ];
		// a packed MetaHuman SRM(F) roughness map (by file name) carries the specular in red
		if ( kind === 'roughnessMap' ) this.packedSpecular = tex ? /srm/i.test( tex.name ) : this.originalPackedSpecular !== null;

		for ( const m of this.materials ) {

			m[ kind ] = next;
			// glTF packs metalness (B) with roughness (G); a plain grey roughness map must not drive it
			if ( kind === 'roughnessMap' ) m.metalnessMap = tex ? null : this.original.metalnessMap;
			m.needsUpdate = true;

		}

		this.updateNormalisation();

	}

	/** Flips the normal map's green channel (DirectX <-> OpenGL), keeping the Normal slider's strength. */
	setFlipGreen( flip ) {

		this.flipGreen = flip;
		const base = this.original.normalScale;
		for ( const m of this.materials ) m.userData.baseNormalScale = new THREE.Vector2( base.x, flip ? - base.y : base.y );
		this.character.setSkinNormalStrength( this.character.skinNormalStrength ?? 1 );

	}

	/** The skin's texture-dependent constants (see CharacterMaterials 'skin'). */
	updateNormalisation() {

		for ( const m of this.materials ) {

			const mean = m.map ? skinAlbedoMean( m.map ) : null;
			if ( mean ) m.setAlbedoMean( mean[ 0 ] * m.color.r, mean[ 1 ] * m.color.g, mean[ 2 ] * m.color.b );
			const rough = m.roughnessMap ? skinRoughnessMean( m.roughnessMap, m.map ) : null;
			m.setTextureRoughness( ( rough ?? 1 ) * m.roughness );
			const packed = this.packedSpecular ?? this.originalPackedSpecular !== null;
			m.setPackedSpecular( packed && m.roughnessMap ? skinRoughnessMean( m.roughnessMap, m.map, 0 ) : null );

		}

	}

	/** Puts the original maps back (so the character's own dispose frees them) and frees the loaded ones. */
	dispose() {

		for ( const [ kind, tex ] of Object.entries( this.loaded ) ) {

			if ( ! tex ) continue;
			for ( const m of this.materials ) {

				m[ kind ] = this.original[ kind ];
				if ( kind === 'roughnessMap' ) m.metalnessMap = this.original.metalnessMap;

			}

			tex.dispose();

		}

		this.loaded = {};
		this.files = {};

	}

}
