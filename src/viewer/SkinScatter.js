import { Vector4 } from 'three/webgpu';
import {
	Fn, Loop, If, rtt, uniformArray, uniform, vec2, vec3, vec4, float, screenUV, screenCoordinate,
	interleavedGradientNoise, max, exp, cos, sin, mix
} from 'three/tsl';
import { skinParams } from './materials/SkinMaterial.js';

/**
 * Screen-space subsurface scattering for skin with Burley's normalized diffusion, the profile
 * behind Unreal's Subsurface Profile (Burley mode, used by MetaHumans) and Unity HDRP's
 * diffusion profiles (Golubev, "Efficient Screen-Space Subsurface Scattering Using Burley's
 * Normalized Diffusion in Real-Time", SIGGRAPH 2018).
 *
 * The skin material writes its diffuse *irradiance* (diffuse light / albedo) and its view z to the
 * scene pass' `sss` target (a < 0 = skin; every other material writes (0, 0, 0, 1)).
 *
 * One pass, SAMPLES taps on a disk around each skin pixel:
 * - Radii are importance-sampled from the red profile (the widest), angles follow a Fibonacci
 *   spiral, and the whole pattern is rotated per pixel and per frame; TRAA averages the rotations,
 *   so the noise turns into a smooth, round falloff (no cross-shaped streaks of a separable blur).
 * - Each tap's weight is R(r3d) / pdf(r): R is evaluated at the 3D distance (screen offset + depth
 *   difference), so the profile follows the surface and fades across depth gaps on its own;
 *   taps off the skin weigh 0. Weights are normalised per channel, so nothing darkens at edges.
 *
 * Burley profile, d = scattering distance (per channel), r = distance:
 *   R(r) = ( e^(−r/d) + e^(−r/3d) ) / ( 8π d r ),   ∫ R 2πr dr = 1
 *   CDF(r) = 1 − ¼ e^(−r/d) − ¾ e^(−r/3d)
 *
 * The composite (see PostFX) puts the scattered irradiance back under the *sharp* albedo:
 *   colour + ( scattered − irradiance ) × albedo
 * so lighting, shadow edges and normal-map pores soften while freckles and pore colour stay
 * crisp; the specular is not in the buffer and stays sharp on top.
 */

const SAMPLES = 32;
const GOLDEN_ANGLE = Math.PI * ( 3 - Math.sqrt( 5 ) );

/** Inverse of the Burley CDF for d = 1 (Newton's method): x with CDF(x) = u. */
function burleyInverseCDF( u ) {

	let x = 3 * Math.log( 1 / ( 1 - u ) ); // the wide lobe dominates: good start
	for ( let i = 0; i < 20; i ++ ) {

		const f = 1 - 0.25 * Math.exp( - x ) - 0.75 * Math.exp( - x / 3 ) - u;
		const df = 0.25 * Math.exp( - x ) + 0.25 * Math.exp( - x / 3 );
		x = Math.max( 1e-4, x - f / df );

	}

	return x;

}

/** Disk samples for d = 1: (x = r / d, cos θ, sin θ, 0), radii from stratified CDF values. */
export function burleySamples( n = SAMPLES ) {

	const s = [];
	for ( let i = 0; i < n; i ++ ) {

		// stop at 99.7 % of the energy: the far tail is noise for very little light
		const u = ( i + 0.5 ) / n * 0.997;
		const a = i * GOLDEN_ANGLE;
		s.push( new Vector4( burleyInverseCDF( u ), Math.cos( a ), Math.sin( a ), 0 ) );

	}

	return s;

}

export class SkinScatter {

	/**
	 * @param {Node} irradiance - texture node: rgb = skin diffuse irradiance, a = view z (< 0 = skin)
	 * @param {Camera} camera
	 */
	constructor( irradiance, camera ) {

		this.camera = camera;
		this.samples = uniformArray( burleySamples(), 'vec4' );
		// projection scale: uv offset = projScale × world offset / depth / 2
		this.projScale = uniform( vec2( 1, 1 ) );
		this.frame = uniform( 0 );

		this.node = rtt( this.scatter( irradiance ) );
		this.node.name = 'SkinScatter';

	}

	scatter( input ) {

		const { samples, projScale, frame } = this;
		const p = skinParams;

		const sampleAt = ( uv ) => input.sample( uv ).level( 0 );

		// R(r) / pdf, with the 1 / 8π shared by both and cancelled by the normalisation
		const profile = ( r, d ) => exp( r.negate().div( d ) ).add( exp( r.negate().div( d.mul( 3 ) ) ) ).div( d.mul( r ) );

		return Fn( () => {

			const centre = sampleAt( screenUV ).toVar();
			const result = vec4( centre ).toVar();

			If( centre.a.lessThan( 0 ), () => {

				const depth = centre.a.negate();
				// per-channel scattering distance (metres); red is the widest and drives the sampling
				const d = max( p.sssColor.mul( p.sssRadius ), vec3( 1e-6 ) ).toVar();
				const dRed = d.x;

				// per-pixel, per-frame rotation of the spiral (TRAA averages it out)
				const angle = interleavedGradientNoise( screenCoordinate.xy.add( frame.mul( vec2( 47.0, 17.0 ) ) ) ).mul( Math.PI * 2 );
				const ca = cos( angle ).toVar();
				const sa = sin( angle ).toVar();
				const uvPerMetre = projScale.mul( 0.5 ).div( depth ).toVar();

				const sum = vec3( 0 ).toVar();
				const weights = vec3( 0 ).toVar();

				Loop( { start: 0, end: SAMPLES }, ( { i } ) => {

					const smp = samples.element( i );
					const r = smp.x.mul( dRed );
					// rotate the spiral direction
					const dir = vec2( smp.y.mul( ca ).sub( smp.z.mul( sa ) ), smp.y.mul( sa ).add( smp.z.mul( ca ) ) );
					const s = sampleAt( screenUV.add( dir.mul( r ).mul( uvPerMetre ) ) );

					// distance along the surface: screen offset plus the depth difference
					const dz = s.a.negate().sub( depth );
					const r3 = r.mul( r ).add( dz.mul( dz ) ).sqrt();
					const onSkin = s.a.lessThan( 0 ).select( float( 1 ), float( 0 ) );
					const w = profile( vec3( r3 ), d ).div( profile( r, dRed ) ).mul( onSkin );

					sum.addAssign( s.rgb.mul( w ) );
					weights.addAssign( w );

				} );

				const scattered = sum.div( max( weights, vec3( 1e-6 ) ) );
				result.assign( vec4( mix( centre.rgb, scattered, p.sssStrength.clamp( 0, 1 ) ), centre.a ) );

			} );

			return result;

		} )();

	}

	/** Per frame: the projection (FOV, aspect) and the rotation of the sample pattern. */
	update() {

		const e = this.camera.projectionMatrix.elements;
		this.projScale.value.set( e[ 0 ], e[ 5 ] );
		this.frame.value = ( this.frame.value + 1 ) % 64;

	}

}
