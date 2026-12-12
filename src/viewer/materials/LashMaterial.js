import * as THREE from 'three/webgpu';
import { uniform, float, vec3, vec4, mix, luminance, materialColor, materialOpacity, materialRoughness } from 'three/tsl';

/**
 * Eyelash cards (MetaHuman "Lashes": a coverage texture times a dark colour factor, an opacity
 * factor > 1 as a coverage boost). Dithered alpha (alphaHash, resolved by TRAA) keeps the fine
 * strands sorted and crisp. One shared set of uniforms (lashParams) drives every character's
 * lashes, for the Look tab and the settings:
 *
 * - visible: 0 hides them (opacity 0: every texel is dithered away);
 * - color / tint: recolour (keeping the texture's coverage detail), 0 = as exported;
 * - brightness, density (opacity: thicker, fuller lashes), roughness (× the export's) and shine
 *   (specular; strands are seen edge-on, a full dielectric Fresnel turns them white).
 */
export const lashParams = {
	visible: uniform( 1 ),
	color: uniform( new THREE.Color( '#1c1410' ) ),
	tint: uniform( 0 ), // 0 = the exported colour, 1 = color
	brightness: uniform( 1 ),
	density: uniform( 1 ), // × the exported coverage boost
	roughness: uniform( 1 ), // × the exported roughness
	shine: uniform( 0.25 ) // specular intensity
};

export class LashMaterial extends THREE.MeshPhysicalNodeMaterial {

	static get type() {

		return 'LashMaterial';

	}

	/** @param {object} params MeshPhysicalMaterial parameters (from the glTF material) */
	constructor( params ) {

		super( params );
		this.isLashMaterial = true;
		const P = lashParams;

		this.metalness = 0;
		this.side = THREE.DoubleSide;
		this.alphaHash = true;
		this.transparent = false;
		this.depthWrite = true;
		this.alphaMap = null;
		this.roughness = Math.max( this.roughness, 0.6 );

		// recolour: the exported colour factor times the texture, or `color` times the texture's own
		// brightness (the factor's luminance divided out)
		const factorLum = Math.max( this.color.r * 0.2126 + this.color.g * 0.7152 + this.color.b * 0.0722, 1e-3 );
		const base = materialColor.rgb;
		const recoloured = vec3( P.color ).mul( luminance( base ).div( factorLum ) );
		this.colorNode = vec4( mix( base, recoloured, P.tint ).mul( P.brightness ), materialColor.a );
		this.opacityNode = materialOpacity.mul( P.density ).mul( P.visible );
		this.roughnessNode = materialRoughness.mul( P.roughness ).clamp( 0.05, 1 );
		this.specularIntensityNode = float( P.shine );

	}

}
