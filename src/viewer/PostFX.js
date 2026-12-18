import * as THREE from 'three/webgpu';
import {
	pass, mrt, output, normalView, diffuseColor, velocity, packNormalToRGB, unpackRGBToNormal, sample,
	screenUV, builtinAOContext, builtinShadowContext, renderOutput, uniform, vec2, vec3, vec4, float,
	smoothstep, interleavedGradientNoise, screenCoordinate, add, saturation, hue, rtt
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import { sss } from 'three/addons/tsl/display/SSSNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { sharpen } from 'three/addons/tsl/display/SharpenNode.js';
import { SkinScatter } from './SkinScatter.js';
import { skinScreenScatter } from './materials/SkinMaterial.js';

/**
 * Frame graph (all HDR until tone mapping):
 *
 *   pre-pass (depth, normals, velocity)
 *     ├─ GTAO  ─┐ (applied to indirect light only, like Unreal)
 *     └─ contact shadows (screen-space, key light) ─┐
 *   scene pass ◄────────────────────────────────────┘
 *     → [skin scattering: Burley disk blur of the skin irradiance, recombine under the albedo]
 *     → [SSGI composite] → + bloom → TRAA → [DoF] → tone map → sharpen → saturation / hue / contrast → vignette + grain
 */
export class PostFX {

	constructor( renderer, scene, camera ) {

		this.renderer = renderer;
		this.scene = scene;
		this.camera = camera;

		this.settings = {
			ao: 'gtao', // 'off' | 'gtao' | 'ssgi'
			contactShadows: true,
			skinScatter: true,
			bloom: true,
			dof: false,
			sharpen: true,
			grain: true,
			vignette: true
		};

		this.uniforms = {
			bloomStrength: uniform( 0.06 ),
			vignette: uniform( 0.28 ),
			grain: uniform( 0.018 ),
			time: uniform( 0 ),
			focusDistance: uniform( 2 ),
			focalLength: uniform( 0.15 ),
			bokehScale: uniform( 3 ),
			sharpness: uniform( 0.25 ),
			saturation: uniform( 1 ), // 0 = greyscale, 1 = as rendered
			hue: uniform( 0 ), // hue rotation of the whole image, radians
			contrast: uniform( 1 ) // 1 = as rendered, pivots around mid grey (display space)
		};

		this.pipeline = new THREE.RenderPipeline( renderer );
		this.pipeline.outputColorTransform = false;

		this.keyLight = null;
		this.build();

	}

	build() {

		const { scene, camera } = this;
		const u = this.uniforms;

		// ---- pre-pass
		const prePass = pass( scene, camera );
		prePass.name = 'PrePass';
		prePass.transparent = false;
		prePass.setMRT( mrt( { output: packNormalToRGB( normalView ), velocity } ) );
		prePass.getTexture( 'output' ).type = THREE.UnsignedByteType;

		this.prePass = prePass;
		this.depth = prePass.getTextureNode( 'depth' );
		this.velocity = prePass.getTextureNode( 'velocity' );
		this.normal = sample( ( uv ) => unpackRGBToNormal( prePass.getTextureNode().sample( uv ) ) );

		// ---- GTAO
		this.aoPass = ao( this.depth, this.normal, camera );
		this.aoPass.resolutionScale = 0.5;
		this.aoPass.useTemporalFiltering = true;
		this.aoPass.radius.value = 0.12;
		this.aoPass.scale.value = 1.0;
		this.aoPass.thickness.value = 0.5;
		this.aoPass.samples.value = 16;

		// ---- scene pass
		const scenePass = pass( scene, camera, { samples: 0 } );
		scenePass.name = 'Scene';
		// sss: skin diffuse irradiance + view z (SkinMaterial's mrtNode). Everything else writes alpha 1,
		// so blended hair / cloth fully replaces the skin under it (blending uses the target's own alpha)
		const targets = mrt( { output, diffuseColor, sss: vec4( 0, 0, 0, 1 ) } );
		// three blends only `output` unless told: transparent materials blend into the others the same way
		for ( const name of [ 'diffuseColor', 'sss' ] ) targets.setBlendMode( name, new THREE.BlendMode( THREE.MaterialBlending ) );
		scenePass.setMRT( targets );
		scenePass.getTexture( 'diffuseColor' ).type = THREE.UnsignedByteType;
		this.scenePass = scenePass;

		this.skinScatter = new SkinScatter( scenePass.getTextureNode( 'sss' ), camera );

		this.rebuild();

	}

	setKeyLight( light ) {

		if ( this.keyLight === light ) return;
		this.keyLight = light;
		this.sssPass?.dispose();
		this.sssPass = null;
		if ( light ) {

			this.sssPass = sss( this.depth, this.camera, light );
			this.sssPass.maxDistance.value = 0.06;
			this.sssPass.thickness.value = 0.012;
			this.sssPass.shadowIntensity.value = 0.85;
			this.sssPass.useTemporalFiltering = true;

		}

		this.rebuild( true );

	}

	/**
	 * Rebuilds the frame graph for the current settings. Unchanged settings keep the current graph
	 * (`force` rebuilds anyway): a new graph compiles all its post shaders again, and the settings
	 * are re-applied on every character switch.
	 */
	rebuild( force = false ) {

		const key = JSON.stringify( this.settings );
		if ( ! force && key === this.builtSettings ) return;
		this.builtSettings = key;

		const s = this.settings;
		const u = this.uniforms;
		const scenePass = this.scenePass;

		// lighting contexts injected into the scene pass
		let ctx = null;
		if ( s.contactShadows && this.sssPass ) ctx = builtinShadowContext( this.sssPass.getTextureNode().sample( screenUV ).r, this.keyLight );
		if ( s.ao === 'gtao' ) ctx = builtinAOContext( this.aoPass.getTextureNode().sample( screenUV ).r, ctx );
		scenePass.contextNode = ctx;
		scenePass.needsUpdate = true;

		let color = scenePass.getTextureNode( 'output' );

		skinScreenScatter.value = s.skinScatter ? 1 : 0;
		if ( s.skinScatter ) {

			// swap the skin's sharp diffuse for the scattered one, under the sharp albedo
			const irradiance = scenePass.getTextureNode( 'sss' );
			const albedo = scenePass.getTextureNode( 'diffuseColor' );
			const scattered = this.skinScatter.node.sample( screenUV ).rgb.sub( irradiance.rgb ).mul( albedo.rgb );
			const skin = irradiance.a.lessThan( 0 ).select( float( 1 ), float( 0 ) );
			this.skinLit ??= rtt( vec4( color.rgb.add( scattered.mul( skin ) ).max( 0 ), color.a ) );
			color = this.skinLit;

		}

		let beauty = color;

		if ( s.ao === 'ssgi' ) {

			if ( ! this.giPass ) {

				this.giPass = ssgi( color, this.depth, this.normal, this.camera );
				this.giPass.sliceCount.value = 2;
				this.giPass.stepCount.value = 10;
				this.giPass.radius.value = 1.5;

			}

			const gi = this.giPass.getGINode();
			const giAO = this.giPass.getAONode();
			const diffuse = scenePass.getTextureNode( 'diffuseColor' );
			beauty = vec4( add( color.rgb.mul( giAO ), diffuse.rgb.mul( gi.rgb ) ), color.a );

		}

		if ( s.bloom ) {

			if ( ! this.bloomPass ) {

				this.bloomPass = bloom( color, u.bloomStrength, 0.35, 0.9 );

			}

			beauty = beauty.add( this.bloomPass );

		}

		const traaPass = traa( beauty, this.depth, this.velocity, this.camera );
		this.traaPass?.dispose?.();
		this.traaPass = traaPass;

		let hdr = traaPass;
		if ( s.dof ) {

			const viewZ = this.prePass.getViewZNode();
			hdr = dof( traaPass, viewZ, u.focusDistance, u.focalLength, u.bokehScale );

		}

		let ldr = renderOutput( hdr );
		if ( s.sharpen ) ldr = sharpen( ldr, u.sharpness );

		// grade: vignette + film grain, in display space
		// grade: saturation, hue and contrast of the whole image (background included), then vignette + grain
		let final = hue( saturation( vec3( ldr.rgb ), u.saturation ), u.hue );
		final = final.sub( 0.5 ).mul( u.contrast ).add( 0.5 ).max( 0 );
		if ( s.vignette ) {

			const d = screenUV.sub( 0.5 ).mul( vec2( 1.2, 1 ) ).length();
			final = final.mul( float( 1 ).sub( smoothstep( 0.35, 0.95, d ).mul( u.vignette ) ) );

		}

		if ( s.grain ) {

			const n = interleavedGradientNoise( screenCoordinate.xy.add( u.time.mul( vec2( 113.1, 71.7 ) ) ) ).sub( 0.5 );
			final = final.add( n.mul( u.grain ) );

		}

		this.pipeline.outputNode = vec4( final, 1 );
		this.pipeline.needsUpdate = true;

	}

	set( key, value ) {

		this.settings[ key ] = value;
		this.rebuild();

	}

	render( time ) {

		this.uniforms.time.value = time % 1000;
		if ( this.settings.skinScatter ) this.skinScatter.update();
		this.pipeline.render();

	}

}
