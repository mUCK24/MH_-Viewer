import { MeshPhysicalNodeMaterial, PhysicalLightingModel, Color } from 'three/webgpu';
import {
	BRDF_GGX, BRDF_Lambert, F_Schlick,
	diffuseContribution, specularColorBlended, roughness,
	normalView, normalViewGeometry, positionViewDirection, positionView, property, mrt,
	uniform, vec3, vec4, float, mix, materialRoughness, materialColor, varying, textureLoad, ivec2, vertexIndex
} from 'three/tsl';
import { teethParams } from './TeethMaterial.js';

/**
 * Real-time skin approximation in the spirit of Unreal's Subsurface Profile shading model,
 * built from techniques that hold up without a screen-space diffusion pass:
 *
 * - Per-channel normal blurring: red light "sees" a softer surface than blue, because it
 *   travels further under the skin. We blend the detail normal towards the geometric
 *   normal with a different weight per RGB channel.
 * - Per-channel wrapped diffuse: light bleeds past the terminator, more in red, which
 *   produces the warm falloff of pre-integrated skin shading.
 * - Dual-lobe GGX specular (Unreal defaults: 0.75x / 1.3x roughness, 0.85 mix) for the
 *   tight oily sheen on top of the broad dielectric lobe.
 * - Thin-slab back-scatter for ears / nostrils when lit from behind.
 * - Screen-space diffusion (SkinScatter.js, like Unreal's Subsurface Profile): the diffuse
 *   irradiance goes to the scene pass' `sss` target and is blurred with a skin profile.
 * - Specular occlusion from the albedo ("cavity"): pores and creases are darker in the texture
 *   and should not catch highlights or environment reflections (MetaHumans use a cavity map).
 *
 * All parameters are shared uniforms so the UI can tweak every skin material live.
 */
export const skinParams = {
	normalBlur: uniform( vec3( 0.84, 0.445, 0.252 ) ), // panel "Softness" 0.84
	wrap: uniform( vec3( 0.105, 0.04, 0.02 ) ), // panel "Scatter" 0.25
	scatterTint: uniform( vec3( 1.0, 0.32, 0.18 ) ),
	lobe0: uniform( 0.75 ),
	lobe1: uniform( 1.3 ),
	lobeMix: uniform( 0.71 ),
	specular: uniform( 0.62 ),
	backScatter: uniform( 0.35 ),
	backScatterColor: uniform( vec3( 1.0, 0.22, 0.12 ) ),
	enabled: uniform( 1.0 ),
	// Look controls: roughness' = r * roughnessMul + roughnessBias; albedo' = albedo * albedoGain.
	// Baked "complete" head maps carry AO, so a gain > 1 compensates for double darkening.
	roughnessMul: uniform( 1.0 ),
	roughnessBias: uniform( 0.0 ),
	albedoGain: uniform( 1.0 ),
	saturation: uniform( 1.0 ),
	// albedo contrast around the skin texture's own average colour (1 = as painted): stronger or
	// softer freckles, pores and blotches without changing the overall skin tone
	contrast: uniform( 1.0 ),
	// screen-space subsurface scattering (SkinScatter.js, Burley diffusion): red scattering distance
	// in metres (light spreads to ~13x this), the per-channel ratio of that distance (red travels
	// furthest; Unity HDRP's skin profile) and how much light scatters (0 = none, 1 = full)
	sssRadius: uniform( 0.0008 ),
	sssColor: uniform( vec3( 1.0, 0.42, 0.26 ) ),
	sssStrength: uniform( 1.0 ),
	// environment (IBL) reflection strength, and specular occlusion from dark albedo (pores, creases)
	envSpecular: uniform( 0.7 ),
	cavity: uniform( 0.6 )
};

/**
 * Diffuse irradiance of the skin (diffuse light / albedo), assigned by the lighting model and
 * written to the scene pass' `sss` target. One shared node, so both refer to the same variable.
 */
const skinIrradiance = property( 'vec3', 'skinIrradiance' );

/** Average roughness of the loaded skin's roughness map (glTF G channel); set on load. */
export const skinInfo = { textureRoughness: 0.6 };

/**
 * Every character's skin roughness map is normalised to this average before `roughnessMul`, so one
 * shared config gives every character the same average skin roughness (REF x roughnessMul): the maps
 * themselves average anywhere from ~0.45 to ~0.7, which made the same settings glossy on one
 * character and matte on another. The texture's pore-level detail is kept.
 */
export const SKIN_ROUGHNESS_REF = 0.6;

const DEFAULTS = Object.fromEntries( Object.entries( skinParams ).map( ( [ k, u ] ) => [ k, u.value.isVector3 ? u.value.toArray() : u.value ] ) );

/** Resets every skin parameter to its default, then applies the overrides (arrays for vec3). */
export function applySkinLook( overrides = {} ) {

	for ( const [ k, def ] of Object.entries( DEFAULTS ) ) {

		const v = overrides[ k ] ?? def;
		const u = skinParams[ k ];
		if ( u.value.isVector3 ) u.value.fromArray( v );
		else u.value = v;

	}

}

class SkinLightingModel extends PhysicalLightingModel {

	direct( { lightDirection, lightColor, reflectedLight }, builder ) {

		const p = skinParams;

		const N = normalView;
		const Ng = normalViewGeometry;

		// --- diffuse: blurred normals + wrap per channel
		const nR = mix( N, Ng, p.normalBlur.x ).normalize();
		const nG = mix( N, Ng, p.normalBlur.y ).normalize();
		const nB = mix( N, Ng, p.normalBlur.z ).normalize();
		const ndl = vec3( nR.dot( lightDirection ), nG.dot( lightDirection ), nB.dot( lightDirection ) );

		const wrapped = ndl.add( p.wrap ).div( p.wrap.add( 1 ) ).clamp();
		const lambert = ndl.clamp();
		// Energy-normalised wrap; the difference to plain lambert is the scattered part,
		// tinted towards the blood colour so terminators go warm instead of grey.
		const scattered = wrapped.div( p.wrap.add( 1 ) ).sub( lambert ).max( 0 ).mul( p.scatterTint );
		const skinDiffuse = lambert.add( scattered );
		const diffuseTerm = mix( vec3( N.dot( lightDirection ).clamp() ), skinDiffuse, p.enabled );

		const halfDir = lightDirection.add( positionViewDirection ).normalize();
		const dotVH = positionViewDirection.dot( halfDir ).clamp();
		const F = F_Schlick( { f0: specularColorBlended, f90: float( 1 ), dotVH } );

		reflectedLight.directDiffuse.addAssign(
			diffuseTerm.mul( lightColor ).mul( BRDF_Lambert( { diffuseColor: diffuseContribution } ) ).mul( F.oneMinus() )
		);

		// --- specular: dual lobe GGX
		const dotNL = N.dot( lightDirection ).clamp();
		const r0 = roughness.mul( p.lobe0 ).clamp( 0.03, 1 );
		const r1 = roughness.mul( p.lobe1 ).clamp( 0.03, 1 );
		const spec0 = BRDF_GGX( { lightDirection, f0: specularColorBlended, f90: float( 1 ), roughness: r0 } );
		const spec1 = BRDF_GGX( { lightDirection, f0: specularColorBlended, f90: float( 1 ), roughness: r1 } );
		const spec = mix( spec1, spec0, p.lobeMix );

		reflectedLight.directSpecular.addAssign( dotNL.mul( lightColor ).mul( spec ).mul( p.specular ).mul( this.specOcclusion ) );

		// --- back scatter (thin regions lit from behind)
		const scatterDir = lightDirection.add( Ng.mul( 0.25 ) ).normalize();
		const back = positionViewDirection.dot( scatterDir.negate() ).clamp().pow( 4.0 );
		const facingAway = Ng.dot( lightDirection ).negate().clamp();
		reflectedLight.directDiffuse.addAssign(
			back.mul( facingAway ).mul( p.backScatter ).mul( p.enabled ).mul( p.backScatterColor ).mul( lightColor ).mul( diffuseContribution )
		);

	}

	indirectSpecular( builder ) {

		super.indirectSpecular( builder );
		// the environment reflection is a single GGX lobe at the material roughness: scale it and
		// keep it out of pores and creases, or the whole face reads as wet plastic
		builder.context.reflectedLight.indirectSpecular.mulAssign( skinParams.envSpecular.mul( this.specOcclusion ) );

	}

	finish( builder ) {

		super.finish( builder );
		const { directDiffuse, indirectDiffuse } = builder.context.reflectedLight;
		skinIrradiance.assign( directDiffuse.add( indirectDiffuse ).div( diffuseContribution.max( 1e-4 ) ) );

	}

}

export class SkinMaterial extends MeshPhysicalNodeMaterial {

	static get type() {

		return 'SkinMaterial';

	}

	constructor( parameters ) {

		super( parameters );
		this.isSkinMaterial = true;

		const p = skinParams;
		// SKIN_ROUGHNESS_REF / this texture's average, set by setTextureRoughness() at load
		this.roughnessNorm = uniform( 1 );
		this.roughnessNode = materialRoughness.mul( this.roughnessNorm ).mul( p.roughnessMul ).add( p.roughnessBias ).clamp( 0.05, 1 );
		// average albedo of this material's texture (linear), set by setAlbedoMean() at load
		this.albedoMean = uniform( new Color( 0.35, 0.2, 0.15 ) );
		// contrast in log space (ratios to the mean), so it never goes negative or shifts the hue
		const mean = vec3( this.albedoMean ).max( 1e-3 );
		const base = materialColor.rgb.max( 1e-4 ).div( mean ).pow( vec3( p.contrast ) ).mul( mean );
		const albedo = base.mul( p.albedoGain );
		const luma = albedo.dot( vec3( 0.2126, 0.7152, 0.0722 ) );
		this.colorNode = mix( vec3( luma ), albedo, p.saturation ); // skin is opaque

		// cavity: texels darker than the skin's average colour (pores, creases, lash line) lose
		// specular, like the cavity map Unreal multiplies into MetaHuman skin specular
		const ratio = base.dot( vec3( 0.2126, 0.7152, 0.0722 ) ).div( mean.dot( vec3( 0.2126, 0.7152, 0.0722 ) ) );
		this.albedoCavity = mix( float( 1 ), ratio.smoothstep( 0.35, 1.0 ), p.cavity );

		// diffuse irradiance + view depth for the screen-space scattering: a = view z (< 0) marks
		// skin, a ≥ 0 is not blurred (Subsurface off, and every other material, see PostFX)
		this.mrtNode = mrt( { sss: vec4( skinIrradiance, mix( float( 1 ), positionView.z, p.enabled ) ) } );

	}

	/**
	 * Darkens the mouth bag (see bindMouthCavity in TeethMaterial.js): `tex` holds a darkness per
	 * vertex (0 = none), scaled by the Teeth "Mouth shadow" control, on colour and specular.
	 */
	setMouthCavity( tex ) {

		const W = tex.image.width;
		const d = varying( textureLoad( tex, ivec2( vertexIndex.mod( W ), vertexIndex.div( W ) ) ).r, 'vMouthCavity' );
		const cavity = d.mul( teethParams.mouthShadow ).mul( 0.94 ).oneMinus();
		this.colorNode = this.colorNode.mul( cavity );
		// highlights (direct and environment) fade faster: the wet mouth bag is seen at grazing angles
		this.cavity = cavity.mul( cavity );
		this.aoNode = this.cavity;
		this.needsUpdate = true;

	}

	/** Average roughness of this material's map (times its factor): normalised to SKIN_ROUGHNESS_REF. */
	setTextureRoughness( average ) {

		this.roughnessNorm.value = SKIN_ROUGHNESS_REF / Math.max( average, 0.05 );

	}

	/** Average albedo (linear RGB, before the gain) that the contrast control pivots around. */
	setAlbedoMean( r, g, b ) {

		this.albedoMean.value.setRGB( r, g, b );

	}

	setupLightingModel() {

		const model = new SkinLightingModel( false, this.useSheen, false, false, false, false );
		// specular occlusion: pores / creases (albedo) and the mouth bag (setMouthCavity)
		model.specOcclusion = this.cavity ? this.albedoCavity.mul( this.cavity ) : this.albedoCavity;
		return model;

	}

}
