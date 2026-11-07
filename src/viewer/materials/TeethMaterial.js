import * as THREE from 'three/webgpu';
import { texture, uniform, float, vec3, vec4, mix, smoothstep, max, min, luminance, positionGeometry, normalView, positionViewDirection } from 'three/tsl';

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
 */
export const teethParams = {
	brightness: uniform( 1 ),
	whiteness: uniform( 0.4 ), // enamel towards a clean ivory (0 = as painted)
	gloss: uniform( 0.5 ), // 0 = matte, 1 = wet
	mouthShadow: uniform( 0.85 ) // darkness at the back of the mouth (0 = none)
};

const IVORY = new THREE.Color( 0.86, 0.82, 0.74 ); // linear

export class TeethMaterial extends THREE.MeshPhysicalNodeMaterial {

	static get type() {

		return 'TeethMaterial';

	}

	/**
	 * @param {object} params MeshPhysicalMaterial parameters (from the glTF material)
	 * @param {THREE.BufferGeometry} geometry the mouth mesh (its rest pose sets the cavity depth)
	 */
	constructor( params, geometry ) {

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

		const depth = float( zMax ).sub( positionGeometry.z ).div( Math.max( zMax - zMin, 1e-6 ) ).clamp( 0, 1 );
		// the visible part of an open mouth (incisors, canines, tongue tip) is only the front ~30 %:
		// the falloff starts at the incisors and is near black half way back
		const open = smoothstep( 0, 0.45, depth ).oneMinus().pow( 1.5 );
		const cavity = mix( float( 1 ), open.mul( 0.94 ).add( 0.06 ), P.mouthShadow );

		const base = params.map ? texture( params.map ).rgb : vec3( 0.8 );
		const hi = max( base.r, max( base.g, base.b ) ), lo = min( base.r, min( base.g, base.b ) );
		// enamel: pale, unsaturated and warm-neutral (g close to r); pale gum patches are pink (linear g / r ~0.5, teeth ~0.75)
		const enamel = smoothstep( 0.3, 0.42, lo.div( hi.max( 1e-4 ) ) ).mul( smoothstep( 0.03, 0.12, luminance( base ) ) ).mul( smoothstep( 0.6, 0.7, base.g.div( base.r.max( 1e-4 ) ) ) );

		const whitened = mix( base, vec3( IVORY.r, IVORY.g, IVORY.b ).mul( luminance( base ).div( 0.45 ).clamp( 0.3, 1.2 ) ), P.whiteness.mul( enamel ) );
		this.colorNode = vec4( whitened.mul( P.brightness ).mul( cavity ).clamp( 0, 1 ), 1 );

		// enamel: satin, soft tissue: wet; reflections fade into the cavity
		const rough = mix( mix( 0.6, 0.32, P.gloss ), mix( 0.65, 0.35, P.gloss ), enamel.oneMinus() );
		this.roughnessNode = rough;
		this.metalnessNode = float( 0 );
		// Even the front of the mouth only sees a slit of the environment between the lips, and
		// surfaces seen edge-on (the lower teeth's fronts from above) sit right behind a lip: their
		// grazing Fresnel reflection read as a silver band under the teeth.
		const lips = mix( float( 1 ), float( 0.4 ), P.mouthShadow );
		const facing = smoothstep( 0.05, 0.5, normalView.dot( positionViewDirection ).abs() );
		this.specularIntensityNode = cavity.mul( cavity ).mul( lips ).mul( mix( 1, facing, P.mouthShadow ) ).mul( mix( 0.15, 0.6, enamel ) );
		this.aoNode = cavity.mul( lips );
		this.ior = 1.5;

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
		if ( o.material?.isSkinMaterial && ( ! head || o.geometry.attributes.position.count > head.geometry.attributes.position.count ) ) head = o;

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
