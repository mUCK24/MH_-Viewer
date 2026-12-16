import * as THREE from 'three/webgpu';
import { PhysicalLightingModel } from 'three/webgpu';
import {
	texture, uniform, float, vec3, vec4, mix, smoothstep, max, min, luminance, positionGeometry, normalView, positionViewDirection,
	uv, select, diffuseContribution, BRDF_Lambert, normalViewGeometry
} from 'three/tsl';

/**
 * Teeth, gums and tongue (MetaHuman mouth atlas: teeth + gums along the top, tongue and palate
 * below, colour only; the exports have no normals, roughness or AO for it).
 *
 * - Cavity occlusion: light and reflections fade with depth into the mouth, measured along the
 *   head's forward axis on the rest pose (front of the incisors = 0, back of the molars / tongue
 *   = 1), so it follows the jaw. Without it the mouth reflects the whole studio environment and the
 *   teeth look like polished metal.
 * - Enamel vs soft tissue, per texel by colour (enamel is pale and unsaturated): satin enamel
 *   (roughness ~0.3, F0 0.04, a whiteness control) and wet gums / tongue.
 * - Soft tissue (gums, tongue) scatters light: a red-tinted wrapped diffuse like the skin's.
 * - Tongue (its own UV island, the atlas' lower left): darker, shadowed by the palate and upper
 *   teeth above it, and wet: low roughness broken up by the papillae (the texture's light speckle,
 *   rougher) so its highlights sparkle instead of one smooth rubbery sheen; water-like F0 (~0.02).
 */
export const teethParams = {
	brightness: uniform( 1 ),
	teethBrightness: uniform( 1 ), // the teeth alone (not gums / tongue); also on Unreal's baked maps
	whiteness: uniform( 0.4 ), // enamel towards a clean ivory (0 = as painted)
	gloss: uniform( 0.5 ), // 0 = matte, 1 = wet
	mouthShadow: uniform( 0.85 ), // darkness at the back of the mouth (0 = none)
	scatter: uniform( 0.6 ), // soft tissue light bleed (gums, tongue)
	tongueBrightness: uniform( 0.7 ),
	tongueWetness: uniform( 0.6 ), // 0 = dry and matte, 1 = glistening
	tongueShadow: uniform( 0.5 ) // shadow of the palate / upper teeth on the tongue
};

const SCATTER_TINT = new THREE.Color( 1, 0.32, 0.22 );

class TeethLightingModel extends PhysicalLightingModel {

	constructor( soft, ...flags ) {

		super( ...flags );
		this.soft = soft;

	}

	direct( input, builder ) {

		super.direct( input, builder );

		// wrapped diffuse on gums / tongue: the extra (N.L + w) / (1 + w) over Lambert, blood-tinted
		const { lightDirection, lightColor, reflectedLight } = input;
		const w = teethParams.scatter.mul( this.soft ).mul( 0.6 );
		const NL = normalView.dot( lightDirection );
		const extra = NL.add( w ).div( w.add( 1 ) ).clamp().sub( NL.clamp() ).max( 0 );
		const tint = vec3( SCATTER_TINT.r, SCATTER_TINT.g, SCATTER_TINT.b );
		reflectedLight.directDiffuse.addAssign( lightColor.mul( extra ).mul( tint ).mul( BRDF_Lambert( { diffuseColor: diffuseContribution } ) ) );

	}

}

/** Mean linear luminance of the tongue island (u < 0.45, v > 0.38) of the mouth atlas. */
function tongueMeanLuminance( tex ) {

	try {

		const S = 256;
		const c = new OffscreenCanvas( S, S );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, S, S );
		const d = g.getImageData( 0, Math.round( S * 0.38 ), Math.round( S * 0.45 ), Math.round( S * 0.62 ) ).data;
		const lin = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
		let sum = 0, n = 0;
		for ( let i = 0; i < d.length; i += 4 ) {

			const l = 0.2126 * lin( d[ i ] ) + 0.7152 * lin( d[ i + 1 ] ) + 0.0722 * lin( d[ i + 2 ] );
			if ( l < 0.01 ) continue; // empty atlas space
			sum += l;
			n ++;

		}

		return n > 50 ? sum / n : 0.15;

	} catch {

		return 0.15;

	}

}

const IVORY = new THREE.Color( 0.86, 0.82, 0.74 ); // linear

export class TeethMaterial extends THREE.MeshPhysicalNodeMaterial {

	static get type() {

		return 'TeethMaterial';

	}

	/**
	 * @param {object} params MeshPhysicalMaterial parameters (from the glTF material)
	 * @param {THREE.BufferGeometry} geometry the mouth mesh (its rest pose sets the cavity depth)
	 * @param {object} [maps] Unreal's baked teeth maps { color, normal, srm } (TeethMaps.js)
	 */
	constructor( params, geometry, maps = null ) {

		super( params );
		this.isTeethMaterial = true;
		const P = teethParams;

		// cavity depth from the rest-pose extent along +z (the characters face +z)
		const pos = geometry.attributes.position;
		let zMin = Infinity, zMax = - Infinity;
		for ( let i = 0; i < pos.count; i ++ ) {

			const z = pos.getZ( i );
			zMin = Math.min( zMin, z );
			zMax = Math.max( zMax, z );

		}

		// uniforms, not constants: every character's teeth then compile to the same shader (one pipeline)
		const depth = uniform( zMax ).sub( positionGeometry.z ).div( uniform( Math.max( zMax - zMin, 1e-6 ) ) ).clamp( 0, 1 );
		// the visible part of an open mouth (incisors, canines, tongue tip) is only the front ~30 %:
		// the falloff starts at the incisors and is near black half way back
		const open = smoothstep( 0, 0.45, depth ).oneMinus().pow( 1.5 );
		const cavity = mix( float( 1 ), open.mul( 0.94 ).add( 0.06 ), P.mouthShadow );

		this.sourceParams = params;
		this.ior = 1.5;
		if ( maps ) {

			this.setupUnrealMaps( maps, params, cavity, open );
			return;

		}

		const base = params.map ? texture( params.map ).rgb : vec3( 0.8 );
		const hi = max( base.r, max( base.g, base.b ) ), lo = min( base.r, min( base.g, base.b ) );
		// enamel: pale, unsaturated and warm-neutral (g close to r); pale gum patches are pink (linear g / r ~0.5, teeth ~0.75)
		const enamel = smoothstep( 0.3, 0.42, lo.div( hi.max( 1e-4 ) ) ).mul( smoothstep( 0.03, 0.12, luminance( base ) ) ).mul( smoothstep( 0.6, 0.7, base.g.div( base.r.max( 1e-4 ) ) ) );

		// the tongue's UV island; its papillae are the light speckle of its texture
		const tongue = select( uv().y.greaterThan( 0.38 ).and( uv().x.lessThan( 0.45 ) ), float( 1 ), float( 0 ) );
		const tongueMean = params.map ? tongueMeanLuminance( params.map ) : 0.15;
		const papillae = smoothstep( 0.9, 1.4, luminance( base ).div( tongueMean ) );
		const tongueLight = mix( float( 1 ), P.tongueBrightness.mul( mix( float( 1 ), float( 0.5 ), P.tongueShadow ) ), tongue );

		const whitened = mix( base, vec3( IVORY.r, IVORY.g, IVORY.b ).mul( luminance( base ).div( 0.45 ).clamp( 0.3, 1.2 ) ), P.whiteness.mul( enamel ) );
		const teethLight = mix( float( 1 ), P.teethBrightness, enamel );
		this.colorNode = vec4( whitened.mul( P.brightness ).mul( teethLight ).mul( cavity ).mul( tongueLight ).clamp( 0, 1 ), 1 );
		this.soft = enamel.oneMinus();

		// enamel: satin, gums: moist, tongue: wet with rough papillae; reflections fade into the cavity
		const tongueRough = mix( mix( 0.55, 0.18, P.tongueWetness ), float( 0.65 ), papillae.mul( 0.7 ) );
		const rough = mix( mix( mix( 0.6, 0.32, P.gloss ), mix( 0.65, 0.35, P.gloss ), enamel.oneMinus() ), tongueRough, tongue );
		this.roughnessNode = rough;
		this.metalnessNode = float( 0 );
		// Even the front of the mouth only sees a slit of the environment between the lips, and
		// surfaces seen edge-on (the lower teeth's fronts from above) sit right behind a lip: their
		// grazing Fresnel reflection read as a silver band under the teeth.
		const lips = mix( float( 1 ), float( 0.4 ), P.mouthShadow );
		const facing = smoothstep( 0.05, 0.5, normalView.dot( positionViewDirection ).abs() );
		const tongueSpec = mix( 0.15, 0.5, P.tongueWetness ).mul( papillae.mul( 0.6 ).oneMinus() ).mul( mix( float( 1 ), float( 0.5 ), P.tongueShadow ) );
		const spec = mix( mix( 0.15, 0.6, enamel ), tongueSpec, tongue );
		this.specularIntensityNode = cavity.mul( cavity ).mul( lips ).mul( mix( 1, facing, P.mouthShadow ) ).mul( spec );
		this.aoNode = cavity.mul( lips ).mul( mix( float( 1 ), float( 0.6 ), tongue.mul( P.tongueShadow ) ) );

	}

	/**
	 * Unreal's M_teeth_unified in its baked mode (MI_Teeth_Baked), from the character's own maps
	 * (TeethMaps.js): T_Teeth_BC (colour with the mouth occlusion baked in), T_Teeth_N (DirectX) and
	 * T_Teeth_SRM (R specular, G roughness; B carries T_Teeth_Masks_001's teeth mask).
	 *
	 * - Specular = SRM.R (Unreal F0 = 0.08 · specular, so specularIntensity = 2 · R at ior 1.5),
	 *   times Unreal's "Dim Reflections": the reflection of the view about the vertex normal must
	 *   point back towards the camera, smoothstep( 0, 0.05, 2 (N·V)² − 1 ), so faces turned more
	 *   than ~45° away (seen behind the lips) lose their highlight.
	 * - Roughness = SRM.G.
	 * - Subsurface profile (SSP_teeth_unified) on the soft tissue only: the wrap scatter of the
	 *   painted path on 1 − teeth mask.
	 * - Unreal has occlusion from the lips for the sky light; here the cavity depth still fades the
	 *   environment light (Mouth shadow). Teeth bright scales the teeth; the other sliders, tuned
	 *   for the painted atlas, don't apply.
	 */
	setupUnrealMaps( maps, params, cavity, open ) {

		const P = teethParams;
		const srm = texture( maps.srm );
		this.map = maps.color;
		this.color.set( 1, 1, 1 );
		// Teeth bright scales the teeth (Unreal's teeth mask) only
		this.colorNode = vec4( texture( maps.color ).rgb.mul( mix( float( 1 ), P.teethBrightness, srm.b ) ).clamp( 0, 1 ), 1 );
		this.soft = srm.b.oneMinus().mul( 0.6 );

		this.roughnessNode = srm.g;
		this.metalnessNode = float( 0 );
		this.roughnessMap = this.metalnessMap = null;

		// the glTF normal map is OpenGL (green down the glTF uv): Unreal's is DirectX
		this.normalMap = maps.normal;
		this.normalScale = ( params.normalScale ?? new THREE.Vector2( 1, 1 ) ).clone();
		this.normalScale.y *= - 1;

		const NV = normalViewGeometry.dot( positionViewDirection );
		const dim = smoothstep( 0, 0.05, NV.mul( NV ).mul( 2 ).sub( 1 ) );
		this.specularIntensityNode = srm.r.mul( 2 ).mul( dim ).mul( cavity );
		this.specularColorNode = vec3( 1 );
		// the baked colour carries Unreal's mouth occlusion for direct light; the environment also
		// fades with the depth (the lips occlude it), less than on the painted atlas
		this.aoNode = mix( float( 1 ), open.mul( 0.85 ).add( 0.15 ), P.mouthShadow );

	}

	setupLightingModel() {

		return new TeethLightingModel( this.soft, this.useClearcoat, this.useSheen, this.useIridescence, this.useAnisotropy, this.useTransmission, this.useDispersion, this.useRetroreflection );

	}

}

/**
 * The head mesh's mouth bag (the inside of the lips and cheeks) needs the same cavity darkening,
 * or its wet skin highlight shows as a silver rim round the teeth. Its vertices are its UV islands
 * (the MetaHuman head layout's top corners) that also sit round the teeth on the rest pose; each
 * gets the darkness at its depth, handed to the skin material as a per-vertex texture. (Geometry
 * alone can't tell it apart: the inner lips sit in front of the incisors, facing up and out.)
 */
export function bindMouthCavity( root ) {

	let teeth = null, head = null;
	root.updateMatrixWorld( true );
	root.traverse( ( o ) => {

		if ( ! o.isMesh ) return;
		if ( o.material?.isTeethMaterial ) teeth = o;
		if ( ! o.material?.isSkinMaterial ) return;
		// the face has the morph targets; a body in the skin shader (BodySkin) can have more vertices
		const rank = ( m ) => ( m.geometry.morphAttributes.position?.length ? 1e9 : 0 ) + m.geometry.attributes.position.count;
		if ( ! head || rank( o ) > rank( head ) ) head = o;

	} );
	if ( ! teeth || ! head ) return;

	// teeth extent in the head mesh's space
	const toHead = head.matrixWorld.clone().invert().multiply( teeth.matrixWorld );
	const tp = teeth.geometry.attributes.position, box = new THREE.Box3(), v = new THREE.Vector3();
	for ( let i = 0; i < tp.count; i ++ ) box.expandByPoint( v.fromBufferAttribute( tp, i ).applyMatrix4( toHead ) );
	const size = box.getSize( new THREE.Vector3() ), centre = box.getCenter( new THREE.Vector3() );

	const pos = head.geometry.attributes.position, uv = head.geometry.attributes.uv, nrm = head.geometry.attributes.normal;
	if ( ! uv ) return;
	const n = pos.count, W = 1024, H = Math.ceil( n / W );
	const data = new Float32Array( W * H );
	const p = new THREE.Vector3();
	const front = box.max.z, lipDepth = size.z * 0.2;
	let count = 0;
	for ( let i = 0; i < n; i ++ ) {

		p.fromBufferAttribute( pos, i );

		// the lips' inner (wet) faces, part of the face island: round the slit in front of the
		// incisors, facing vertically and not forwards (the outer lips face forwards, the mouth
		// corners sideways). Shaded by the other lip: up to 3/4 dark.
		if ( nrm && Math.abs( p.x - centre.x ) < size.x * 0.5 && Math.abs( p.y - centre.y ) < size.y * 0.5 && p.z < front + lipDepth && p.z > front - lipDepth ) {

			if ( Math.abs( nrm.getY( i ) ) > 0.6 && nrm.getZ( i ) < 0.25 ) {

				data[ i ] = 0.75 * Math.min( 1, ( front + lipDepth - p.z ) / lipDepth );
				count ++;
				continue;

			}

		}

		// MetaHuman head UVs keep the mouth bag in two islands at the top corners (glTF v down)
		const u = uv.getX( i );
		if ( uv.getY( i ) > 0.08 || ( u > 0.12 && u < 0.88 ) ) continue;
		// and it must sit round the teeth (other head layouts use those corners for other things)
		if ( p.z > box.max.z + size.z * 0.15 || p.z < box.min.z - size.z * 0.3 ) continue;
		if ( Math.abs( p.x - centre.x ) > size.x * 0.8 || Math.abs( p.y - centre.y ) > size.y ) continue;
		// mostly dark already at the inner lips (shadowed by the lips, their wet highlight read as a silver
		// rim round the teeth), near black half way back
		const depth = Math.min( 1, Math.max( 0, ( box.max.z - p.z ) / size.z ) );
		const t = Math.min( 1, depth / 0.45 ), s = t * t * ( 3 - 2 * t );
		data[ i ] = 0.8 + 0.2 * s;
		count ++;

	}

	if ( ! count ) return;
	const tex = new THREE.DataTexture( data, W, H, THREE.RedFormat, THREE.FloatType );
	tex.needsUpdate = true;
	head.material.setMouthCavity( tex );

}
