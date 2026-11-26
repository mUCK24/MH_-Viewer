import * as THREE from 'three/webgpu';
import { SkinMaterial, skinInfo } from './SkinMaterial.js';
import { EyeMaterial, prepareEyeGeometry } from './EyeMaterial.js';
import { buildHairCardMaterial, addClipLayers } from '../hair/HairCards.js';
import { ClothMaterial } from './ClothMaterial.js';
import { TeethMaterial, bindMouthCavity } from './TeethMaterial.js';

/** Mean of one channel of a texture (0-1), read from a 64x64 downsample. */
function textureChannelMean( tex, channel ) {

	try {

		const c = new OffscreenCanvas( 64, 64 );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, 64, 64 );
		const d = g.getImageData( 0, 0, 64, 64 ).data;
		let s = 0;
		for ( let i = channel; i < d.length; i += 4 ) s += d[ i ];
		return s / ( d.length / 4 ) / 255;

	} catch {

		return null;

	}

}

/**
 * Average of one channel (default G, roughness; 0-1) of the roughness map over the texels that hold skin: the albedo map tells which
 * (the unused UV space around the islands is near black there, and any value in the roughness map).
 * Falls back to the plain channel mean without an albedo map; null if the images can't be read.
 */
function skinRoughnessMean( roughTex, albedoTex, channel = 1 ) {

	if ( ! albedoTex ) return textureChannelMean( roughTex, channel );
	try {

		const S = 128;
		const read = ( tex ) => {

			const c = new OffscreenCanvas( S, S );
			const g = c.getContext( '2d' );
			g.drawImage( tex.image, 0, 0, S, S );
			return g.getImageData( 0, 0, S, S ).data;

		};

		const r = read( roughTex ), a = read( albedoTex );
		let sum = 0, n = 0;
		for ( let i = 0; i < a.length; i += 4 ) {

			if ( a[ i + 3 ] < 128 || a[ i ] + a[ i + 1 ] + a[ i + 2 ] < 60 ) continue; // empty UV space
			sum += r[ i + channel ];
			n ++;

		}

		return n > 100 ? sum / n / 255 : textureChannelMean( roughTex, channel );

	} catch {

		return null;

	}

}

/**
 * Typical skin colour of an albedo texture (linear RGB): the geometric mean of the texels that hold
 * skin, i.e. skipping the black unused UV space around the islands. Null if the image can't be read
 * (e.g. GPU-compressed textures).
 */
function skinAlbedoMean( tex ) {

	try {

		const S = 128;
		const c = new OffscreenCanvas( S, S );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, S, S );
		const d = g.getImageData( 0, 0, S, S ).data;
		const lin = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
		const sum = [ 0, 0, 0 ];
		let n = 0;
		for ( let i = 0; i < d.length; i += 4 ) {

			if ( d[ i + 3 ] < 128 || d[ i ] + d[ i + 1 ] + d[ i + 2 ] < 60 ) continue; // empty UV space
			for ( let k = 0; k < 3; k ++ ) sum[ k ] += Math.log( Math.max( lin( d[ i + k ] ), 1e-4 ) );
			n ++;

		}

		return n > 100 ? sum.map( ( v ) => Math.exp( v / n ) ) : null;

	} catch {

		return null;

	}

}

/**
 * Exports from Unreal / MetaHuman / DCC pipelines arrive with glTF materials that only
 * approximate the original shaders (and often contain hacks such as "emissive = albedo"
 * to fake brightness in simple viewers). This module classifies every material of a
 * character by role and rebuilds it with a shading model suited to that role.
 */

const ROLE_RULES = [
	[ 'hidden', /(^|[^a-z])hide|invisible|proxy|collision/i ],
	[ 'eyeOcclusion', /occlusion|tearline|eye_?edge|eyeshell|eye_?shell/i ],
	[ 'hairCard', /lash|brow|hair|beard|goatee|stubble|sideburn|mustache|moustache|fuzz|peach/i ],
	[ 'eye', /eye|iris|cornea|sclera/i ],
	[ 'mouth', /teeth|tooth|tongue|gum|mouth|saliva/i ],
	[ 'skin', /skin|head|face|body|torso|arm|leg|hand|feet|foot|neck/i ]
];

export function classifyMaterial( material ) {

	const name = material.name || '';
	if ( material.opacity !== undefined && material.opacity < 0.01 && material.transparent ) return 'hidden';
	// MetaHuman card exports name the materials "Blind" / "Clip" / "Blend": the texture tells (T_Hair_C,
	// T_Facial_Goatee_L_Wavy_C, ...)
	const cutOut = material.transparent || material.alphaTest > 0;
	if ( cutOut && /hair|facial_|beard|goatee|mustache|moustache|brow/i.test( material.map?.name ?? '' ) ) return 'hairCard';
	for ( const [ role, re ] of ROLE_RULES ) if ( re.test( name ) ) return role;
	return 'surface';

}

const sameImage = ( a, b ) => a && b && ( a === b || ( a.source && a.source === b.source ) );

function baseParams( src ) {

	const p = {
		name: src.name,
		map: src.map,
		color: src.color.clone(),
		normalMap: src.normalMap,
		normalScale: src.normalScale ? src.normalScale.clone() : new THREE.Vector2( 1, 1 ),
		roughnessMap: src.roughnessMap,
		metalnessMap: src.metalnessMap,
		roughness: src.roughness ?? 1,
		metalness: src.metalness ?? 0,
		aoMap: src.aoMap,
		aoMapIntensity: src.aoMapIntensity ?? 1,
		side: src.side
	};
	for ( const k in p ) if ( p[ k ] == null ) delete p[ k ];
	return p;

}

function keepRealEmissive( src, params ) {

	// The "emissive = base colour" trick makes everything glow flat: drop it.
	// A genuine emissive texture (different image) is preserved.
	if ( src.emissiveMap && ! sameImage( src.emissiveMap, src.map ) ) {

		params.emissiveMap = src.emissiveMap;
		params.emissive = src.emissive.clone();
		params.emissiveIntensity = src.emissiveIntensity;

	}

	return params;

}

function simpleEyeMaterial( p ) {

	const m = new THREE.MeshPhysicalNodeMaterial( p );
	m.roughness = 0.35;
	m.roughnessMap = null;
	m.metalness = 0;
	// Wet cornea: a glossy coat that follows the smooth eyeball, not the iris normal map.
	m.clearcoat = 1;
	m.clearcoatRoughness = 0.015;
	m.ior = 1.376;
	m.side = THREE.FrontSide;
	return m;

}

function buildMaterial( role, src, geometry = null ) {

	const p = baseParams( src );

	switch ( role ) {

		case 'skin': {

			const m = new SkinMaterial( keepRealEmissive( src, p ) );
			skinInfo.textureRoughness = ( src.roughnessMap ? skinRoughnessMean( src.roughnessMap, src.map ) : null ) ?? 1;
			skinInfo.textureRoughness *= src.roughness ?? 1;
			m.setTextureRoughness( skinInfo.textureRoughness );
			// MetaHuman's packed SRMF map: its R channel is per-texel specular (cavity)
			if ( /srmf/i.test( `${ src.roughnessMap?.name ?? '' } ${ src.roughnessMap?.image?.src ?? '' }` ) ) {

				const mean = skinRoughnessMean( src.roughnessMap, src.map, 0 );
				if ( mean ) m.setSpecularMap( mean );

			}

			m.ior = 1.4; // F0 ≈ 0.028, Unreal skin specular 0.35
			m.specularIntensity = 1;
			// pivot for the skin contrast control: the texture's typical skin colour
			const mean = src.map ? skinAlbedoMean( src.map ) : null;
			if ( mean ) {

				const c = src.color ?? { r: 1, g: 1, b: 1 };
				m.setAlbedoMean( mean[ 0 ] * c.r, mean[ 1 ] * c.g, mean[ 2 ] * c.b );

			}
			m.side = THREE.FrontSide;
			return m;

		}

		case 'eye': {

			// refracting cornea + recessed iris (needs prepareEyeGeometry, see upgradeCharacter)
			const m = new EyeMaterial( p );
			m.roughnessMap = null;
			m.side = THREE.FrontSide;
			m.userData.fallback = simpleEyeMaterial( p );
			return m;

		}

		case 'eyeOcclusion': {

			// Soft darkening around the eye socket; multiplies what is behind it.
			const m = new THREE.MeshBasicNodeMaterial( {
				name: src.name,
				map: src.map,
				color: 0x000000,
				transparent: true,
				opacity: Math.min( src.opacity ?? 1, 1 ),
				depthWrite: false
			} );
			return m;

		}

		case 'hairCard': {

			// cards: two-layer (clip + blend) strand shading, see HairCards.js
			const card = buildHairCardMaterial( src );
			if ( card ) return card;

			// lashes, peach fuzz
			const m = new THREE.MeshPhysicalNodeMaterial( p );
			m.metalness = 0;
			m.roughness = Math.max( p.roughness, 0.45 );
			m.side = THREE.DoubleSide;
			// Dithered alpha resolved by TRAA: correct sorting, crisp strands, no blending artefacts.
			m.alphaHash = true;
			m.transparent = false;
			m.depthWrite = true;
			m.opacity = src.opacity; // glTF alpha factors > 1 are a coverage boost
			m.alphaMap = null;
			// strands are seen edge-on: a full-strength dielectric Fresnel turns them white
			m.specularIntensity = 0.25;
			m.roughness = Math.max( m.roughness, 0.6 );
			return m;

		}

		case 'mouth': {

			if ( geometry && /teeth|tooth|mouth/i.test( `${src.name} ${src.map?.name ?? ''}` ) ) return new TeethMaterial( p, geometry );
			const m = new THREE.MeshPhysicalNodeMaterial( p );
			m.roughness = 0.28;
			m.metalness = 0;
			m.ior = 1.45;
			m.side = THREE.FrontSide;
			return m;

		}

		default: {

			// a metalness map means metal only where it says so: per texel in ClothMaterial
			const looksMetal = ( src.metalness ?? 0 ) > 0.5 && ! src.metalnessMap;
			// clothing (opaque / alpha-tested, non-metal): per-texel fabric vs hard-part shading
			if ( ! looksMetal && ! src.transparent ) {

				const m = new ClothMaterial( keepRealEmissive( src, p ), src );
				if ( /(^|[^a-z])fur/i.test( src.name ) ) {

					// fur cards: dithered coverage resolved by TRAA (soft tips) instead of a hard cut-out
					m.alphaHash = true;
					m.alphaTest = 0;
					m.side = THREE.DoubleSide;

				} else if ( src.alphaTest > 0 ) m.alphaTest = src.alphaTest;
				return m;

			}

			const m = new THREE.MeshPhysicalNodeMaterial( keepRealEmissive( src, p ) );
			if ( ! looksMetal ) {

				// Fabric rim response tinted by the fabric itself (a white sheen greys colours out,
				// which is what made the jacket look washed-out next to Unreal).
				m.sheen = 0.6;
				m.sheenRoughness = 0.8;
				m.sheenColor = new THREE.Color( 1, 1, 1 );
				m.sheenColorMap = p.map ?? null;
				m.specularIntensity = 0.5;

			}

			if ( src.transparent ) {

				m.transparent = true;
				m.opacity = src.opacity;
				m.depthWrite = false;

			}

			if ( src.alphaTest > 0 ) m.alphaTest = src.alphaTest;
			return m;

		}

	}

}

/**
 * Upgrades all meshes of a loaded character in place.
 * Returns a summary { byRole, materials } for the UI.
 */
export function upgradeCharacter( root, { maxAnisotropy = 8 } = {} ) {

	const cache = new Map();
	const byRole = {};
	const materials = [];

	root.traverse( ( obj ) => {

		if ( ! obj.isMesh ) return;

		const geo = obj.geometry;

		// Some exports (teeth on MetaHumans) ship without normals.
		if ( ! geo.attributes.normal ) geo.computeVertexNormals();

		const convert = ( src ) => {

			if ( cache.has( src ) ) return cache.get( src );

			const role = classifyMaterial( src );
			const mat = role === 'hidden' ? null : buildMaterial( role, src, geo );

			if ( mat ) {

				mat.userData.role = role;
				for ( const key of [ 'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap' ] ) {

					if ( mat[ key ] ) mat[ key ].anisotropy = maxAnisotropy;

				}

				materials.push( mat );

			}

			byRole[ role ] = ( byRole[ role ] || 0 ) + 1;
			const entry = { role, mat };
			cache.set( src, entry );
			return entry;

		};

		const src = Array.isArray( obj.material ) ? obj.material[ 0 ] : obj.material;
		const { role, mat } = convert( src );

		if ( role === 'hidden' ) {

			obj.visible = false;
			return;

		}

		obj.material = mat;
		if ( mat.isEyeMaterial && ! prepareEyeGeometry( geo ) ) {

			obj.material = mat.userData.fallback;
			obj.material.userData.role = role;

		}
		obj.userData.role = role;
		// eyelashes are too fine for the shadow map: their shadow only shows up as dark streaks on the
		// eyes and lids
		const isLash = /lash/i.test( `${src.name} ${obj.name}` );
		obj.castShadow = role !== 'eyeOcclusion' && ! isLash;
		obj.receiveShadow = true;
		if ( role === 'eyeOcclusion' ) obj.renderOrder = 2;
		if ( obj.isSkinnedMesh || obj.morphTargetInfluences ) obj.frustumCulled = false;
		// the blend layer of hair cards is translucent: the clip layer casts the shadow
		if ( mat.isHairCardMaterial && mat.blend ) obj.castShadow = false;
		// fur cards: thousands of overlapping cards shadowing each other turned the whole collar near
		// black (the cards are coarse, so it isn't soft self-shadowing); GTAO still darkens its depths
		if ( /(^|[^a-z])fur/i.test( src.name ) ) obj.castShadow = false;

	} );

	addClipLayers( root );
	bindMouthCavity( root );
	return { byRole, materials };

}
