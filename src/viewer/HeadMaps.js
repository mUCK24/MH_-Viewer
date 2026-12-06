import * as THREE from 'three/webgpu';
import { skinAlbedoMean, skinRoughnessMean } from './materials/CharacterMaterials.js';

/**
 * Runtime swapping of the head's skin maps (base colour, normal, roughness), for comparing texture
 * sets without re-exporting the .glb. Images load with the glTF convention (no flip), any format
 * the browser decodes (png / jpg / webp / avif). The skin's normalisations that depend on the
 * textures (albedo mean for the contrast pivot, roughness average) are recomputed on every swap.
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

/** Decodes an image (File / Blob / URL) into a texture set up like a glTF one. */
export async function loadMapTexture( source, kind, { anisotropy = 8 } = {} ) {

	const blob = typeof source === 'string' ? await ( await fetch( source ) ).blob() : source;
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

/** The head-map state of one character: what is loaded, and the originals to go back to. */
export class HeadMaps {

	constructor( character ) {

		this.character = character;
		this.root = character.root;
		this.materials = headSkinMaterials( character.root );
		const m = this.materials[ 0 ];
		this.original = m ? { map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap, metalnessMap: m.metalnessMap, normalScale: ( m.userData.baseNormalScale ?? m.normalScale ).clone() } : null;
		this.loaded = {}; // kind -> texture loaded here
		this.source = {}; // kind -> URL it came from, or 'file'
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

	/** Loads an image (File or URL) as the head's map of that kind. Returns the texture. */
	async load( kind, source ) {

		const tex = await loadMapTexture( source, kind, { anisotropy: this.character.renderer?.getMaxAnisotropy?.() ?? 8 } );
		this.set( kind, tex );
		this.source[ kind ] = typeof source === 'string' ? source : 'file';
		if ( kind === 'normalMap' ) {

			this.normalConvention = normalMapConvention( tex );
			this.setFlipGreen( this.normalConvention === 'directx' );

		}

		return tex;

	}

	/** Back to the map the model came with. */
	reset( kind ) {

		this.set( kind, null );
		delete this.source[ kind ];
		if ( kind === 'normalMap' ) {

			this.normalConvention = null;
			this.setFlipGreen( false );

		}

	}

	set( kind, tex ) {

		this.loaded[ kind ]?.dispose();
		this.loaded[ kind ] = tex;
		const next = tex ?? this.original[ kind ];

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

	}

}
