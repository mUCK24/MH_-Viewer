import * as THREE from 'three/webgpu';
import { PhysicalLightingModel } from 'three/webgpu';
import {
	attribute, uniform, texture, uv, vec2, vec3, float, mix, smoothstep, cross, refract, select, luminance,
	normalViewGeometry, normalView, positionView, positionViewDirection, tangentView,
	BRDF_GGX, BRDF_Lambert, F_Schlick, diffuseContribution, specularColorBlended, roughness
} from 'three/tsl';

/**
 * Eye shading after Unreal's MetaHuman eye (M_eye_eyeball_unified + the Eye shading model), for
 * MetaHuman eyes: a sphere with a planar-projected texture (iris centred in UV space, radius ≈ 0.15).
 *
 * - Cornea refraction: the view ray is refracted at the eyeball surface (Unreal's IoR 1.41) and
 *   intersected with a recessed iris plane; the iris is sampled where the refracted ray lands, so
 *   it sits *inside* the eye and shifts with parallax.
 * - One wet specular lobe for the cornea and the sclera's tear film (GGX, F0 ≈ 0.028, Unreal's
 *   "Cornea Roughness"), on the smooth cornea / the sclera normal map. The iris has none of its own.
 * - Iris lighting as in Unreal's EyeBxDF: N·L on the (slightly cupped) iris normal times a caustic
 *   lobe around the "caustic normal", which leans from the iris plane towards the inside of the
 *   cornea with distance from the pupil: light from one side focuses on the opposite side of the
 *   iris (the crescent). "Caustics compensation" brightens the iris where the cornea is seen at a
 *   grazing angle. (Unreal's "fake AO" darkening is its Low / Medium quality path only: not used.)
 * - Sclera: Lambert plus light wrapped past the terminator (it is translucent; Unreal blurs it with
 *   the eye subsurface profile).
 * - Unreal's baked eye maps (Models/Eyes, EyeMaps.js): a 2k iris colour / normal map that the iris
 *   alone fills, and the sclera colour / normal. Without them the glTF's single eye texture (512²
 *   in the exports) is used, iris sampled at the refracted UV.
 * - Pupil dilation (radial remap), pupil and iris recolouring, limbal ring, brightness controls.
 *
 * Geometry is preprocessed once (prepareEyeGeometry): every eyeball gets a constant frame
 * (U = +u direction, stored as the skinned `tangent`, so it follows the eye bones), unit-sphere
 * eye coordinates and the eye -> UV mapping. Parameters are shared uniforms for the UI.
 */
export const eyeParams = {
	irisDepth: uniform( 0.16 ), // iris plane below the limbus, in eyeball radii
	pupilScale: uniform( 1.0 ), // 1 = as painted
	irisBrightness: uniform( 1.0 ),
	scleraBrightness: uniform( 1.0 ),
	limbus: uniform( 0.35 ), // limbal ring darkening
	caustic: uniform( 1.0 ), // iris caustic lobe (0 = plain N·L on the iris)
	causticBoost: uniform( 2.5 ), // Unreal's caustics compensation: iris albedo × this at grazing angles
	scleraScatter: uniform( 0.12 ), // sclera light wrap (Unreal: Sclera Transmission Spread)
	corneaRoughness: uniform( 0.075 ), // Unreal's Cornea Roughness (cornea and wet sclera)
	irisUVRadius: uniform( 0.152 ), // MetaHuman default ~0.15
	pupilUVRadius: uniform( 0.043 ), // painted pupil of the glTF eye texture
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

/**
 * Adds `tangent` (per-eye +u axis), `eyeCoord` (unit-sphere coordinates in the eye frame:
 * x along U, y along V = F × U, z along the gaze axis F) and `eyeUVMap` / `eyeUVCenter`
 * (uv = centre + M · xy) to an eye geometry holding one or two eyeballs. Returns false when the
 * geometry doesn't look like eyeballs (the caller keeps a simpler material then).
 */
export function prepareEyeGeometry( geometry ) {

	const pos = geometry.attributes.position, uvs = geometry.attributes.uv;
	if ( ! pos || ! uvs ) return false;
	const n = pos.count;

	// split into eyeballs by the side of the x axis they sit on
	let cx = 0;
	for ( let i = 0; i < n; i ++ ) cx += pos.getX( i ) / n;
	const groups = [ [], [] ];
	for ( let i = 0; i < n; i ++ ) groups[ pos.getX( i ) < cx ? 0 : 1 ].push( i );
	// some exports hold one eyeball per mesh: the two halves then touch at the centre instead of
	// being an eye width apart, and splitting them gives each half its own (wrong) iris
	const span = ( ids ) => ids.reduce( ( [ lo, hi ], i ) => [ Math.min( lo, pos.getX( i ) ), Math.max( hi, pos.getX( i ) ) ], [ Infinity, - Infinity ] );
	const [ , leftMax ] = span( groups[ 0 ] ), [ rightMin, rightMax ] = span( groups[ 1 ] );
	const separate = rightMin - leftMax > 0.25 * ( rightMax - rightMin );
	const eyes = ( separate ? groups : [ groups[ 0 ].concat( groups[ 1 ] ) ] ).filter( ( g ) => g.length > 16 );
	if ( ! eyes.length ) return false;

	const tangent = new Float32Array( n * 4 );
	const coord = new Float32Array( n * 3 );
	const uvMap = new Float32Array( n * 4 );
	const uvCenter = new Float32Array( n * 2 );
	const p = new THREE.Vector3();

	for ( const ids of eyes ) {

		const box = new THREE.Box3();
		for ( const i of ids ) box.expandByPoint( p.fromBufferAttribute( pos, i ) );
		const c = box.getCenter( new THREE.Vector3() );
		let R = 0;
		for ( const i of ids ) R += p.fromBufferAttribute( pos, i ).distanceTo( c ) / ids.length;

		// least-squares fit uv ≈ uv0 + A (p - c) over the front of the eye (the planar-projected part)
		const front = ids.filter( ( i ) => Math.hypot( uvs.getX( i ) - 0.5, uvs.getY( i ) - 0.5 ) < 0.35 );
		const fit = ( channel ) => solveAffine( front.map( ( i ) => [ pos.getX( i ) - c.x, pos.getY( i ) - c.y, pos.getZ( i ) - c.z, channel === 0 ? uvs.getX( i ) : uvs.getY( i ) ] ) );
		const fu = fit( 0 ), fv = fit( 1 );
		if ( ! fu || ! fv ) return false;
		const au = new THREE.Vector3( fu[ 0 ], fu[ 1 ], fu[ 2 ] ), av = new THREE.Vector3( fv[ 0 ], fv[ 1 ], fv[ 2 ] );

		// gaze axis: perpendicular to both uv gradients, pointing at the iris (uv ≈ centre)
		const F = new THREE.Vector3().crossVectors( au, av ).normalize();
		let pole = - 1, best = Infinity;
		for ( const i of ids ) {

			const d = Math.hypot( uvs.getX( i ) - fu[ 3 ], uvs.getY( i ) - fv[ 3 ] );
			if ( d < best ) {

				best = d;
				pole = i;

			}

		}

		if ( p.fromBufferAttribute( pos, pole ).sub( c ).dot( F ) < 0 ) F.negate();
		const U = au.clone().addScaledVector( F, - au.dot( F ) ).normalize();
		const V = new THREE.Vector3().crossVectors( F, U );
		// uv = uv0 + A (p - c), p - c = R (x U + y V + z F)  ->  M (2x2) on (x, y)
		const M = [ R * au.dot( U ), R * au.dot( V ), R * av.dot( U ), R * av.dot( V ) ];

		for ( const i of ids ) {

			p.fromBufferAttribute( pos, i ).sub( c ).divideScalar( R );
			tangent.set( [ U.x, U.y, U.z, 1 ], i * 4 );
			coord.set( [ p.dot( U ), p.dot( V ), p.dot( F ) ], i * 3 );
			uvMap.set( M, i * 4 );
			uvCenter.set( [ fu[ 3 ], fv[ 3 ] ], i * 2 );

		}

	}

	geometry.setAttribute( 'tangent', new THREE.BufferAttribute( tangent, 4 ) );
	// one interleaved vertex buffer for the eye data (WebGPU allows 8 buffers; skinned eyes already use 6)
	const STRIDE = 9;
	const packed = new Float32Array( n * STRIDE );
	for ( let i = 0; i < n; i ++ ) {

		packed.set( coord.subarray( i * 3, i * 3 + 3 ), i * STRIDE );
		packed.set( uvCenter.subarray( i * 2, i * 2 + 2 ), i * STRIDE + 3 );
		packed.set( uvMap.subarray( i * 4, i * 4 + 4 ), i * STRIDE + 5 );

	}

	const ib = new THREE.InterleavedBuffer( packed, STRIDE );
	geometry.setAttribute( 'eyeCoord', new THREE.InterleavedBufferAttribute( ib, 3, 0 ) );
	geometry.setAttribute( 'eyeUVCenter', new THREE.InterleavedBufferAttribute( ib, 2, 3 ) );
	geometry.setAttribute( 'eyeUVMap', new THREE.InterleavedBufferAttribute( ib, 4, 5 ) );
	return true;

}

/** Least squares for v ≈ a·x + b·y + c·z + d; rows are [x, y, z, v]. Returns [a, b, c, d]. */
function solveAffine( rows ) {

	if ( rows.length < 4 ) return null;
	const A = Array.from( { length: 4 }, () => new Array( 5 ).fill( 0 ) );
	for ( const [ x, y, z, v ] of rows ) {

		const r = [ x, y, z, 1 ];
		for ( let i = 0; i < 4; i ++ ) {

			for ( let j = 0; j < 4; j ++ ) A[ i ][ j ] += r[ i ] * r[ j ];
			A[ i ][ 4 ] += r[ i ] * v;

		}

	}

	// Gauss-Jordan with partial pivoting
	for ( let k = 0; k < 4; k ++ ) {

		let piv = k;
		for ( let i = k + 1; i < 4; i ++ ) if ( Math.abs( A[ i ][ k ] ) > Math.abs( A[ piv ][ k ] ) ) piv = i;
		if ( Math.abs( A[ piv ][ k ] ) < 1e-12 ) return null;
		[ A[ k ], A[ piv ] ] = [ A[ piv ], A[ k ] ];
		for ( let i = 0; i < 4; i ++ ) {

			if ( i === k ) continue;
			const f = A[ i ][ k ] / A[ k ][ k ];
			for ( let j = k; j < 5; j ++ ) A[ i ][ j ] -= f * A[ k ][ j ];

		}

	}

	return A.map( ( row, i ) => row[ 4 ] / row[ i ] );

}


// ---- Unreal's eye constants (M_eye_eyeball_unified, MetaHuman preset)
const CORNEA_SIZE = 0.165; // uv radius the baked iris map fills (its edge is the cornea's)
const BAKED_PUPIL = 0.125 * 2 * CORNEA_SIZE; // painted pupil of the baked iris maps, in eye uv
const REFRACTION_IOR = 1.41;
const IRIS_CUP = 0.25; // iris normal = T_Eye_N at strength 1.25 on the cornea: 25 % past flat, so slightly cupped
const SCLERA_SCATTER_TINT = vec3( 1.0, 0.9, 0.88 ); // Sclera Transmission Color, normalised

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

		const P = eyeParams;
		const N = normalView; // smooth cornea / sclera normal map
		const dotNL = N.dot( L ).clamp();

		// wet cornea and sclera: one GGX lobe
		const spec = BRDF_GGX( { lightDirection: L, f0: specularColorBlended, f90: float( 1 ), roughness } );
		reflectedLight.directSpecular.addAssign( dotNL.mul( lightColor ).mul( spec ) );

		// iris (Unreal's EyeBxDF): N·L on the iris normal times the caustic lobe
		const irisNoL = this.irisNormal.dot( L ).clamp();
		const power = mix( float( 12 ), float( 1 ), irisNoL );
		const caustic = this.causticNormal.dot( L ).clamp().pow( power ).mul( power.add( 1 ) ).mul( 0.2 ).add( 0.8 );
		const iris = irisNoL.mul( mix( float( 1 ), caustic, P.caustic ) );

		// sclera: Lambert + the light wrapped past the terminator (energy-normalised), slightly warm
		const w = P.scleraScatter;
		const wrapped = N.dot( L ).add( w ).div( w.add( 1 ) ).clamp().div( w.add( 1 ) );
		const sclera = vec3( dotNL ).add( SCLERA_SCATTER_TINT.mul( wrapped.sub( dotNL ).max( 0 ) ) );

		// light reflected by the cornea doesn't reach the iris / sclera
		const halfDir = L.add( positionViewDirection ).normalize();
		const F = F_Schlick( { f0: specularColorBlended, f90: float( 1 ), dotVH: positionViewDirection.dot( halfDir ).clamp() } );
		const diffuse = mix( sclera, vec3( iris ), this.irisMask );
		reflectedLight.directDiffuse.addAssign( diffuse.mul( lightColor ).mul( BRDF_Lambert( { diffuseColor: diffuseContribution } ) ).mul( F.oneMinus() ) );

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

		// ---- eye frame in view space
		const e = attribute( 'eyeCoord', 'vec3' ).normalize(); // point on the unit eyeball
		const M = attribute( 'eyeUVMap', 'vec4' );
		const uvc = attribute( 'eyeUVCenter', 'vec2' );
		const N0 = normalViewGeometry; // smooth sphere normal
		const U = tangentView.normalize();
		// N0 = x U + y V + z F  ->  rotate W (N0 without its U part) back by the angle atan(y, z)
		const W = N0.sub( U.mul( e.x ) ).normalize();
		const yz = vec2( e.y, e.z );
		const yzLen = yz.length().max( 1e-4 );
		const F = W.mul( e.z.div( yzLen ) ).add( cross( U, W ).mul( e.y.div( yzLen ) ) ).normalize();
		const V = cross( F, U );

		const toUV = ( xy ) => uvc.add( vec2( M.x.mul( xy.x ).add( M.y.mul( xy.y ) ), M.z.mul( xy.x ).add( M.w.mul( xy.y ) ) ) );
		const uvPerEye = M.x.mul( M.w ).sub( M.y.mul( M.z ) ).abs().sqrt(); // uv units per eyeball radius

		// ---- cornea refraction onto the iris plane
		const viewDir = positionViewDirection; // surface -> eye
		const vE = vec3( viewDir.dot( U ), viewDir.dot( V ), viewDir.dot( F ) );
		const r = refract( vE.negate(), e, 1 / REFRACTION_IOR );
		const rhoLimbus = P.irisUVRadius.div( uvPerEye );
		const zLimbus = rhoLimbus.mul( rhoLimbus ).oneMinus().max( 0 ).sqrt();
		const zIris = zLimbus.sub( P.irisDepth );
		const travel = e.z.sub( zIris ).max( 0 ).div( r.z.negate().max( 0.1 ) );
		const hit = e.xy.add( r.xy.mul( travel.mul( P.refraction ) ) ); // on the iris plane, eye frame
		const radial = U.mul( hit.x ).add( V.mul( hit.y ) ); // the same, view space (from the gaze axis)
		const radialDir = radial.div( radial.length().max( 1e-5 ) );

		const uvSurface = uv();
		const uvLength = uvSurface.sub( uvc ).length();
		const rSurface = uvLength.div( P.irisUVRadius );
		// iris vs sclera: glTF texture = a crisp edge at the painted limbus (WGSL smoothstep needs low <
		// high); baked maps = Unreal's masks (iris shading: Cornea Size + Iris Mask Offset, softness
		// 0.0628; colour: the Cornea Mask, Cornea Size with the Corneal Limbus softness 0.055)
		const gltfMask = smoothstep( 0.94, 1.04, rSurface ).oneMinus();
		const irisMask = mix( gltfMask, circularMask( uvLength, CORNEA_SIZE - 0.01, 0.0628 ), baked );
		const corneaMask = mix( gltfMask, circularMask( uvLength, CORNEA_SIZE, 0.055 ), baked );

		// pupil dilation: radial remap [0, p1] -> [0, p0], [p1, 1] -> [p0, 1]
		const d = toUV( hit ).sub( uvc );
		const rr = d.length().div( P.irisUVRadius );
		const p0 = mix( P.pupilUVRadius, float( BAKED_PUPIL ), baked ).div( P.irisUVRadius );
		const p1 = p0.mul( P.pupilScale ).clamp( 0.05, 0.9 );
		const rrRemap = select( rr.lessThan( p1 ), rr.mul( p0.div( p1 ) ), p0.add( rr.sub( p1 ).mul( p0.oneMinus().div( p1.oneMinus() ) ) ) );
		const rrIris = select( rr.lessThan( 1 ), rrRemap, rr );
		const uvIris = uvc.add( d.div( rr.max( 1e-4 ) ).mul( rrIris ) );
		const uvEye = mix( uvSurface, uvIris, corneaMask );
		// the baked iris map holds the iris alone, out to the cornea size
		const irisUV = uvIris.sub( uvc ).div( 2 * CORNEA_SIZE ).add( 0.5 );

		// ---- albedo
		this.irisMapNode = texture( GREY, irisUV );
		this.scleraMapNode = texture( GREY, uvSurface );
		this.irisNormalMapNode = texture( FLAT_NORMAL, irisUV );
		this.scleraNormalMapNode = texture( FLAT_NORMAL, uvSurface );
		const bakedAlbedo = mix( this.scleraMapNode.rgb, this.irisMapNode.rgb, corneaMask );
		let albedo = mix( map ? texture( map, uvEye ).rgb : vec3( 0.8 ), bakedAlbedo, baked );

		// iris colour: keep the painted fibres' brightness pattern, replace their colour
		// hue / saturation from the picked colour, brightness from the painted iris (so a recoloured
		// iris sits in the eye like the original; "Iris bright" still scales it)
		const pickLuma = luminance( P.irisColor ).max( 1e-3 );
		const fibre = luminance( albedo ).div( pickLuma );
		const irisOnly = corneaMask.mul( smoothstep( p1.mul( 0.9 ), p1.mul( 1.25 ), rr ) );
		albedo = mix( albedo, P.irisColor.mul( fibre ), P.irisTint.mul( irisOnly ) );
		// pupil: replaced by the pupil colour inside the (dilated) pupil, seen through the cornea
		const pupilMask = smoothstep( p1.mul( 0.82 ), p1.mul( 1.06 ), rr ).oneMinus().mul( corneaMask );
		albedo = mix( albedo, P.pupilColor, pupilMask );

		// caustics compensation (Unreal): the iris brightens where the cornea is seen edge-on, by a
		// Fresnel term on a cupped normal (T_Eye_N at 0.75 strength) over the iris
		const cupTilt = rr.div( 1.2 ).clamp( 0, 1 ).sqrt().mul( 0.75 );
		const cupNormal = N0.mul( cupTilt.mul( cupTilt ).oneMinus().sqrt() ).sub( radialDir.mul( cupTilt ) );
		const fresnel = cupNormal.dot( viewDir ).max( 0 ).oneMinus().pow( 2.25 ).mul( 0.96 ).add( 0.04 ).clamp();
		albedo = albedo.mul( mix( float( 1 ), P.causticBoost, fresnel.mul( corneaMask ).mul( pupilMask.oneMinus() ) ) );

		const limbalRing = float( 1 ).sub( P.limbus.mul( smoothstep( 0.72, 0.98, rr ).mul( smoothstep( 0.98, 1.12, rSurface ).oneMinus() ) ) );
		this.colorNode = albedo.mul( mix( P.scleraBrightness, P.irisBrightness.mul( limbalRing ), corneaMask ) );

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

		// ---- iris normal (diffuse only): the iris plane, slightly cupped, with the baked iris normal
		// map on top (its +u / +v directions on the iris plane from the eye -> uv map)
		const cupped = F.sub( radial.mul( IRIS_CUP ) ).normalize();
		const det = M.x.mul( M.w ).sub( M.y.mul( M.z ) );
		const Ti = U.mul( M.w ).sub( V.mul( M.z ) ).div( det ).normalize(); // d(xy)/du
		const Bi = V.mul( M.x ).sub( U.mul( M.y ) ).div( det ).normalize(); // d(xy)/dv
		const tni = this.irisNormalMapNode.xyz.mul( 2 ).sub( 1 );
		const irisMapped = Ti.mul( tni.x ).add( Bi.mul( tni.y ) ).add( cupped.mul( tni.z ) ).normalize();
		this.irisNormal = mix( cupped, irisMapped, baked ).normalize();

		// caustic normal (Unreal): from the iris plane towards -N with distance from the pupil
		// ("Iris Concavity" 0.15 / power 0.35)
		const irisDistance = d.length().div( CORNEA_SIZE ).mul( 0.15 ).max( 1e-6 ).pow( 0.35 );
		this.causticNormal = mix( F, N0.negate(), irisMask.mul( irisDistance ) ).normalize();
		this.irisMaskNode = irisMask;

		// ---- specular: one wet lobe, F0 = ((1.4 - 1) / (1.4 + 1))² ≈ 0.028 (Unreal's cornea)
		this.roughnessNode = P.corneaRoughness;
		this.metalness = 0;
		this.ior = 1.4;
		this.specularIntensity = 1;
		this.clearcoat = 0;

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
		model.irisNormal = this.irisNormal;
		model.causticNormal = this.causticNormal;
		model.irisMask = this.irisMaskNode;
		return model;

	}

}
