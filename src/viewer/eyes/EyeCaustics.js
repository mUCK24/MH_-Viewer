import * as THREE from 'three/webgpu';

/**
 * Light on the iris, focused by the cornea: a table of the irradiance a directional light of strength 1
 * gives every point of the iris, traced through the measured human cornea (Chiang & Burley 2018: an
 * ellipsoid that ends in a 38° cone) in eye space (EyeGeometry.js: mm, apex at the origin, gaze = +z).
 *
 *   x: across the iris towards the light, −1 … 1 (iris radii)
 *   y: across the iris at right angles, 0 … 1 (mirror-symmetric)
 *   z: angle between the gaze and the light, 0 … MAX_ANGLE
 *
 * A plain Lambert iris would hold max( 0, cos angle ) everywhere. The table has what makes an eye look
 * deep: the bright crescent on the side away from the light, light still arriving when it shines from the
 * side (the cornea sticks out and bends it in), and the dark near side then.
 */

export const IRIS_DEPTH = 3.735; // iris root below the corneal apex, mm
export const IRIS_DOME = 0.45; // the pupil's edge sits this much further forward than the root, mm
export const IOR = 1.336; // the aqueous: the cornea's two surfaces nearly cancel otherwise
export const CORNEA_EDGE = 6.1; // radius of the limbus, mm
export const MAX_ANGLE = 110 * Math.PI / 180;

const W = 48, H = 24, D = 24;
const RAYS = 160;

/** z of the cornea at distance r from the axis (≤ 0), and its slope dz/dr. */
export function corneaHeight( r ) {

	if ( r < 5.01 ) {

		const root = Math.sqrt( 15.6 * 15.6 - 3 * r * r );
		return { z: ( - 15.6 + root ) / 1.5, dz: - 2 * r / root };

	}

	const tan = Math.tan( 38 * Math.PI / 180 );
	return { z: corneaHeight( 5.009 ).z - ( r - 5.009 ) * tan, dz: - tan };

}

/**
 * Where a ray along the gaze through the edge of the cornea lands, over where it entered: the iris map is
 * scaled by it, so an eye seen from the front shows the whole map up to the limbus.
 */
export const IRIS_FIT = ( () => {

	const hit = trace( CORNEA_EDGE * 0.97, 0, [ 0, 0, 1 ] );
	return hit.x / ( CORNEA_EDGE * 0.97 );

} )();

export const IRIS_RADIUS = CORNEA_EDGE * IRIS_FIT;

/** The ray from direction L (towards the light) entering at (x, y): where it meets the iris. */
function trace( x, y, L ) {

	const r = Math.hypot( x, y );
	const { z, dz } = corneaHeight( r );
	const k = 1 / Math.sqrt( 1 + dz * dz );
	const nx = r > 1e-9 ? - dz * x / r * k : 0, ny = r > 1e-9 ? - dz * y / r * k : 0, nz = k;
	const cos = nx * L[ 0 ] + ny * L[ 1 ] + nz * L[ 2 ];
	if ( cos <= 0 ) return null;

	const eta = 1 / IOR, kk = 1 - eta * eta * ( 1 - cos * cos ), ct = Math.sqrt( kk );
	const f = eta * cos - ct;
	const dx = - eta * L[ 0 ] + f * nx, dy = - eta * L[ 1 ] + f * ny, ddz = - eta * L[ 2 ] + f * nz;
	if ( ddz > - 0.02 ) return null;

	// iris: a shallow cone, its pupil edge further forward
	let t = 0, hx = x, hy = y;
	for ( let i = 0; i < 4; i ++ ) {

		const zi = - IRIS_DEPTH + IRIS_DOME * Math.max( 0, 1 - Math.hypot( hx, hy ) / CORNEA_EDGE );
		t = ( zi - z ) / ddz;
		hx = x + dx * t;
		hy = y + dy * t;

	}

	if ( t < 0 ) return null;
	const rs = ( cos - IOR * ct ) / ( cos + IOR * ct ), rp = ( ct - IOR * cos ) / ( ct + IOR * cos );
	return { x: hx, y: hy, flux: cos / nz * ( 1 - 0.5 * ( rs * rs + rp * rp ) ) }; // per unit of the (x, y) area it enters by

}

/** The table itself: Float32Array, W × H × D (see above). */
export function traceIrisLight() {

	const table = new Float32Array( W * H * D );
	const cell = ( 2 * IRIS_RADIUS / W ) * ( IRIS_RADIUS / H ); // mm² of one texel
	const step = 2 * CORNEA_EDGE / RAYS;

	for ( let k = 0; k < D; k ++ ) {

		const angle = k / ( D - 1 ) * MAX_ANGLE;
		const L = [ Math.sin( angle ), 0, Math.cos( angle ) ];
		const slice = new Float32Array( W * H );
		const add = ( i, j, v ) => {

			if ( i < 0 || i >= W || j >= H ) return;
			slice[ ( j < 0 ? - 1 - j : j ) * W + i ] += v; // mirrored below the axis

		};

		for ( let a = 0; a < RAYS; a ++ ) for ( let b = 0; b < RAYS / 2; b ++ ) {

			const x = ( a + 0.5 ) * step - CORNEA_EDGE, y = ( b + 0.5 ) * step;
			if ( x * x + y * y > CORNEA_EDGE * CORNEA_EDGE ) continue;
			const hit = trace( x, y, L );
			if ( ! hit ) continue;
			const u = ( hit.x / IRIS_RADIUS * 0.5 + 0.5 ) * W - 0.5, v = Math.abs( hit.y ) / IRIS_RADIUS * H - 0.5;
			const i = Math.floor( u ), j = Math.floor( v ), fu = u - i, fv = v - j;
			const e = hit.flux * step * step / cell;
			add( i, j, e * ( 1 - fu ) * ( 1 - fv ) );
			add( i + 1, j, e * fu * ( 1 - fv ) );
			add( i, j + 1, e * ( 1 - fu ) * fv );
			add( i + 1, j + 1, e * fu * fv );

		}

		// the iris scatters a little light below its surface, and the sun is no point: a small blur
		blur( slice );
		table.set( slice, k * W * H );

	}

	return { data: table, width: W, height: H, depth: D };

}

function blur( s ) {

	const c = new Float32Array( s.length );
	for ( let pass = 0; pass < 2; pass ++ ) {

		for ( let j = 0; j < H; j ++ ) for ( let i = 0; i < W; i ++ ) c[ j * W + i ] = ( s[ j * W + Math.max( i - 1, 0 ) ] + 2 * s[ j * W + i ] + s[ j * W + Math.min( i + 1, W - 1 ) ] ) / 4;
		for ( let j = 0; j < H; j ++ ) for ( let i = 0; i < W; i ++ ) s[ j * W + i ] = ( c[ Math.max( j - 1, 0 ) * W + i ] + 2 * c[ j * W + i ] + c[ Math.min( j + 1, H - 1 ) * W + i ] ) / 4;

	}

}

let _texture = null;

/** The table as a filtered 3D texture (one for every eye; traced on first use, ~30 ms). */
export function irisLightTexture() {

	if ( _texture ) return _texture;
	const { data, width, height, depth } = traceIrisLight();
	const half = new Uint16Array( data.length );
	for ( let i = 0; i < data.length; i ++ ) half[ i ] = THREE.DataUtils.toHalfFloat( data[ i ] );
	const t = new THREE.Data3DTexture( half, width, height, depth );
	t.format = THREE.RedFormat;
	t.type = THREE.HalfFloatType;
	t.minFilter = t.magFilter = THREE.LinearFilter;
	t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
	t.needsUpdate = true;
	t.userData.shared = true;
	_texture = t;
	return t;

}
