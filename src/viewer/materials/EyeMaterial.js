import * as THREE from 'three/webgpu';
import { PhysicalLightingModel } from 'three/webgpu';
import {
	Fn, Loop, If, Break, attribute, uniform, texture, texture3D, uv, vec2, vec3, vec4, float, mix, smoothstep, cross, refract, select, luminance,
	normalViewGeometry, normalView, positionView, positionViewDirection, tangentView, mrt, varying,
	diffuseColor, BRDF_GGX, BRDF_Lambert, F_Schlick, diffuseContribution, specularColorBlended, roughness
} from 'three/tsl';
import { skinIrradiance, skinParams, skinScreenScatter } from './SkinMaterial.js';
import { CORNEA_UV } from '../eyes/EyeGeometry.js';
import { LID_REACH, LID_SAMPLES, lidUniforms, tearParams } from '../eyes/TearLine.js';
import { irisLightTexture, IRIS_DEPTH, IRIS_DOME, IRIS_RADIUS, CORNEA_EDGE, MAX_ANGLE, IOR } from '../eyes/EyeCaustics.js';

/**
 * Eye shading for the generated eyeballs (eyes/EyeGeometry.js, posed by eyes/EyeRig.js). Everything
 * below the surface is worked out per pixel in eye space (mm, corneal apex at the origin, z = gaze):
 *
 * - The view ray is refracted at the real corneal surface and followed to the iris, a shallow cone at
 *   its anatomical depth, then through the iris' own relief (bright fibres stand proud of the dark
 *   crypts), so the fibres shift against each other and the pupil sits in front of nothing.
 * - Light on the iris comes from a table traced through the cornea (eyes/EyeCaustics.js): the crescent
 *   opposite the light, the light caught from the side, the dark near side. The baked iris normal map and
 *   short shadows along the relief add the fibres.
 * - One wet GGX lobe for the cornea (F0 ≈ 0.028) and a duller one for the sclera's bumpy tear film.
 * - Sclera: its diffuse irradiance goes through the skin's screen-space scattering (SkinScatter.js), so
 *   the lids' and lashes' shadows on it are soft; without that pass a light wrap stands in.
 * - Limbal arc (Chiang & Burley 2018): light entering one side of the limbus is piped through the cornea
 *   and lights up the opposite side.
 * - Lids: their outline is known in eye space (eyes/TearLine.js). Near it the eye gets less ambient light,
 *   and where the reflected ray runs into a lid or its lashes there is no reflection of the room.
 * - Unreal's baked eye maps (Models/Eyes, EyeMaps.js): a 2k iris colour / normal map that the iris alone
 *   fills, and the sclera colour / normal. Without them the glTF's single eye texture is used.
 *
 * Parameters are shared uniforms for the UI.
 */
export const eyeParams = {
	irisRecess: uniform( 1.0 ), // iris depth below the cornea, 1 = anatomical
	irisRelief: uniform( 0.5 ), // height of the iris' fibres (1 = 0.6 mm)
	pupilScale: uniform( 1.0 ), // 1 = as painted
	irisBrightness: uniform( 1.0 ),
	scleraLevel: uniform( 0.85 ), // sclera brightness ("scleraBrightness" in older settings: made for another shader, ignored)
	limbus: uniform( 0.35 ), // limbal ring darkening
	irisFocus: uniform( 1.0 ), // light focused by the cornea (0 = plain N·L on the iris)
	limbalArc: uniform( 0.5 ), // light piped to the far side of the limbus
	scleraScatter: uniform( 0.12 ), // sclera light wrap where the screen-space scattering is off
	scleraSoft: uniform( 0.5 ), // how much the screen-space scattering does to the sclera (1 = as much as to skin)
	corneaRoughness: uniform( 0.075 ), // Unreal's Cornea Roughness
	scleraRoughness: uniform( 0.16 ),
	lidShade: uniform( 1.0 ), // light and reflections the lids keep from the eye
	tearLine: tearParams.wetness, // reflections of the wet lid margins and inner corner (eyes/TearLine.js)
	irisUVRadius: uniform( 0.152 ), // painted iris of the glTF eye texture
	pupilUVRadius: uniform( 0.043 ), // its painted pupil
	refraction: uniform( 1.0 ), // 0 disables the refraction (debug / comparison)
	bakedMaps: uniform( 1.0 ), // 1 = Unreal's baked eye maps where the character has them
	pupilColor: uniform( new THREE.Color( '#050403' ) ), // painted pupils are near black
	irisColor: uniform( new THREE.Color( '#3d6e8f' ) ),
	irisTint: uniform( 0 ) // 0 = the painted iris, 1 = recoloured with irisColor (keeps the fibre detail)
};

const DEFAULTS = Object.fromEntries( Object.entries( eyeParams ).map( ( [ k, u ] ) => [ k, u.value.isColor ? u.value.clone() : u.value ] ) );

export function resetEyeLook() {

	for ( const [ k, v ] of Object.entries( DEFAULTS ) ) {

		if ( v.isColor ) eyeParams[ k ].value.copy( v );
		else eyeParams[ k ].value = v;

	}

}

const BAKED_PUPIL = 0.25; // painted pupil of the baked iris maps, in iris radii
const RELIEF_MM = 0.6;
const SCLERA_SCATTER_TINT = vec3( 1.0, 0.9, 0.88 ); // Unreal's Sclera Transmission Color, normalised
const ARC_TINT = vec3( 1.0, 0.86, 0.74 );

const circularMask = ( length, size, softness ) => smoothstep( size - softness / 2, size + softness / 2, length ).oneMinus();

function placeholder( r, g, b ) {

	const t = new THREE.DataTexture( new Uint8Array( [ r, g, b, 255 ] ), 1, 1 );
	t.minFilter = t.magFilter = THREE.LinearFilter; // sampled like the baked maps, so the shader code is the same with or without them
	t.needsUpdate = true;
	return t;

}

const FLAT_NORMAL = placeholder( 128, 128, 255 );
const GREY = placeholder( 128, 128, 128 );

class EyeLightingModel extends PhysicalLightingModel {

	direct( { lightDirection: L, lightColor, reflectedLight } ) {

		const P = eyeParams, E = this.eye;
		const N = normalView; // smooth cornea / sclera normal map
		const dotNL = N.dot( L ).clamp();

		// wet cornea and sclera: one GGX lobe
		const spec = BRDF_GGX( { lightDirection: L, f0: specularColorBlended, f90: float( 1 ), roughness } );
		reflectedLight.directSpecular.addAssign( dotNL.mul( lightColor ).mul( spec ).mul( E.lids.open( L ) ) );

		// ---- the light in eye space
		const l = vec3( L.dot( E.U ), L.dot( E.V ), L.dot( E.F ) ).toVar();
		const side = l.xy.length().max( 1e-4 );
		const towards = l.xy.div( side ); // across the iris, towards the light

		// iris: what the cornea lets through, focused
		const spot = E.hit.div( IRIS_RADIUS );
		const along = spot.dot( towards ), across = spot.dot( vec2( towards.y.negate(), towards.x ) ).abs();
		const angle = l.z.clamp( - 1, 1 ).acos().div( MAX_ANGLE );
		const focused = texture3D( irisLightTexture(), vec3( along.mul( 0.5 ).add( 0.5 ), across, angle.mul( 23 / 24 ).add( 0.5 / 24 ) ), 0 ).r;
		// the limbus is translucent, so the rim is never quite dark
		const rim = smoothstep( 0.6, 1, spot.length() ).mul( l.z.mul( 0.5 ).add( 0.5 ) ).mul( 0.22 );
		const plain = l.z.clamp();
		const light = mix( plain, focused.max( rim ), P.irisFocus );

		// fibres: their slope against the refracted light, relative to a flat iris, and their short shadows
		const inside = refract( vec3( l.xy, l.z.max( 0.05 ) ).normalize().negate(), vec3( 0, 0, 1 ), 1 / IOR ).negate();
		const slope = E.irisNormal.dot( inside ).max( 0 ).div( inside.z.max( 0.3 ) );
		const iris = light.mul( slope.min( 2.5 ) ).mul( E.reliefShadow( inside ) );

		// sclera: Lambert; light wrapped past the terminator (energy-normalised, slightly warm) where the
		// screen-space scattering doesn't do it
		const w = P.scleraScatter.mul( skinScreenScatter.mul( P.scleraSoft.sign() ).oneMinus() );
		const wrapped = N.dot( L ).add( w ).div( w.add( 1 ) ).clamp().div( w.add( 1 ) );
		const sclera = vec3( dotNL ).add( SCLERA_SCATTER_TINT.mul( wrapped.sub( dotNL ).max( 0 ) ) );

		// limbal arc: on the limbus, opposite a light from the side
		const opposite = E.radialDir.dot( towards ).negate().clamp().pow( 3 );
		const arc = ARC_TINT.mul( opposite.mul( smoothstep( 0.45, 0.95, side ) ).mul( smoothstep( - 0.35, 0.1, l.z ) ).mul( E.limbusBand ).mul( P.limbalArc ) );

		// light reflected by the cornea doesn't reach the iris / sclera
		const halfDir = L.add( positionViewDirection ).normalize();
		const F = F_Schlick( { f0: specularColorBlended, f90: float( 1 ), dotVH: positionViewDirection.dot( halfDir ).clamp() } );
		const diffuse = mix( sclera, vec3( iris ), E.irisMask ).add( arc );
		// the shadow maps hold the lids' shadow, but not what the lashes and the lid's thickness add
		reflectedLight.directDiffuse.addAssign( diffuse.mul( E.lids.light.sqrt() ).mul( lightColor ).mul( BRDF_Lambert( { diffuseColor: diffuseContribution } ) ).mul( F.oneMinus() ) );

	}

	indirect( builder ) {

		super.indirect( builder );
		const { indirectDiffuse, indirectSpecular } = builder.context.reflectedLight;
		const { lids } = this.eye;
		indirectDiffuse.mulAssign( lids.light );
		const mirrored = positionViewDirection.negate().reflect( normalView );
		indirectSpecular.mulAssign( lids.open( mirrored ).mul( 0.92 ).add( 0.08 ) ); // a lid is dark, not black

	}

	finish( builder ) {

		super.finish( builder );
		const { directDiffuse, indirectDiffuse } = builder.context.reflectedLight;
		skinIrradiance.assign( directDiffuse.add( indirectDiffuse ).div( diffuseContribution.max( 1e-4 ) ) );

	}

}

export class EyeMaterial extends THREE.MeshPhysicalNodeMaterial {

	static get type() {

		return 'EyeMaterial';

	}

	constructor( parameters ) {

		super( parameters );
		this.isEyeMaterial = true;
		const P = eyeParams;
		const map = this.map;
		const nmap = this.normalMap;
		const nscale = this.normalScale.clone();

		// Unreal's baked eye maps (setEyeMaps); 1 while this material has them
		this.hasBakedMaps = uniform( 0 );
		const baked = this.hasBakedMaps.mul( P.bakedMaps );

		// ---- eye space in view space: the normal and the U axis are known in both
		const p = attribute( 'eyeCoord', 'vec3' ); // mm
		const n = attribute( 'eyeNormal', 'vec3' ).normalize();
		const M = attribute( 'eyeUVMap', 'vec4' );
		const uvc = attribute( 'eyeUVCenter', 'vec2' );
		const N0 = normalViewGeometry;
		const U = tangentView.normalize();
		// N0 = x U + y V + z F  ->  rotate W (N0 without its U part) back by the angle atan(y, z)
		const W = N0.sub( U.mul( n.x ) ).normalize();
		const yz = n.yz.length().max( 1e-4 );
		const F = W.mul( n.z.div( yz ) ).add( cross( U, W ).mul( n.y.div( yz ) ) ).normalize();
		const V = cross( F, U );

		const uvDir = ( xy ) => vec2( M.x.mul( xy.x ).add( M.y.mul( xy.y ) ), M.z.mul( xy.x ).add( M.w.mul( xy.y ) ) );

		// ---- through the cornea onto the iris
		const viewDir = positionViewDirection; // surface -> eye
		const v = vec3( viewDir.dot( U ), viewDir.dot( V ), viewDir.dot( F ) );
		const bent = refract( v.negate(), n, 1 / IOR );
		const ray = mix( v.negate(), bent, P.refraction );
		const run = ray.xy.div( ray.z.negate().max( 0.12 ) ); // sideways mm per mm of depth
		const irisZ = ( xy ) => P.irisRecess.mul( xy.length().div( CORNEA_EDGE ).oneMinus().max( 0 ).mul( IRIS_DOME ).sub( IRIS_DEPTH ) );
		const reach = ( z ) => p.xy.add( run.mul( p.z.sub( z ).max( 0 ) ) );
		const base = reach( irisZ( reach( irisZ( p.xy ) ) ) );

		// ---- iris texture lookup: pupil dilation is a radial remap [0, p1] -> [0, p0], [p1, 1] -> [p0, 1]
		const pupilOfEye = uniform( new THREE.Vector2( 1, 1 ) ).onObjectUpdate( ( { object } ) => object?.userData.eyePupil ?? ONE );
		const pupilMorph = mix( pupilOfEye.x, pupilOfEye.y, attribute( 'eyeIndex', 'float' ).clamp() );
		const p0 = mix( P.pupilUVRadius.div( P.irisUVRadius ), float( BAKED_PUPIL ), baked );
		const p1 = varying( p0.mul( P.pupilScale ).mul( pupilMorph ).clamp( 0.08, 0.8 ), 'vEyePupil' );
		const lookup = ( xy ) => { // -> (direction in uv, remapped radius): the iris alone fills 0 … 1

			const r = xy.length().div( IRIS_RADIUS );
			const d = uvDir( xy );
			// no select(): what its first branch computes is not there for the second one
			const remapped = r.min( p1 ).mul( p0.div( p1 ) ).add( r.sub( p1 ).max( 0 ).mul( p0.oneMinus().div( p1.oneMinus() ) ) );
			return d.div( d.length().max( 1e-6 ) ).mul( remapped );

		};

		const bakedUV = ( xy ) => lookup( xy ).mul( 0.5 ).add( 0.5 );
		const gltfUV = ( xy ) => lookup( xy ).mul( P.irisUVRadius ).add( uvc );

		// ---- relief: fibres brighter than their surroundings stand proud
		this.irisMapNode = texture( GREY, uv() );
		const irisMap = this.irisMapNode;
		const baseUV = bakedUV( base );
		const lod = baseUV.dFdx().length().max( baseUV.dFdy().length() ).mul( 1024 ).max( 1 ).log2().clamp( 0, 6 );
		const around = luminance( irisMap.sample( baseUV ).level( 5 ).rgb ).max( 0.004 );
		const height = ( xy ) => luminance( irisMap.sample( bakedUV( xy ) ).level( lod ).rgb ).div( around ).mul( 0.5 ).clamp( 0, 1 );
		const tall = P.irisRelief.mul( RELIEF_MM ).mul( baked );
		const relief = Fn( () => {

			// computed here, before the If: the shader uses them after it as well
			for ( const node of [ run, tall, lod, around, p0, p1 ] ) node.toVar();
			const STEPS = 8;
			const top = base.sub( run.mul( tall ) ).toVar();
			const at = base.toVar();
			const before = float( 0 ).toVar();
			If( tall.greaterThan( 0.001 ), () => {

				Loop( { start: 0, end: STEPS }, ( { i } ) => {

					const depth = float( i ).div( STEPS - 1 ).toVar();
					at.assign( top.add( run.mul( tall.mul( depth ) ) ) );
					const gap = height( at ).oneMinus().sub( depth ).toVar(); // > 0: still above the fibres
					If( gap.lessThanEqual( 0 ), () => {

						// back to where the ray crossed the surface between the two last steps
						const back = gap.negate().div( before.sub( gap ).max( 1e-4 ) ).div( STEPS - 1 );
						at.subAssign( run.mul( tall.mul( back.min( depth ) ) ) );
						Break();

					} );
					before.assign( gap );

				} );

			} );
			return at;

		} )();
		const hit = relief.toVar( 'eyeHit' ); // where the line of sight meets the iris, mm

		// ---- masks: baked maps = Unreal's soft ones; glTF texture = a crisp edge at the painted limbus
		const uvSurface = uv();
		const uvLength = uvSurface.sub( uvc ).length();
		const rSurface = uvLength.div( P.irisUVRadius );
		const gltfMask = smoothstep( 0.94, 1.04, rSurface ).oneMinus();
		const irisMask = mix( gltfMask, circularMask( uvLength, CORNEA_UV - 0.01, 0.0628 ), baked );
		const corneaMask = mix( gltfMask, circularMask( uvLength, CORNEA_UV, 0.055 ), baked );

		const rr = hit.length().div( IRIS_RADIUS );

		// ---- albedo
		this.scleraMapNode = texture( GREY, uvSurface );
		this.irisNormalMapNode = texture( FLAT_NORMAL, bakedUV( hit ) );
		this.scleraNormalMapNode = texture( FLAT_NORMAL, uvSurface );
		const bakedAlbedo = mix( this.scleraMapNode.rgb, irisMap.sample( bakedUV( hit ) ).level( lod ).rgb, corneaMask );
		const uvEye = mix( uvSurface, gltfUV( hit ), corneaMask );
		let albedo = mix( map ? texture( map, uvEye ).rgb : vec3( 0.8 ), bakedAlbedo, baked );

		// iris colour: keep the painted fibres' brightness pattern, replace their colour
		// hue / saturation from the picked colour, brightness from the painted iris (so a recoloured
		// iris sits in the eye like the original; "Iris bright" still scales it)
		const pickLuma = luminance( P.irisColor ).max( 1e-3 );
		const fibre = luminance( albedo ).div( pickLuma );
		const irisOnly = corneaMask.mul( smoothstep( p1.mul( 0.9 ), p1.mul( 1.25 ), rr ) );
		albedo = mix( albedo, P.irisColor.mul( fibre ), P.irisTint.mul( irisOnly ) );
		// pupil: replaced by the pupil colour inside the (dilated) pupil, seen through the cornea
		const pupilMask = smoothstep( p1.mul( 0.86 ), p1.mul( 1.05 ), rr ).oneMinus().mul( corneaMask );
		albedo = mix( albedo, P.pupilColor, pupilMask );
		// looking past the iris' edge from the side: the dark root behind the limbus
		const root = smoothstep( 1.02, 1.35, rr ).mul( 0.85 ).oneMinus();

		const limbalRing = float( 1 ).sub( P.limbus.mul( smoothstep( 0.72, 0.98, rr ).mul( smoothstep( 0.98, 1.12, rSurface ).oneMinus() ) ) );
		this.colorNode = albedo.mul( mix( P.scleraLevel, P.irisBrightness.mul( limbalRing ).mul( root ), corneaMask ) );

		// ---- surface normal: smooth cornea, sclera normal map (derivative frame on the smooth normal;
		// Unreal's maps are DirectX, green = +v, the glTF one carries its own flip in normalScale)
		const q0 = positionView.dFdx(), q1 = positionView.dFdy();
		const st0 = uvSurface.dFdx(), st1 = uvSurface.dFdy();
		const q1perp = q1.cross( N0 ), q0perp = N0.cross( q0 );
		const T = q1perp.mul( st0.x ).add( q0perp.mul( st1.x ) );
		const B = q1perp.mul( st0.y ).add( q0perp.mul( st1.y ) );
		const s = T.dot( T ).max( B.dot( B ) ).max( 1e-20 ).inverseSqrt();
		const tnGltf = nmap ? texture( nmap, uvSurface ).xyz.mul( 2 ).sub( 1 ).mul( vec3( nscale.x, nscale.y, 1 ) ) : vec3( 0, 0, 1 );
		const tn = mix( tnGltf, this.scleraNormalMapNode.xyz.mul( 2 ).sub( 1 ), baked );
		const scleraN = T.mul( s ).mul( tn.x ).add( B.mul( s ).mul( tn.y ) ).add( N0.mul( tn.z ) ).normalize();
		this.normalNode = mix( scleraN, N0, irisMask ).normalize();

		// ---- iris normal, in eye space: the baked map on the iris plane (+u / +v from the eye -> uv map)
		const det = M.x.mul( M.w ).sub( M.y.mul( M.z ) );
		const Ti = vec2( M.w, M.z.negate() ).div( det ).normalize(); // d(xy)/du
		const Bi = vec2( M.y.negate(), M.x ).div( det ).normalize(); // d(xy)/dv
		const tni = this.irisNormalMapNode.xyz.mul( 2 ).sub( 1 );
		const irisNormal = mix( vec3( 0, 0, 1 ), vec3( Ti.mul( tni.x ).add( Bi.mul( tni.y ) ), tni.z ).normalize(), baked ).normalize();

		// shadow of the fibres between the iris and the light (a few steps towards it)
		const reliefShadow = ( inside ) => {

			const across = inside.xy.div( inside.z.max( 0.35 ) ).mul( tall );
			const here = height( hit );
			let blocked = float( 0 );
			for ( const k of [ 0.18, 0.42, 0.75 ] ) blocked = blocked.max( height( hit.add( across.mul( k ) ) ).sub( here ).sub( k ) );
			return blocked.mul( 2.2 ).clamp( 0, 0.8 ).oneMinus();

		};

		// ---- the lids: how far (mm) this point is from their margins, over the eye's surface
		const first = uniform( 0 ).onObjectUpdate( ( { object } ) => object?.userData.eyeFirst ?? 0 );
		const row = varying( first.add( attribute( 'eyeIndex', 'float' ) ), 'vEyeLids' ).add( 0.5 ).toInt().mul( lidUniforms.stride );
		const lidRow = ( i ) => lidUniforms.data.element( row.add( i ) );
		const [ mx, my ] = [ lidRow( 0 ), lidRow( 1 ) ];
		const x = mx.xyz.dot( p ).add( mx.w ), y = my.xyz.dot( p ).add( my.w );
		const step = 2 * LID_REACH / ( LID_SAMPLES - 1 );
		const column = x.add( LID_REACH ).div( step ).clamp( 0, LID_SAMPLES - 1.001 );
		const outline = mix( lidRow( column.toInt().add( 3 ) ), lidRow( column.toInt().add( 4 ) ), column.fract() );
		const margin = outline.xy, slope = outline.zw;
		const gap = vec2( margin.x.sub( y ), y.sub( margin.y ) ).div( slope.mul( slope ).add( 1 ).sqrt() ).max( 0 ); // upper, lower
		const strength = P.lidShade.mul( lidUniforms.on );
		// the tear line covers the first 0.5 - 0.8 mm; the upper lid overhangs further and carries the lashes
		const shut = gap.sub( 0.5 ).max( 0 ).negate().div( vec2( 3, 1.5 ) ).exp().mul( vec2( 0.92, 0.6 ) );
		const openness = mix( 1, shut.x.oneMinus().mul( shut.y.oneMinus() ), strength );
		// light that gets there anyway has bounced off skin
		const lidLight = vec3( openness.pow( 0.9 ), openness.pow( 1.06 ), openness.pow( 1.1 ) );
		const lidUp = U.mul( my.x ).add( V.mul( my.y ) ).add( F.mul( my.z ) ).normalize();
		const lidSide = U.mul( mx.x ).add( V.mul( mx.y ) ).add( F.mul( mx.z ) ).normalize();
		// 1 where the direction clears both lids: how steeply it leaves the eye against how far the lid is
		// and how high it stands (with the lashes' roots)
		const open = ( dir ) => {

			const sideways = dir.dot( lidSide ), upwards = dir.dot( lidUp ), out = dir.dot( N0 ).max( 0 );
			const towards = vec2( upwards.sub( sideways.mul( slope.x ) ), sideways.mul( slope.y ).sub( upwards ) );
			const clear = out.mul( gap ).div( vec2( 2.8, 1.2 ) ).sub( towards );
			const pass = smoothstep( vec2( - 0.3 ), vec2( 0.35 ), clear );
			return mix( 1, pass.x.mul( pass.y ), strength );

		};

		// ---- handed to the lighting model
		const rs = p.xy.length();
		this.eyeNodes = {
			lids: { light: lidLight, open }, U, V, F, hit, irisMask, irisNormal, reliefShadow,
			radialDir: p.xy.div( rs.max( 1e-4 ) ),
			limbusBand: smoothstep( CORNEA_EDGE - 1.1, CORNEA_EDGE - 0.1, rs ).mul( smoothstep( CORNEA_EDGE + 0.1, CORNEA_EDGE + 0.9, rs ).oneMinus() )
		};

		// ---- specular: one wet lobe, F0 = ((1.4 - 1) / (1.4 + 1))² ≈ 0.028
		this.roughnessNode = mix( P.scleraRoughness, P.corneaRoughness, corneaMask );
		this.metalness = 0;
		this.ior = 1.4;
		this.specularIntensity = 1;
		this.clearcoat = 0;

		// ---- sclera irradiance for the skin's screen-space scattering (a = view z < 0 marks what is
		// scattered, see SkinMaterial); the iris, below clear glass, stays sharp
		const scatters = corneaMask.lessThan( 0.5 ).and( P.scleraSoft.greaterThan( 0 ) ).and( skinParams.enabled.greaterThan( 0.5 ) );
		this.mrtNode = mrt( {
			// the scattering adds ( blurred − sharp irradiance ) × this albedo: less of it, less softening
			diffuseColor: vec4( diffuseColor.rgb.mul( mix( P.scleraSoft, 1, corneaMask ) ), diffuseColor.a ),
			sss: vec4( skinIrradiance, select( scatters, positionView.z, float( 1 ) ) )
		} );

	}

	/**
	 * Unreal's baked eye maps (EyeMaps.js): { iris, irisNormal, sclera, scleraNormal } textures
	 * (normal maps DirectX, as exported), or null for the glTF eye texture.
	 */
	setEyeMaps( maps ) {

		this.irisMapNode.value = maps?.iris ?? GREY;
		this.scleraMapNode.value = maps?.sclera ?? GREY;
		this.irisNormalMapNode.value = maps?.irisNormal ?? FLAT_NORMAL;
		this.scleraNormalMapNode.value = maps?.scleraNormal ?? FLAT_NORMAL;
		this.hasBakedMaps.value = maps?.iris && maps?.sclera ? 1 : 0;

	}

	setupLightingModel() {

		const model = new EyeLightingModel();
		model.eye = this.eyeNodes;
		return model;

	}

}

const ONE = new THREE.Vector2( 1, 1 );
