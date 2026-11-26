import { MeshPhysicalNodeMaterial, PhysicalLightingModel, Color } from 'three/webgpu';
import {
	BRDF_GGX, BRDF_Lambert, F_Schlick,
	diffuseContribution, specularColorBlended, roughness,
	normalView, normalViewGeometry, positionViewDirection,
	uniform, vec3, vec4, float, mix, materialRoughness, materialColor, varying, textureLoad, ivec2, vertexIndex,
	property, mrt, texture, uv, normalMap, materialReference, step
} from 'three/tsl';
import { teethParams } from './TeethMaterial.js';
import { skinMicroNormalNode, microHeightMean } from './SkinMicroNormal.js';

/**
 * Real-time skin approximation in the spirit of Unreal's Subsurface Profile shading model,
 * built from techniques that hold up without a screen-space diffusion pass:
 *
 * - Per-channel normal blurring: red light "sees" a softer surface than blue, because it
 *   travels further under the skin. We blend the detail normal towards the geometric
 *   normal with a different weight per RGB channel.
 * - Per-channel wrapped diffuse: light bleeds past the terminator, more in red, which
 *   produces the warm falloff of pre-integrated skin shading.
 * - Dual-lobe GGX specular (Unreal defaults: 0.75x / 1.3x roughness, Lobe Mix 0.85 on the 1.3x
 *   lobe, i.e. lobeMix 0.15 here, which weights the 0.75x one) for the tight oily sheen on top of
 *   the broad dielectric lobe.
 * - Thin-slab back-scatter for ears / nostrils when lit from behind.
 * - Pore-level detail (all MetaHuman heads share one UV layout): a tiling micro-normal blended into
 *   the baked normal map (SkinMicroNormal.js), and per-texel specular from the SRMF map's S channel
 *   (low in pores and creases, Unreal's cavity) times the micro-normal's own pore depth.
 * - The real diffusion is screen-space (SkinSSS.js): this material writes its diffuse irradiance to
 *   the `skinIrradiance` MRT output and PostFX blurs it.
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
	// pore-level detail: tiling micro-normal strength and repeats across the head UV (one UV tile is
	// ~60 cm of head, so 16 repeats put a tile every ~4 cm, pores ~1 mm apart). Mip filtering fades
	// it out with distance: it shows in close-ups and in the highlights, not in a full-body shot.
	microNormal: uniform( 0.5 ),
	microTiling: uniform( 16 ),
	// specular breakup: SRMF S channel (0 = constant F0, 1 = as authored) and the micro-normal's pores
	cavity: uniform( 1.0 ),
	microCavity: uniform( 0.6 )
};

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

/**
 * Diffuse irradiance of the skin (direct + indirect diffuse lighting / albedo), written to the scene
 * pass's `skinIrradiance` attachment for the screen-space subsurface scattering (SkinSSS.js).
 */
const skinIrradiance = property( 'vec3', 'SkinIrradiance' );

class SkinLightingModel extends PhysicalLightingModel {

	finish( builder ) {

		super.finish( builder );
		const { reflectedLight } = builder.context;
		skinIrradiance.assign( reflectedLight.directDiffuse.add( reflectedLight.indirectDiffuse ).div( diffuseContribution.max( 1e-3 ) ) );

	}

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

		reflectedLight.directSpecular.addAssign( dotNL.mul( lightColor ).mul( spec ).mul( p.specular ).mul( this.cavity ?? float( 1 ) ) );

		// --- back scatter (thin regions lit from behind). There is no thickness here, so it is limited
		// to surfaces seen edge-on (ear rims, nostril wings): without that a light behind the head
		// shone through the whole face and turned it orange.
		const scatterDir = lightDirection.add( Ng.mul( 0.25 ) ).normalize();
		const back = positionViewDirection.dot( scatterDir.negate() ).clamp().pow( 4.0 );
		const facingAway = Ng.dot( lightDirection ).negate().clamp();
		const edgeOn = Ng.dot( positionViewDirection ).abs().oneMinus().pow( 2 );
		reflectedLight.directDiffuse.addAssign(
			back.mul( facingAway ).mul( edgeOn ).mul( p.backScatter ).mul( p.enabled ).mul( p.backScatterColor ).mul( lightColor ).mul( diffuseContribution )
		);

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
		// per character (setAlbedoScale): baked "complete" head maps carry AO and need ~2, clean ones 1
		this.albedoScale = uniform( 1 );
		const albedo = base.mul( p.albedoGain ).mul( this.albedoScale );
		const luma = albedo.dot( vec3( 0.2126, 0.7152, 0.0722 ) );
		this.colorNode = mix( vec3( luma ), albedo, p.saturation ); // skin is opaque
		// irradiance + skin mask for the screen-space SSS (ignored by passes without that attachment)
		this.mrtNode = mrt( { skinIrradiance: vec4( skinIrradiance, 1 ) } );

		// --- pore-level detail
		const micro = skinMicroNormalNode( uv().mul( p.microTiling ) );
		if ( this.normalMap ) {

			// whiteout blend of the tiling micro-normal into the baked normal (tangent space), then
			// the usual normal-map path with the material's normalScale (the panel's Normal control)
			const base = texture( this.normalMap ).xyz.mul( 2 ).sub( 1 );
			const m = micro.xyz.mul( 2 ).sub( 1 );
			const n = vec3( base.xy.add( m.xy.mul( p.microNormal ) ), base.z ).normalize();
			this.normalNode = normalMap( n.mul( 0.5 ).add( 0.5 ), materialReference( 'normalScale', 'vec2' ) );

		}

		// per-texel specular (F0 and F90 scale): SRMF S relative to its skin average (setSpecularMap),
		// times the micro pores relative to their average height; both average out to 1 with distance
		this.specularMean = uniform( 0 ); // 0 = no SRMF map
		let mask = mix( float( 1 ), micro.a.div( microHeightMean ), p.microCavity );
		if ( this.roughnessMap ) {

			const s = texture( this.roughnessMap ).r.div( this.specularMean.max( 1e-3 ) );
			mask = mask.mul( mix( float( 1 ), s, p.cavity.mul( step( 1e-3, this.specularMean ) ) ) );

		}

		this.specularIntensityNode = mask.clamp( 0, 2 );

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

	/**
	 * The roughness map is MetaHuman's packed SRMF (Specular, Roughness, Metallic, Fuzz): use its S
	 * channel, whose skin average is `mean` (0-1), as per-texel specular.
	 */
	setSpecularMap( mean ) {

		this.specularMean.value = mean;

	}

	/** Average roughness of this material's map (times its factor): normalised to SKIN_ROUGHNESS_REF. */
	setTextureRoughness( average ) {

		this.roughnessNorm.value = SKIN_ROUGHNESS_REF / Math.max( average, 0.05 );

	}

	/** Albedo multiplier of this character's skin, on top of the shared albedoGain. */
	setAlbedoScale( k ) {

		this.albedoScale.value = k;

	}

	/** Average albedo (linear RGB, before the gain) that the contrast control pivots around. */
	setAlbedoMean( r, g, b ) {

		this.albedoMean.value.setRGB( r, g, b );

	}

	setupLightingModel() {

		const model = new SkinLightingModel( false, this.useSheen, false, false, false, false );
		model.cavity = this.cavity ?? null; // mouth bag darkening (setMouthCavity)
		return model;

	}

}
