import { Fn, float, interleavedGradientNoise, reference, renderGroup, screenCoordinate, texture, uniform, vogelDiskSample } from 'three/tsl';

const SAMPLES = 5;

/**
 * three's PCF shadow filter (a five-tap Vogel disk, turned per pixel by interleaved gradient noise) with
 * the noise moved on every frame. three's stays put on the screen, so TRAA has nothing to average and a
 * wide penumbra keeps a dotted pattern, plain to see on skin and the white of the eye close up.
 * For directional and spot lights (light.shadow.filterNode); point lights filter a cube map.
 */
export const temporalShadowFilter = /*@__PURE__*/ Fn( ( { depthTexture, shadowCoord, shadow, depthLayer } ) => {

	const frame = uniform( 0 ).setGroup( renderGroup ).onRenderUpdate( ( { frameId } ) => frameId % 64 );
	const texel = float( 1 ).div( reference( 'mapSize', 'vec2', shadow ).setGroup( renderGroup ).x );
	const radius = reference( 'radius', 'float', shadow ).setGroup( renderGroup ).mul( texel );
	const phi = interleavedGradientNoise( screenCoordinate.xy.add( frame.mul( 5.588238 ) ) ).mul( Math.PI * 2 );

	let lit = float( 0 );
	for ( let i = 0; i < SAMPLES; i ++ ) {

		let depth = texture( depthTexture, shadowCoord.xy.add( vogelDiskSample( i, SAMPLES, phi ).mul( radius ) ) );
		if ( depthTexture.isArrayTexture ) depth = depth.depth( depthLayer );
		lit = lit.add( depth.compare( shadowCoord.z ) );

	}

	return lit.div( SAMPLES );

} );
