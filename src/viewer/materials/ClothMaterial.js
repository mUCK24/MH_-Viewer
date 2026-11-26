import * as THREE from 'three/webgpu';
import { PhysicalLightingModel } from 'three/webgpu';
import {
	texture, uniform, float, vec2, vec3, vec4, mix, smoothstep, saturation, normalMap,
	normalView, diffuseContribution, BRDF_Lambert
} from 'three/tsl';

/**
 * Clothing. The library exports bake a whole outfit into one or two materials ("Cloth1",
 * "Cloth2": one colour / roughness / normal atlas each, metallic 0, emissive = albedo), so fabric,
 * leather, plastic and buttons share a material and nothing can be told apart by name. Every texel
 * is classified by its own roughness instead (roughness map G x factor): rough texels are fabric,
 * smooth ones are leather / coated / hard parts.
 *
 * - fabric: Charlie sheen (fuzz on the silhouette and at grazing angles, tinted by the fabric
 *   colour), wrapped diffuse (light bleeding round folds, like Unreal's cloth shading model) and a
 *   weaker dielectric specular (F0 ~ 0.02);
 * - hard parts: plain GGX with the full dielectric specular (F0 0.04), no sheen.
 * - metal parts: per texel from the glTF metalness map (B x metallicFactor), e.g. Viking_F's helmet;
 *   0 on the plain library exports (metallicFactor 0).
 * - fur (a material named "Fur"): alpha-hashed cards resolved by TRAA instead of a hard 0.5 cut-out.
 * One shared set of uniforms (clothParams) drives every garment, for the UI and the settings.
 */
export const clothParams = {
	brightness: uniform( 1 ),
	saturation: uniform( 1 ),
	roughness: uniform( 1 ), // multiplier on the texture roughness
	normalStrength: uniform( 1 ),
	fabricThreshold: uniform( 0.5 ), // texels rougher than this count as fabric (soft blend +-0.12)
	sheen: uniform( 0.6 ), // fabric fuzz strength
	sheenRoughness: uniform( 0.5 ),
	sheenTint: uniform( 0.7 ), // 0 = white fuzz, 1 = fuzz in the fabric colour
	softness: uniform( 0.35 ), // wrapped diffuse on fabric (0 = Lambert)
	fabricSpecular: uniform( 0.5 ), // 1 = F0 0.04
	glossSpecular: uniform( 1 )
};

class ClothLightingModel extends PhysicalLightingModel {

	constructor( fabric, ...flags ) {

		super( ...flags );
		this.fabric = fabric;

	}

	direct( input, builder ) {

		super.direct( input, builder );

		// wrapped diffuse: the extra light (N.L + w) / (1 + w) adds over the Lambert term
		const { lightDirection, lightColor, reflectedLight } = input;
		const w = clothParams.softness.mul( this.fabric );
		const NL = normalView.dot( lightDirection );
		const extra = NL.add( w ).div( w.add( 1 ) ).clamp().sub( NL.clamp() ).max( 0 );
		reflectedLight.directDiffuse.addAssign( lightColor.mul( extra ).mul( BRDF_Lambert( { diffuseColor: diffuseContribution } ) ) );

	}

}

export class ClothMaterial extends THREE.MeshPhysicalNodeMaterial {

	static get type() {

		return 'ClothMaterial';

	}

	/**
	 * @param {object} params MeshPhysicalMaterial parameters (from the glTF material)
	 * @param {THREE.Material} src the glTF material (alpha mode, factors)
	 */
	constructor( params, src ) {

		super( params );
		this.isClothMaterial = true;
		const P = clothParams;

		// roughness drives everything: per texel, from the texture (G) and the glTF factor
		const texRough = src.roughnessMap ? texture( src.roughnessMap ).g : float( 1 );
		const rough = texRough.mul( src.roughness ?? 1 ).mul( P.roughness ).clamp( 0.04, 1 );
		const metal = src.metalnessMap ? texture( src.metalnessMap ).b.mul( src.metalness ?? 1 ) : float( 0 );
		const fabric = smoothstep( P.fabricThreshold.sub( 0.12 ), P.fabricThreshold.add( 0.12 ), rough ).mul( metal.oneMinus() );
		this.roughnessNode = rough;
		this.metalnessNode = metal;
		this.fabric = fabric;

		const base = src.map ? texture( src.map ) : vec4( 1 );
		const factor = src.color ?? new THREE.Color( 1, 1, 1 );
		const albedo = saturation( base.rgb.mul( vec3( factor.r, factor.g, factor.b ) ), P.saturation ).mul( P.brightness ).clamp( 0, 1 );
		this.colorNode = vec4( albedo, base.a.mul( src.opacity ?? 1 ) );

		// fuzz: coloured like the fabric (brightened, so dark fabrics still get a visible rim)
		const fuzz = mix( vec3( 1 ), albedo.sqrt(), P.sheenTint );
		this.sheen = 1;
		this.sheenNode = fuzz.mul( P.sheen ).mul( fabric );
		this.sheenRoughnessNode = P.sheenRoughness;
		this.specularIntensityNode = mix( P.glossSpecular, P.fabricSpecular, fabric );

		if ( params.normalMap ) {

			const s = params.normalScale ?? new THREE.Vector2( 1, 1 );
			this.normalNode = normalMap( texture( params.normalMap ), vec2( s.x, s.y ).mul( P.normalStrength ) );

		}

	}

	setupLightingModel() {

		return new ClothLightingModel( this.fabric, this.useClearcoat, this.useSheen, this.useIridescence, this.useAnisotropy, this.useTransmission, this.useDispersion, this.useRetroreflection );

	}

}
