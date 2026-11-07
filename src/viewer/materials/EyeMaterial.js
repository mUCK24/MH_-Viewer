import * as THREE from 'three/webgpu';
import {
	attribute, uniform, texture, uv, vec2, vec3, float, mix, smoothstep, cross, refract, select, luminance,
	normalViewGeometry, positionView, positionViewDirection, tangentView
} from 'three/tsl';

/**
 * Eye shading in the spirit of Unreal's Eye shading model, for MetaHuman-style eyes: a plain
 * sphere with a planar-projected texture (iris centred in UV space, "IrisUVRadius" ≈ 0.15).
 *
 * - Cornea refraction: the view ray is refracted at the eyeball surface (IOR 1.336, aqueous
 *   humour) and intersected with a recessed iris plane; the iris is sampled where the refracted
 *   ray lands, so it sits *inside* the eye and shifts with parallax instead of looking painted on.
 * - Pupil dilation: radial remap of the iris between pupil and limbus; pupil and iris colour.
 * - Concave iris normal: light entering the cornea from one side lights the opposite side of the
 *   iris (the crescent "caustic" highlight).
 * - Limbal ring darkening, sclera brightness and the sclera normal map.
 * - Wet cornea: a glossy clear coat on the smooth eyeball normal over the whole eye; the iris
 *   itself has no base specular (it sits under the cornea).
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
	irisConcavity: uniform( 0.6 ),
	corneaRoughness: uniform( 0.03 ),
	irisUVRadius: uniform( 0.152 ), // MetaHuman default ~0.15
	pupilUVRadius: uniform( 0.043 ),
	refraction: uniform( 1.0 ), // 0 disables the refraction (debug / comparison)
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
		const r = refract( vE.negate(), e, 1 / 1.336 );
		const rhoLimbus = P.irisUVRadius.div( uvPerEye );
		const zLimbus = rhoLimbus.mul( rhoLimbus ).oneMinus().max( 0 ).sqrt();
		const zIris = zLimbus.sub( P.irisDepth );
		const travel = e.z.sub( zIris ).max( 0 ).div( r.z.negate().max( 0.1 ) );
		const hit = e.xy.add( r.xy.mul( travel.mul( P.refraction ) ) );

		const uvSurface = uv();
		const rSurface = uvSurface.sub( uvc ).length().div( P.irisUVRadius );
		const irisMask = smoothstep( 0.94, 1.04, rSurface ).oneMinus(); // (WGSL smoothstep needs low < high)

		// pupil dilation: radial remap [0, p1] -> [0, p0], [p1, 1] -> [p0, 1]
		const d = toUV( hit ).sub( uvc );
		const rr = d.length().div( P.irisUVRadius );
		const p0 = P.pupilUVRadius.div( P.irisUVRadius );
		const p1 = p0.mul( P.pupilScale ).clamp( 0.05, 0.9 );
		const rrRemap = select( rr.lessThan( p1 ), rr.mul( p0.div( p1 ) ), p0.add( rr.sub( p1 ).mul( p0.oneMinus().div( p1.oneMinus() ) ) ) );
		const rrIris = select( rr.lessThan( 1 ), rrRemap, rr );
		const uvIris = uvc.add( d.div( rr.max( 1e-4 ) ).mul( rrIris ) );
		const uvEye = mix( uvSurface, uvIris, irisMask );

		// ---- albedo
		let albedo = texture( map, uvEye ).rgb;
		// iris colour: keep the painted fibres' brightness pattern, replace their colour
		// hue / saturation from the picked colour, brightness from the painted iris (so a recoloured
		// iris sits in the eye like the original; "Iris bright" still scales it)
		const pickLuma = luminance( P.irisColor ).max( 1e-3 );
		const fibre = luminance( albedo ).div( pickLuma );
		const irisOnly = irisMask.mul( smoothstep( p1.mul( 0.9 ), p1.mul( 1.25 ), rr ) );
		albedo = mix( albedo, P.irisColor.mul( fibre ), P.irisTint.mul( irisOnly ) );
		const limbalRing = float( 1 ).sub( P.limbus.mul( smoothstep( 0.72, 0.98, rr ).mul( smoothstep( 0.98, 1.12, rSurface ).oneMinus() ) ) );
		// pupil: replaced by the pupil colour inside the (dilated) pupil, seen through the cornea
		const pupilMask = smoothstep( p1.mul( 0.82 ), p1.mul( 1.06 ), rr ).oneMinus().mul( irisMask );
		const eyeAlbedo = mix( albedo, P.pupilColor, pupilMask );
		this.colorNode = eyeAlbedo.mul( mix( P.scleraBrightness, P.irisBrightness.mul( limbalRing ), irisMask ) );

		// ---- normals: sclera normal map (derivative frame on the smooth normal), concave iris
		let scleraN = N0;
		if ( nmap ) {

			const q0 = positionView.dFdx(), q1 = positionView.dFdy();
			const st0 = uvSurface.dFdx(), st1 = uvSurface.dFdy();
			const q1perp = q1.cross( N0 ), q0perp = N0.cross( q0 );
			const T = q1perp.mul( st0.x ).add( q0perp.mul( st1.x ) );
			const B = q1perp.mul( st0.y ).add( q0perp.mul( st1.y ) );
			const s = T.dot( T ).max( B.dot( B ) ).max( 1e-20 ).inverseSqrt();
			const tn = texture( nmap, uvSurface ).xyz.mul( 2 ).sub( 1 ).mul( vec3( nscale.x, nscale.y, 1 ) );
			scleraN = T.mul( s ).mul( tn.x ).add( B.mul( s ).mul( tn.y ) ).add( N0.mul( tn.z ) ).normalize();

		}

		const irisN = F.sub( U.mul( hit.x ).add( V.mul( hit.y ) ).mul( P.irisConcavity.mul( 3 ) ) ).normalize();
		this.normalNode = mix( scleraN, irisN, irisMask ).normalize();

		// ---- specular: wet cornea coat everywhere, no base specular on the iris
		this.clearcoat = 1;
		this.clearcoatNode = float( 1 );
		this.clearcoatRoughnessNode = P.corneaRoughness;
		this.clearcoatNormalNode = N0;
		this.roughnessNode = mix( float( 0.3 ), float( 0.8 ), irisMask );
		this.specularIntensityNode = mix( float( 0.5 ), float( 0 ), irisMask );
		this.metalness = 0;
		this.ior = 1.376;

	}

}
