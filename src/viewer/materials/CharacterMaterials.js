import * as THREE from 'three/webgpu';
import { float, mrt, texture, vec3, vec4 } from 'three/tsl';
import { SkinMaterial, skinInfo } from './SkinMaterial.js';
import { EyeMaterial } from './EyeMaterial.js';
import { prepareEyeGeometry } from '../eyes/EyeGeometry.js';
import { buildHairCardMaterial, addClipLayers } from '../hair/HairCards.js';
import { ClothMaterial } from './ClothMaterial.js';
import { TeethMaterial, bindMouthCavity } from './TeethMaterial.js';
import { LashMaterial } from './LashMaterial.js';

/**
 * Each mesh's material as GLTFLoader made it (three.js's standard MeshStandard / MeshPhysical),
 * before upgradeCharacter replaced it: the 'standard' render mode shows these for comparison.
 * Meshes added later (card clip copies) have none.
 */
export const gltfMaterials = new WeakMap();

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
 * Texel offsets (RGBA, 128² readback) of an albedo map that hold skin: not the near-black unused UV
 * space around the islands, and not painted hair (some head maps, e.g. CineMale02's, have the
 * hairline and brows painted in: luminance under 0.2 of the median). Same rule in
 * scripts/ktx2-textures.mjs, which stores the means of KTX2 maps.
 */
function skinTexels( a ) {

	const lin = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
	const luma = ( i ) => 0.2126 * lin( a[ i ] ) + 0.7152 * lin( a[ i + 1 ] ) + 0.0722 * lin( a[ i + 2 ] );
	const texels = [];
	for ( let i = 0; i < a.length; i += 4 ) if ( ! ( a[ i + 3 ] < 128 || a[ i ] + a[ i + 1 ] + a[ i + 2 ] < 60 ) ) texels.push( i );
	if ( texels.length === 0 ) return texels;
	const median = texels.map( luma ).sort( ( x, y ) => x - y )[ texels.length >> 1 ];
	return texels.filter( ( i ) => luma( i ) > 0.2 * median );

}

/**
 * Average roughness (glTF G channel, 0-1; or another channel) over the texels that hold skin: the albedo map tells which
 * (the unused UV space around the islands is near black there, and any value in the roughness map).
 * Falls back to the plain channel mean without an albedo map; null if the images can't be read.
 * A KTX2 map carries its means (`userData.skinMeans`, from its glTF image extras).
 */
export function skinRoughnessMean( roughTex, albedoTex, channel = 1 ) {

	// KTX2 textures (scripts/ktx2-textures.mjs) can't be read back: the script stored the means
	const stored = roughTex.userData?.skinMeans?.[ channel ];
	if ( stored !== undefined ) return stored;
	if ( ! albedoTex ) return textureChannelMean( roughTex, channel );
	try {

		const S = 128;
		const read = ( tex ) => {

			const c = new OffscreenCanvas( S, S );
			const g = c.getContext( '2d' );
			g.drawImage( tex.image, 0, 0, S, S );
			return g.getImageData( 0, 0, S, S ).data;

		};

		const r = read( roughTex ), texels = skinTexels( read( albedoTex ) );
		let sum = 0;
		for ( const i of texels ) sum += r[ i + channel ];
		return texels.length > 100 ? sum / texels.length / 255 : textureChannelMean( roughTex, channel );

	} catch {

		return null;

	}

}

/**
 * Typical skin colour of an albedo texture (linear RGB): the geometric mean of the texels that hold
 * skin (skinTexels: no unused UV space, no painted hair). Null if the image can't be read
 * (e.g. GPU-compressed textures).
 */
export function skinAlbedoMean( tex ) {

	if ( tex.userData?.skinAlbedoMean ) return tex.userData.skinAlbedoMean; // KTX2, see skinRoughnessMean
	try {

		const S = 128;
		const c = new OffscreenCanvas( S, S );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, S, S );
		const d = g.getImageData( 0, 0, S, S ).data;
		const lin = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
		const texels = skinTexels( d );
		const sum = [ 0, 0, 0 ];
		for ( const i of texels ) for ( let k = 0; k < 3; k ++ ) sum[ k ] += Math.log( Math.max( lin( d[ i + k ] ), 1e-4 ) );
		return texels.length > 100 ? sum.map( ( v ) => Math.exp( v / texels.length ) ) : null;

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
			// a MetaHuman SRM(F) map as roughness texture (scripts/strip-glb.mjs --srm): R = specular
			if ( src.userData?.packedSpecular === 'r' && src.roughnessMap ) m.setPackedSpecular( skinRoughnessMean( src.roughnessMap, src.map, 0 ) );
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

			// refracting cornea + recessed iris, on a generated eyeball (see upgradeCharacter)
			const m = new EyeMaterial( p );
			m.roughnessMap = null;
			m.side = THREE.FrontSide;
			m.userData.fallback = simpleEyeMaterial( p );
			return m;

		}

		case 'eyeOcclusion': {

			// Soft darkening around the eye socket: multiplies what is behind it, the light the skin scatter
			// pass works on as well. Only for heads without lid outlines (eyes/TearLine.js)
			const m = new THREE.MeshBasicNodeMaterial( { name: src.name, transparent: true, depthWrite: false } );
			const shade = ( src.map ? texture( src.map ).a : float( 1 ) ).mul( Math.min( src.opacity ?? 1, 1 ) ).oneMinus();
			m.colorNode = vec3( shade );
			m.blending = THREE.CustomBlending;
			m.blendSrc = m.blendSrcAlpha = THREE.ZeroFactor;
			m.blendDst = THREE.SrcColorFactor;
			m.blendDstAlpha = THREE.OneFactor;
			m.mrtNode = mrt( { diffuseColor: vec4( 1 ), sss: vec4( vec3( shade ), 1 ) } );
			return m;

		}

		case 'hairCard': {

			// cards: two-layer (clip + blend) strand shading, see HairCards.js
			const card = buildHairCardMaterial( src );
			if ( card ) return card;

			// lashes: their own material with the Look tab's Lashes controls (glTF alpha factors > 1 are a coverage boost)
			if ( /lash/i.test( `${src.name} ${src.map?.name ?? ''}` ) ) return new LashMaterial( { ...p, opacity: src.opacity } );

			// peach fuzz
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

			// a baked outfit atlas (emissive = base colour) mixes fabric and metal: its metallic map decides per texel
			const outfitAtlas = src.metalnessMap && sameImage( src.emissiveMap, src.map );
			const looksMetal = ( src.metalness ?? 0 ) > 0.5 && ! outfitAtlas;
			// clothing (opaque / alpha-tested, non-metal): per-texel fabric vs hard-part shading
			if ( ! looksMetal && ! src.transparent ) {

				const m = new ClothMaterial( keepRealEmissive( src, p ), src );
				if ( src.alphaTest > 0 ) m.alphaTest = src.alphaTest;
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
export function upgradeCharacter( root, { maxAnisotropy = 8, eyeRig = null } = {} ) {

	const eyeMeshes = [];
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
		gltfMaterials.set( obj, src );
		const { role, mat } = convert( src );

		if ( role === 'hidden' ) {

			obj.visible = false;
			return;

		}

		obj.material = mat;
		if ( mat.isEyeMaterial ) eyeMeshes.push( obj );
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

	} );

	// the file's eyeballs give way to generated ones that turn with the gaze (eyes/EyeRig.js); those that
	// can't be replaced keep their mesh, or a plain material when they don't look like eyeballs
	for ( const obj of eyeMeshes ) {

		const eyeball = eyeRig?.replace( obj );
		if ( eyeball ) gltfMaterials.set( eyeball, gltfMaterials.get( obj ) );
		else if ( ! prepareEyeGeometry( obj.geometry ) ) {

			const { fallback } = obj.material.userData, { role } = obj.userData;
			obj.material = fallback;
			obj.material.userData.role = role;

		}

	}

	if ( eyeRig?.addLids( root ) ) root.traverse( ( o ) => {

		if ( o.userData.role !== 'eyeOcclusion' ) return;
		o.userData.standardOnly = true;
		o.visible = false;

	} );

	addClipLayers( root );
	bindMouthCavity( root );
	return { byRole, materials };

}
