import { MeshPhysicalNodeMaterial, PhysicalLightingModel, Color, DataTexture, LinearFilter } from 'three/webgpu';
import {
	BRDF_GGX, BRDF_Lambert, F_Schlick,
	diffuseContribution, specularColorBlended, roughness,
	normalView, normalViewGeometry, positionViewDirection, positionView, property, mrt,
	uniform, vec3, vec4, float, mix, materialRoughness, materialColor, varying, textureLoad, ivec2, vertexIndex,
	texture, normalMap, materialReference, sRGBTransferEOTF, sRGBTransferOETF, attribute, normalLocal
} from 'three/tsl';
import { teethParams } from './TeethMaterial.js';

/**
 * Real-time skin approximation in the spirit of Unreal's Subsurface Profile shading model,
 * built from techniques that hold up without a screen-space diffusion pass:
 *
 * - Per-channel normal blurring: red light "sees" a softer surface than blue, because it
 *   travels further under the skin. We blend the detail normal towards the geometric
 *   normal with a different weight per RGB channel. It stands in for the screen-space
 *   scattering below, so it only covers the part that pass doesn't (1 − SSS amount);
 *   applying both blurred the pores away.
 * - The detail normal map is sampled with a negative mip bias ("Pore detail"): at portrait
 *   distance pores are 1-2 pixels, and the default mip averaged them out. TRAA resolves the
 *   extra shimmer.
 * - Per-channel wrapped diffuse: light bleeds past the terminator, more in red, which
 *   produces the warm falloff of pre-integrated skin shading.
 * - Dual-lobe GGX specular (Unreal defaults: 0.75x / 1.3x roughness, 0.85 mix) for the
 *   tight oily sheen on top of the broad dielectric lobe.
 * - Thin-slab back-scatter for ears / nostrils when lit from behind.
 * - Screen-space diffusion (SkinScatter.js, like Unreal's Subsurface Profile): the diffuse
 *   irradiance goes to the scene pass' `sss` target and is blurred with a skin profile.
 * - Specular occlusion from the albedo ("cavity"): pores and creases are darker in the texture
 *   and should not catch highlights or environment reflections (MetaHumans use a cavity map).
 *   With a packed MetaHuman SRM(F) map as roughness texture (R = specular, G = roughness,
 *   B = metalness) its specular channel is used instead: real pore-level specular.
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
	// floor under the final roughness: MetaHuman SRMF maps hold G ≈ 0 on the lid margins (waterline,
	// eye corners) and the line between the lips, which roughnessMul can't lift and which rendered as
	// mirror-like highlights there at any Roughness setting
	roughnessMin: uniform( 0.25 ),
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
	cavity: uniform( 0.6 ),
	// how many mip levels sharper the skin normal map is sampled (0 = the GPU's choice)
	poreDetail: uniform( 0.75 )
};

/** 1 while PostFX runs the screen-space skin scattering (set by PostFX.rebuild; not a look setting). */
export const skinScreenScatter = uniform( 0 );

/**
 * Diffuse irradiance of the skin (diffuse light / albedo), assigned by the lighting model and
 * written to the scene pass' `sss` target. One shared node, so both refer to the same variable
 * (EyeMaterial's sclera goes the same way).
 */
export const skinIrradiance = property( 'vec3', 'skinIrradiance' );

/** Average roughness of the loaded skin's roughness map (glTF G channel); set on load. */
export const skinInfo = { textureRoughness: 0.6 };

/**
 * Every character's skin roughness map is normalised to this average before `roughnessMul`, so one
 * shared config gives every character the same average skin roughness (REF x roughnessMul): the maps
 * themselves average anywhere from ~0.45 to ~0.7, which made the same settings glossy on one
 * character and matte on another. The texture's pore-level detail is kept.
 */
export const SKIN_ROUGHNESS_REF = 0.6;

// filtered like the maps it stands in for: a DataTexture's default Nearest filtering makes three
// read it with textureLoad (no sampler), so the shader code depended on which texture a node held
// when it was built, and a precompiled shader did not match the frame's
const WHITE = new DataTexture( new Uint8Array( [ 255, 255, 255, 255 ] ), 1, 1 );
WHITE.minFilter = WHITE.magFilter = LinearFilter;
WHITE.needsUpdate = true;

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

		// --- diffuse: blurred normals + wrap per channel. The blur only covers what the screen-space
		// scattering leaves sharp (1 - SSS amount), or the diffuse is blurred twice.
		const blur = p.normalBlur.mul( skinScreenScatter.mul( p.sssStrength.clamp( 0, 1 ) ).oneMinus() );
		const nR = mix( N, Ng, blur.x ).normalize();
		const nG = mix( N, Ng, blur.y ).normalize();
		const nB = mix( N, Ng, blur.z ).normalize();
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

/** The rendered mesh's weight of a morph target, as a uniform (0 when the mesh has no such target). */
const morphWeight = ( name ) => uniform( 0 ).onObjectUpdate( ( { object } ) => {

	const i = object?.morphTargetDictionary?.[ name ];
	return i === undefined ? 0 : object.morphTargetInfluences[ i ];

} );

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
		this.roughnessNode = materialRoughness.mul( this.roughnessNorm ).mul( p.roughnessMul ).add( p.roughnessBias ).max( p.roughnessMin ).clamp( 0.05, 1 );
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
		const albedoCavity = mix( float( 1 ), ratio.smoothstep( 0.35, 1.0 ), p.cavity );
		// with a packed SRM roughness map (setPackedSpecular), its red channel is the specular: relative
		// to its skin average, so the Specular level stays where it was and Cavity scales the variation
		this.specPacked = uniform( 0 );
		this.specMean = uniform( 0.5 );
		const rough = texture( WHITE ).onObjectUpdate( ( { material } ) => material.roughnessMap ?? WHITE );
		this.roughSpecMap = rough; // set again when the shader is built (setup)
		const specVariation = rough.r.div( this.specMean.max( 0.02 ) ).clamp( 0, 2.5 );
		this.albedoCavity = mix( albedoCavity, mix( float( 1 ), specVariation, p.cavity ), this.specPacked );

		// diffuse irradiance + view depth for the screen-space scattering: a = view z (< 0) marks
		// skin, a ≥ 0 is not blurred (Subsurface off, and every other material, see PostFX)
		this.mrtNode = mrt( { sss: vec4( skinIrradiance, mix( float( 1 ), positionView.z, p.enabled ) ) } );

	}

	/**
	 * Blink normals (BlinkNormals.js): the exports' morph targets carry no normals, so a closed lid
	 * kept the open lid's fold normals and shaded as a dark band. Meshes with the `blinkNormalL / R`
	 * attributes get them added, times the blink weights, before skinning.
	 */
	setupPosition( builder ) {

		if ( builder.geometry?.hasAttribute( 'blinkNormalL' ) ) {

			const delta = attribute( 'blinkNormalL', 'vec3' ).mul( morphWeight( 'CTRL_expressions_eyeBlinkL' ) )
				.add( attribute( 'blinkNormalR', 'vec3' ).mul( morphWeight( 'CTRL_expressions_eyeBlinkR' ) ) );
			normalLocal.assign( normalLocal.add( delta ).normalize() );

		}

		return super.setupPosition( builder );

	}

	setup( builder ) {

		// the specular read holds the material's own roughness map when the shader is built: three
		// gives one binding to texture nodes holding the same texture, so a placeholder still in place
		// (the update swaps the map in later) changed the code, and a precompiled shader missed the
		// frame's
		this.roughSpecMap.value = this.roughnessMap ?? WHITE;
		return super.setup( builder );

	}

	/**
	 * The skin normal map with a negative mip bias (skinParams.poreDetail). Its own texture node
	 * follows `this.normalMap`, so swapping maps (HeadMaps.js) keeps working.
	 */
	setupNormal() {

		if ( this.normalNode || ! this.normalMap ) return super.setupNormal();
		const map = texture( this.normalMap ).onObjectUpdate( ( { material } ) => material.normalMap ?? undefined );
		const node = normalMap( map.bias( skinParams.poreDetail.negate() ), materialReference( 'normalScale', 'vec2' ) );
		node.normalMapType = this.normalMapType;
		return node;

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
		// only the shader nodes hold it: freed with the material (Character.dispose)
		this.addEventListener( 'dispose', () => tex.dispose() );

	}

	/**
	 * Unreal's animated colour map for blinks (AnimatedMaps.js): a closed lid shows skin that the
	 * open lid folds away, painted with the fold's shadow. Unreal blends in the "cm1" delta map there
	 * (MF_skin_animated, Use Delta Maps): sRGB( base ) + ( cm1 − 0.5 ) · 0.5, through the
	 * T_head_wm1_msk_01 region mask (R = left lid, G = right) times the head_wm1_blink_L / R curves,
	 * here the mesh's own eyeBlinkL / R morph weights.
	 */
	setBlinkMaps( delta, mask ) {

		const m = texture( mask );
		const w = m.r.mul( morphWeight( 'CTRL_expressions_eyeBlinkL' ) ).add( m.g.mul( morphWeight( 'CTRL_expressions_eyeBlinkR' ) ) ).clamp( 0, 1 );
		const base = this.colorNode.max( 0 );
		const lid = sRGBTransferEOTF( sRGBTransferOETF( base ).add( texture( delta ).rgb.sub( 0.5 ).mul( 0.5 ) ).clamp( 0, 1 ) );
		this.colorNode = mix( base, lid, w );
		this.needsUpdate = true;

	}

	/** Average roughness of this material's map (times its factor): normalised to SKIN_ROUGHNESS_REF. */
	setTextureRoughness( average ) {

		this.roughnessNorm.value = SKIN_ROUGHNESS_REF / Math.max( average, 0.05 );

	}

	/**
	 * The roughness map is a packed MetaHuman SRM map (R = specular): use its red channel as the
	 * specular, `mean` being its average over the skin (null = a plain roughness map).
	 */
	setPackedSpecular( mean ) {

		this.specPacked.value = mean ? 1 : 0;
		if ( mean ) this.specMean.value = mean;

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
