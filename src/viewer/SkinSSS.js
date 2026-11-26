import * as THREE from 'three/webgpu';
import { RenderTarget, NodeMaterial, RendererUtils, QuadMesh, TempNode, NodeUpdateType } from 'three/webgpu';
import { Fn, If, uv, uniform, uniformArray, vec2, vec3, vec4, float, max, mix, passTexture, texture, perspectiveDepthToViewZ } from 'three/tsl';

/**
 * Screen-space subsurface scattering for skin: a port of Jorge Jimenez's Separable SSS
 * (https://github.com/iryoku/separable-sss, BSD; "Separable Subsurface Scattering", Jimenez et al.,
 * Computer Graphics Forum 2015), the technique behind Unreal's "Separable" Subsurface Profile path.
 *
 * The skin material writes its diffuse *irradiance* (diffuse lighting / albedo, direct + indirect)
 * with alpha = 1 into the scene pass's `skinIrradiance` attachment (see SkinMaterial.js). Two 1-D
 * passes (horizontal, vertical) blur it with a kernel built from d'Eon's sum-of-Gaussians skin
 * profile, stretched per channel (red scatters furthest), sized in world millimetres and projected
 * per pixel by depth. Taps that land off the skin (eyes, hair, cloth, background) or across a depth
 * step fall back to the centre value, so nothing bleeds in or out ("follow surface").
 *
 * The composite (PostFX) adds albedo * (blurred - original) irradiance to the lit image: albedo is
 * applied after scattering, as Unity HDRP does for scanned albedo maps, so pores and freckles stay
 * sharp while light, shadow edges and AO soften and redden; specular is never blurred.
 */

const _quadMesh = /*@__PURE__*/ new QuadMesh();
let _rendererState;

// d'Eon & Luebke's 6-Gaussian skin profile (variances in mm²); the narrowest one (0.0064 mm², 0.233)
// is the direct bounce Jimenez leaves to `strength` instead
const GAUSSIANS = [ [ 0.0484, 0.100 ], [ 0.187, 0.118 ], [ 0.567, 0.113 ], [ 1.99, 0.358 ], [ 7.41, 0.078 ] ];

/**
 * Jimenez's SeparableSSS::calculateKernel: `samples` taps over ±range mm, denser near the centre,
 * centre tap first. Returns [ r, g, b, offsetMm ] per tap.
 */
export function sssKernel( samples, strength, falloff, range = samples > 20 ? 3 : 2 ) {

	const profile = ( r ) => [ 0, 1, 2 ].map( ( c ) => {

		const f = r / ( 0.001 + falloff[ c ] );
		let sum = 0;
		for ( const [ v, w ] of GAUSSIANS ) sum += w * Math.exp( - f * f / ( 2 * v ) ) / ( 2 * Math.PI * v );
		return sum;

	} );

	const step = 2 * range / ( samples - 1 );
	const offsets = [];
	for ( let i = 0; i < samples; i ++ ) {

		const o = - range + i * step;
		offsets.push( range * Math.sign( o ) * o * o / ( range * range ) );

	}

	let kernel = offsets.map( ( o, i ) => {

		const w0 = i > 0 ? Math.abs( o - offsets[ i - 1 ] ) : 0;
		const w1 = i < samples - 1 ? Math.abs( o - offsets[ i + 1 ] ) : 0;
		const area = ( w0 + w1 ) / 2;
		return [ ...profile( o ).map( ( p ) => p * area ), o ];

	} );

	// centre tap first
	const mid = samples >> 1;
	kernel = [ kernel[ mid ], ...kernel.slice( 0, mid ), ...kernel.slice( mid + 1 ) ];

	for ( let c = 0; c < 3; c ++ ) {

		const sum = kernel.reduce( ( s, k ) => s + k[ c ], 0 );
		for ( const k of kernel ) k[ c ] /= sum;
		// strength: how much of the light scatters (the rest stays where it entered)
		kernel[ 0 ][ c ] = 1 - strength[ c ] + strength[ c ] * kernel[ 0 ][ c ];
		for ( let i = 1; i < samples; i ++ ) kernel[ i ][ c ] *= strength[ c ];

	}

	return kernel;

}

const SAMPLES = 25;

export const sssParams = {
	enabled: true,
	// world size of the kernel: 1 = d'Eon's measured profile in millimetres (±3 mm);
	// Unreal quotes ~1.2 cm of visible scattering for skin
	width: 3,
	strength: [ 0.85, 0.6, 0.45 ], // scattered fraction per channel
	falloff: [ 1, 0.37, 0.3 ] // per-channel profile width (red travels furthest)
};

class SkinSSSNode extends TempNode {

	static get type() {

		return 'SkinSSSNode';

	}

	/**
	 * @param {TextureNode} irradianceNode skin irradiance (rgb) + skin mask (a)
	 * @param {TextureNode} depthNode the same pass's depth
	 * @param {Camera} camera
	 */
	constructor( irradianceNode, depthNode, camera ) {

		super( 'vec4' );
		this.irradianceNode = irradianceNode;
		this.depthNode = depthNode;
		this.camera = camera;
		this.params = sssParams; // shared with the panel / settings

		this.kernel = uniformArray( new Array( SAMPLES ).fill( 0 ).map( () => new THREE.Vector4() ), 'vec4' );
		this.width = uniform( 1 );
		this.projScale = uniform( new THREE.Vector2( 1, 1 ) ); // uv per meter at 1 m (x, y)
		this.near = uniform( 0.1 );
		this.far = uniform( 100 );
		this._key = '';

		this._hRT = new RenderTarget( 1, 1, { depthBuffer: false, type: THREE.HalfFloatType } );
		this._hRT.texture.name = 'SkinSSS.horizontal';
		this._vRT = new RenderTarget( 1, 1, { depthBuffer: false, type: THREE.HalfFloatType } );
		this._vRT.texture.name = 'SkinSSS.vertical';
		this._textureNode = passTexture( this, this._vRT.texture );
		this._hMaterial = null;
		this._vMaterial = null;
		this.updateBeforeType = NodeUpdateType.FRAME;

	}

	getTextureNode() {

		return this._textureNode;

	}

	updateKernel() {

		const p = this.params;
		const key = JSON.stringify( [ p.strength, p.falloff ] );
		this.width.value = p.width;
		if ( key === this._key ) return;
		this._key = key;
		sssKernel( SAMPLES, p.strength, p.falloff ).forEach( ( k, i ) => this.kernel.array[ i ].set( ...k ) );

	}

	updateBefore( frame ) {

		const { renderer } = frame;
		const map = this.irradianceNode.value;
		const { width, height } = map.image;
		this._hRT.setSize( width, height );
		this._vRT.setSize( width, height );

		const cam = this.camera;
		const e = cam.projectionMatrix.elements;
		this.projScale.value.set( e[ 0 ] * 0.5, e[ 5 ] * 0.5 );
		this.near.value = cam.near;
		this.far.value = cam.far;
		this.updateKernel();

		_rendererState = RendererUtils.resetRendererState( renderer, _rendererState );
		_quadMesh.material = this._hMaterial;
		_quadMesh.name = 'Skin SSS [ Horizontal ]';
		renderer.setRenderTarget( this._hRT );
		_quadMesh.render( renderer );
		_quadMesh.material = this._vMaterial;
		_quadMesh.name = 'Skin SSS [ Vertical ]';
		renderer.setRenderTarget( this._vRT );
		_quadMesh.render( renderer );
		RendererUtils.restoreRendererState( renderer, _rendererState );

	}

	setup( builder ) {

		const { kernel, width, projScale, near, far } = this;
		const depthTex = this.depthNode;
		const viewDepth = ( coord ) => perspectiveDepthToViewZ( depthTex.sample( coord ).r, near, far ).negate();

		const blur = Fn( ( [ source, dir ] ) => {

			const coord = uv();
			const centre = source.sample( coord ).toVar();
			const result = vec4( centre ).toVar();

			// skin only
			If( centre.a.greaterThan( 0.5 ), () => {

				const depth = viewDepth( coord ).toVar();
				// uv per millimetre of kernel offset at this depth
				const uvPerMm = dir.mul( projScale ).mul( width ).mul( 0.001 ).div( max( depth, 0.01 ) ).toVar();
				const sum = vec3( centre.rgb.mul( kernel.element( 0 ).xyz ) ).toVar();

				for ( let i = 1; i < SAMPLES; i ++ ) {

					const k = kernel.element( i );
					const at = coord.add( uvPerMm.mul( k.w ) );
					const tap = source.sample( at );
					// follow surface: fall back to the centre across depth steps larger than the
					// offset itself (a 45° slope) or off the skin
					const offsetM = width.mul( k.w.abs() ).mul( 0.001 );
					const dz = viewDepth( at ).sub( depth ).abs();
					const reject = max( dz.sub( offsetM ).div( offsetM.add( 0.002 ) ).clamp(), tap.a.oneMinus() );
					sum.addAssign( mix( tap.rgb, centre.rgb, reject ).mul( k.xyz ) );

				}

				result.assign( vec4( sum, centre.a ) );

			} );

			return result;

		} );

		this._hMaterial = this._hMaterial || new NodeMaterial();
		this._hMaterial.fragmentNode = blur( this.irradianceNode, vec2( 1, 0 ) );
		this._hMaterial.name = 'SkinSSS_horizontal';
		this._hMaterial.needsUpdate = true;

		this._vMaterial = this._vMaterial || new NodeMaterial();
		this._vMaterial.fragmentNode = blur( texture( this._hRT.texture ), vec2( 0, 1 ) );
		this._vMaterial.name = 'SkinSSS_vertical';
		this._vMaterial.needsUpdate = true;

		return this._textureNode;

	}

	dispose() {

		this._hRT.dispose();
		this._vRT.dispose();
		this._hMaterial?.dispose();
		this._vMaterial?.dispose();
		super.dispose();

	}

}

export const skinSSS = ( irradianceNode, depthNode, camera ) => new SkinSSSNode( irradianceNode, depthNode, camera );
