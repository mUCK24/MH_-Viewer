import * as THREE from 'three/webgpu';

/**
 * The generated eyeball that replaces a MetaHuman eye mesh.
 *
 * The exports hold 386 vertices an eye, whose normals never turn (the gaze is a set of linear morph
 * targets with positions only). analyseEyes() measures each eyeball of that mesh — its frame, shape,
 * texture mapping and what every morph does to it — and buildEyeGeometry() makes a smooth one with the
 * same silhouette, so the lids still fit:
 *
 * - sclera: a smooth surface fitted to the original vertices (cubic B-splines along the polar angle ×
 *   low harmonics around the gaze axis);
 * - cornea: a conic fitted to the original's, which agrees with the measured human cornea
 *   (Chiang & Burley, "Plausible Iris Caustics and Limbal Arc Rendering", SIGGRAPH 2018) to ~0.1 mm.
 *
 * Eye space (what the shader works in): the axes are U (+u of the texture), V = F × U and the gaze F;
 * the origin is the corneal apex, so z is 0 there and negative inside the eye; units are millimetres of
 * a reference eye (every eyeball is scaled to EYE_RADIUS, MetaHuman eyes are uniform scales of one shape).
 */

export const EYE_RADIUS = 13.2;

/** uv radius of the cornea's edge: the baked iris map fills it (Unreal's Cornea Size). */
export const CORNEA_UV = 0.165;

// vertex layout of the interleaved eye data: eyeCoord (3), eyeNormal (3), eyeUVCenter (2), eyeUVMap (4),
// eyeIndex (1). One vertex buffer: WebGPU allows 8 and a skinned mesh already uses 6
const STRIDE = 13;

const SEGMENTS = 96;
const RINGS = ( () => {

	const deg = [];
	for ( let t = 0; t < 34; t += 1.25 ) deg.push( t ); // cornea and limbus
	for ( let t = 34; t < 100; t += 2.75 ) deg.push( t );
	for ( let t = 100; t <= 180; t += 10 ) deg.push( t ); // behind the lids
	return deg.map( ( t ) => t * Math.PI / 180 );

} )();

/**
 * Measures the one or two eyeballs of a MetaHuman eye geometry. Returns [ { ids, centre, U, V, F, scale,
 * uvCenter, M, surface, uvRadius } ] or null when it doesn't look like eyeballs.
 */
export function analyseEyes( geometry ) {

	const pos = geometry.attributes.position, uvs = geometry.attributes.uv;
	if ( ! pos || ! uvs ) return null;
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
	const sets = ( separate ? groups : [ groups[ 0 ].concat( groups[ 1 ] ) ] ).filter( ( g ) => g.length > 16 );
	if ( ! sets.length ) return null;

	const eyes = [];
	for ( const ids of sets ) {

		const eye = analyseEye( pos, uvs, ids );
		if ( ! eye ) return null;
		eyes.push( eye );

	}

	return eyes;

}

function analyseEye( pos, uvs, ids ) {

	const at = ( i ) => new THREE.Vector3().fromBufferAttribute( pos, i );
	const uvDist = ( i ) => Math.hypot( uvs.getX( i ) - 0.5, uvs.getY( i ) - 0.5 );

	// a sphere through the sclera: |p|² = 2 c · p + d
	const sclera = ids.filter( ( i ) => uvDist( i ) > 0.2 );
	const origin = at( ids[ 0 ] );
	const sphere = leastSquares( sclera.map( ( i ) => {

		const p = at( i ).sub( origin );
		return [ p.x, p.y, p.z, 1, p.lengthSq() ];

	} ) );
	if ( ! sphere ) return null;
	const centre = new THREE.Vector3( sphere[ 0 ], sphere[ 1 ], sphere[ 2 ] ).multiplyScalar( 0.5 );
	const R = Math.sqrt( sphere[ 3 ] + centre.lengthSq() );
	centre.add( origin );
	if ( ! ( R > 0 ) ) return null;

	// uv ≈ uv0 + A (p - c) over the front of the eye (the planar-projected part)
	const front = ids.filter( ( i ) => uvDist( i ) < 0.3 );
	const fit = ( get ) => leastSquares( front.map( ( i ) => {

		const p = at( i ).sub( centre ).divideScalar( R );
		return [ p.x, p.y, p.z, 1, get( i ) ];

	} ) );
	const fu = fit( ( i ) => uvs.getX( i ) ), fv = fit( ( i ) => uvs.getY( i ) );
	if ( ! fu || ! fv ) return null;
	const au = new THREE.Vector3( fu[ 0 ], fu[ 1 ], fu[ 2 ] ), av = new THREE.Vector3( fv[ 0 ], fv[ 1 ], fv[ 2 ] );

	// gaze axis: perpendicular to both uv gradients, pointing at the iris (uv ≈ centre)
	const F = new THREE.Vector3().crossVectors( au, av ).normalize();
	const pole = ids.reduce( ( a, i ) => uvDist( i ) < uvDist( a ) ? i : a, ids[ 0 ] );
	if ( at( pole ).sub( centre ).dot( F ) < 0 ) F.negate();
	const U = au.clone().addScaledVector( F, - au.dot( F ) ).normalize();
	const V = new THREE.Vector3().crossVectors( F, U );

	// the original vertices in the reference eye: polar angle from the gaze, angle around it, radius
	const scale = EYE_RADIUS / R;
	const verts = ids.map( ( i ) => {

		const p = at( i ).sub( centre ).multiplyScalar( scale );
		const x = p.dot( U ), y = p.dot( V ), z = p.dot( F ), r = p.length();
		return { theta: Math.acos( THREE.MathUtils.clamp( z / r, - 1, 1 ) ), phi: Math.atan2( y, x ), r, x, y, z, d: uvDist( i ) };

	} );

	const surface = fitSurface( verts );
	if ( ! surface ) return null;

	// uv radius along the polar angle (planar in front; behind the lids any monotonous curve does)
	const M = [ au.dot( U ), au.dot( V ), av.dot( U ), av.dot( V ) ].map( ( m ) => m / EYE_RADIUS ); // uv per mm
	return { ids, centre, R, scale, U, V, F, uvCenter: [ fu[ 3 ], fv[ 3 ] ], M, surface };

}

/**
 * The eyeball's surface as radius( theta, phi ) around the sclera's centre, plus `apex` (the radius on
 * the axis): the fitted sclera, going over to the corneal conic inside the limbus.
 */
function fitSurface( verts ) {

	// ---- cornea: a z² + b z + r² = 0 from the apex (z ≤ 0 inside)
	const apex = verts.reduce( ( a, v ) => v.d < a.d ? v : a ).r;
	const cornea = verts.filter( ( v ) => v.d > 0.02 && v.d < 0.135 );
	const conic = leastSquares( cornea.map( ( v ) => {

		const z = v.z - apex;
		return [ z * z, z, - ( v.x * v.x + v.y * v.y ) ];

	} ) );
	if ( ! conic ) return null;
	const [ a, b ] = conic;

	// where a ray from the centre at polar angle theta meets the conic
	const corneaRadius = ( theta ) => {

		const s = Math.sin( theta ), c = Math.cos( theta );
		// a (ρc − A)² + b (ρc − A) + ρ²s² = 0
		const qa = a * c * c + s * s, qb = b * c - 2 * a * apex * c, qc = a * apex * apex - b * apex;
		const disc = Math.max( 0, qb * qb - 4 * qa * qc );
		return Math.abs( qa ) < 1e-9 ? - qc / qb : ( - qb + Math.sqrt( disc ) ) / ( 2 * qa );

	};

	// ---- sclera: B-splines in theta × ( 1, cos φ, sin φ, cos 2φ, sin 2φ )
	const knots = [ 0, 8, 15, 22, 29, 36, 46, 60, 80, 105, 140, 180 ].map( ( t ) => t * Math.PI / 180 );
	const K = knots.length;
	const basis = ( theta ) => naturalSplineWeights( knots, theta );
	const features = ( theta, phi ) => {

		const w = basis( theta );
		const s = Math.sin( theta ) ** 2;
		const h = [ 1, s * Math.cos( phi ), s * Math.sin( phi ), s * Math.cos( 2 * phi ), s * Math.sin( 2 * phi ) ];
		const row = [];
		for ( const k of h ) for ( let i = 0; i < K; i ++ ) row.push( k * w[ i ] );
		return row;

	};

	const rows = verts.map( ( v ) => [ ...features( v.theta, v.phi ), v.r - EYE_RADIUS ] );
	const coef = leastSquares( rows, 0.02 ); // a little damping: not every knot is well covered
	if ( ! coef ) return null;

	const scleraRadius = ( theta, phi ) => features( theta, phi ).reduce( ( s, f, i ) => s + f * coef[ i ], EYE_RADIUS );

	const t0 = 17 * Math.PI / 180, t1 = 29 * Math.PI / 180; // inside the limbus (~27°)
	const radius = ( theta, phi ) => {

		const k = THREE.MathUtils.smootherstep( theta, t0, t1 );
		return k <= 0 ? corneaRadius( theta ) : k >= 1 ? scleraRadius( theta, phi ) : corneaRadius( theta ) * ( 1 - k ) + scleraRadius( theta, phi ) * k;

	};

	const error = Math.max( ...verts.filter( ( v ) => v.theta < 1.2 ).map( ( v ) => Math.abs( radius( v.theta, v.phi ) - v.r ) ) );
	return { radius, apex, conic: [ a, b ], error };

}

/**
 * One smooth mesh for the analysed eyeballs: position, normal, uv, tangent (the eye's U axis) and the
 * eye data the shader reads, in the original geometry's space.
 */
export function buildEyeGeometry( eyes ) {

	const perEye = ( RINGS.length - 1 ) * ( SEGMENTS + 1 ) + 1;
	const n = perEye * eyes.length;
	const position = new Float32Array( n * 3 ), normal = new Float32Array( n * 3 ), tangent = new Float32Array( n * 4 );
	const uv = new Float32Array( n * 2 ), data = new Float32Array( n * STRIDE );
	const index = [];
	const p = new THREE.Vector3(), q = new THREE.Vector3(), pt = new THREE.Vector3(), pp = new THREE.Vector3(), nn = new THREE.Vector3();
	const EPS = 1e-3;

	eyes.forEach( ( eye, e ) => {

		const { radius, apex } = eye.surface;
		const point = ( theta, phi, out ) => {

			const r = radius( theta, phi ), s = Math.sin( theta );
			return out.set( r * s * Math.cos( phi ), r * s * Math.sin( phi ), r * Math.cos( theta ) );

		};

		const toWorld = ( v, out ) => out.set( 0, 0, 0 ).addScaledVector( eye.U, v.x ).addScaledVector( eye.V, v.y ).addScaledVector( eye.F, v.z );

		const base = e * perEye;
		const put = ( i, theta, phi ) => {

			point( theta, phi, p );
			// normal from the surface's own slopes (the faces' would follow the tessellation)
			if ( theta < 1e-6 ) nn.set( 0, 0, 1 );
			else if ( theta > Math.PI - 1e-6 ) nn.set( 0, 0, - 1 );
			else {

				point( theta + EPS, phi, pt ).sub( point( theta - EPS, phi, q ) );
				point( theta, phi + EPS, pp ).sub( point( theta, phi - EPS, q ) );
				nn.crossVectors( pt, pp ).normalize();

			}

			toWorld( p, q ).divideScalar( eye.scale ).add( eye.centre ).toArray( position, i * 3 );
			toWorld( nn, q ).toArray( normal, i * 3 );
			tangent.set( [ eye.U.x, eye.U.y, eye.U.z, 1 ], i * 4 );

			// the texture is projected along the gaze; past ~60° (hidden by the lids) its radius keeps
			// growing with the angle instead of turning back
			const flat = Math.hypot( p.x, p.y ), edge = Math.PI / 3;
			const grow = theta > edge && flat > 1e-6 ? ( radius( edge, phi ) * Math.sin( edge ) * theta / edge ) / flat : 1;
			const x = p.x * grow, y = p.y * grow;
			uv[ i * 2 ] = eye.uvCenter[ 0 ] + eye.M[ 0 ] * x + eye.M[ 1 ] * y;
			uv[ i * 2 + 1 ] = eye.uvCenter[ 1 ] + eye.M[ 2 ] * x + eye.M[ 3 ] * y;

			data.set( [ p.x, p.y, p.z - apex, nn.x, nn.y, nn.z, ...eye.uvCenter, ...eye.M, e ], i * STRIDE );

		};

		put( base, 0, 0 );
		for ( let r = 1; r < RINGS.length; r ++ ) {

			const row = base + 1 + ( r - 1 ) * ( SEGMENTS + 1 );
			for ( let s = 0; s <= SEGMENTS; s ++ ) put( row + s, RINGS[ r ], s / SEGMENTS * Math.PI * 2 );
			for ( let s = 0; s < SEGMENTS; s ++ ) {

				if ( r === 1 ) index.push( base, row + s, row + s + 1 );
				else {

					const up = row - ( SEGMENTS + 1 );
					index.push( up + s, row + s, row + s + 1, up + s, row + s + 1, up + s + 1 );

				}

			}

		}

	} );

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.BufferAttribute( position, 3 ) );
	g.setAttribute( 'normal', new THREE.BufferAttribute( normal, 3 ) );
	g.setAttribute( 'uv', new THREE.BufferAttribute( uv, 2 ) );
	g.setAttribute( 'tangent', new THREE.BufferAttribute( tangent, 4 ) );
	g.setIndex( new THREE.BufferAttribute( n > 65535 ? new Uint32Array( index ) : new Uint16Array( index ), 1 ) );
	setEyeData( g, data );
	return g;

}

/**
 * The same attributes on the file's own eye mesh: for eyeballs that can't be replaced (no skin).
 * Returns false when the geometry doesn't look like eyeballs (the caller keeps a simpler material then).
 */
export function prepareEyeGeometry( geometry, eyes = analyseEyes( geometry ) ) {

	if ( ! eyes ) return false;
	const pos = geometry.attributes.position, nor = geometry.attributes.normal, n = pos.count;
	const tangent = new Float32Array( n * 4 ), data = new Float32Array( n * STRIDE );
	const p = new THREE.Vector3(), m = new THREE.Vector3();
	eyes.forEach( ( eye, e ) => {

		for ( const i of eye.ids ) {

			p.fromBufferAttribute( pos, i ).sub( eye.centre ).multiplyScalar( eye.scale );
			m.fromBufferAttribute( nor, i ).normalize();
			tangent.set( [ eye.U.x, eye.U.y, eye.U.z, 1 ], i * 4 );
			data.set( [
				p.dot( eye.U ), p.dot( eye.V ), p.dot( eye.F ) - eye.surface.apex,
				m.dot( eye.U ), m.dot( eye.V ), m.dot( eye.F ), ...eye.uvCenter, ...eye.M, e
			], i * STRIDE );

		}

	} );
	geometry.setAttribute( 'tangent', new THREE.BufferAttribute( tangent, 4 ) );
	setEyeData( geometry, data );
	return true;

}

function setEyeData( geometry, data ) {

	const ib = new THREE.InterleavedBuffer( data, STRIDE );
	geometry.setAttribute( 'eyeCoord', new THREE.InterleavedBufferAttribute( ib, 3, 0 ) );
	geometry.setAttribute( 'eyeNormal', new THREE.InterleavedBufferAttribute( ib, 3, 3 ) );
	geometry.setAttribute( 'eyeUVCenter', new THREE.InterleavedBufferAttribute( ib, 2, 6 ) );
	geometry.setAttribute( 'eyeUVMap', new THREE.InterleavedBufferAttribute( ib, 4, 8 ) );
	geometry.setAttribute( 'eyeIndex', new THREE.InterleavedBufferAttribute( ib, 1, 12 ) );

}

/**
 * What every morph target does to each eyeball: [ { index, name, turns: [ per eye: { rotation (vector:
 * axis × angle), shift } ], pupil: [ per eye: factor ] } ] and the `pivots` the eyes turn around.
 *
 * At full weight the gaze targets are exact rotations of the eyeball, exported as straight vertex paths:
 * half way, the linear eye is ~1 mm too small. Turned by weight × angle instead, it stays an eyeball
 * (what Unreal's eye joints do).
 */
export function analyseMorphs( mesh, eyes ) {

	const g = mesh.geometry, targets = g.morphAttributes.position ?? [];
	const names = Object.entries( mesh.morphTargetDictionary ?? {} );
	const pos = g.attributes.position;
	const moves = [];

	for ( const [ name, index ] of names ) {

		const target = targets[ index ];
		if ( ! target ) continue;
		const pupil = /pupil(wide|narrow)/i.test( name );
		const fits = eyes.map( ( eye ) => {

			// sampled: 386 vertices an eye are far more than a rigid fit needs
			const ids = pupil ? eye.ids : eye.ids.filter( ( _, k ) => k % 5 === 0 );
			const from = ids.map( ( i ) => new THREE.Vector3().fromBufferAttribute( pos, i ) );
			const to = ids.map( ( i, k ) => {

				const d = new THREE.Vector3().fromBufferAttribute( target, i );
				return g.morphTargetsRelative ? d.add( from[ k ] ) : d;

			} );
			const moved = to.reduce( ( m, p, k ) => Math.max( m, p.distanceTo( from[ k ] ) ), 0 ) * eye.scale;
			if ( moved < 0.05 ) return null; // < 0.05 mm
			if ( ! pupil ) return { rigid: rigidFit( from, to ) };

			// pupil targets slide the vertices outwards: how much wider the ring around the pupil gets
			let r0 = 0, r1 = 0;
			ids.forEach( ( i, k ) => {

				const r = ( p ) => {

					const q = p.clone().sub( eye.centre );
					return q.addScaledVector( eye.F, - q.dot( eye.F ) ).length() * eye.scale;

				};

				const a = r( from[ k ] );
				if ( a < 0.5 || a > 2.4 || from[ k ].clone().sub( eye.centre ).dot( eye.F ) < 0 ) return;
				r0 += a;
				r1 += r( to[ k ] );

			} );
			return r0 > 0 ? { pupil: r1 / r0 } : null;

		} );
		if ( fits.some( Boolean ) ) moves.push( { name, index, fits } );

	}

	// the point each eye turns around: ( R − I ) c = − t, over every target that turns it
	const pivots = eyes.map( ( eye, e ) => {

		const rows = [];
		for ( const { fits } of moves ) {

			const f = fits[ e ]?.rigid;
			if ( ! f || f.angle < 0.15 ) continue;
			const m = new THREE.Matrix4().makeRotationFromQuaternion( f.q ).elements;
			// relative to the centre: where the turn takes it, solved for the offset that stays put
			const tc = eye.centre.clone().applyQuaternion( f.q ).add( f.t ).sub( eye.centre );
			for ( let r = 0; r < 3; r ++ ) rows.push( [ 0, 1, 2 ].map( ( c ) => m[ c * 4 + r ] - ( c === r ? 1 : 0 ) ).concat( - tc.getComponent( r ) ) );

		}

		const s = rows.length >= 6 ? leastSquares( rows ) : null;
		const offset = s ? new THREE.Vector3( ...s ) : new THREE.Vector3();
		return offset.length() < eye.R * 0.4 ? offset.add( eye.centre ) : eye.centre.clone();

	} );

	return {
		pivots,
		moves: moves.map( ( { name, index, fits } ) => ( {
			name, index,
			turns: fits.map( ( f, e ) => f?.rigid ? {
				rotation: f.rigid.rotation,
				shift: pivots[ e ].clone().applyQuaternion( f.rigid.q ).add( f.rigid.t ).sub( pivots[ e ] )
			} : null ),
			pupil: fits.map( ( f ) => f?.pupil ?? 1 )
		} ) )
	};

}

/** Least-squares rotation + translation of one point set onto another (Horn's quaternion method). */
function rigidFit( from, to ) {

	const ca = new THREE.Vector3(), cb = new THREE.Vector3();
	from.forEach( ( p, i ) => {

		ca.addScaledVector( p, 1 / from.length );
		cb.addScaledVector( to[ i ], 1 / from.length );

	} );
	const S = Array.from( { length: 3 }, () => [ 0, 0, 0 ] );
	from.forEach( ( p, i ) => {

		const a = p.clone().sub( ca ).toArray(), b = to[ i ].clone().sub( cb ).toArray();
		for ( let r = 0; r < 3; r ++ ) for ( let c = 0; c < 3; c ++ ) S[ r ][ c ] += a[ r ] * b[ c ];

	} );
	const [ [ xx, xy, xz ], [ yx, yy, yz ], [ zx, zy, zz ] ] = S;
	const N = [
		[ xx + yy + zz, yz - zy, zx - xz, xy - yx ],
		[ yz - zy, xx - yy - zz, xy + yx, zx + xz ],
		[ zx - xz, xy + yx, yy - xx - zz, yz + zy ],
		[ xy - yx, zx + xz, yz + zy, zz - xx - yy ]
	];
	// largest eigenvector: squaring the (shifted) matrix converges in a few steps, whatever the gap
	const shift = N.flat().reduce( ( m, v ) => Math.max( m, Math.abs( v ) ), 1e-12 ) * 4;
	let P = N.map( ( row, i ) => row.map( ( v, j ) => ( v + ( i === j ? shift : 0 ) ) / shift ) );
	for ( let k = 0; k < 24; k ++ ) {

		const Q = P.map( ( row ) => row.map( ( _, j ) => row.reduce( ( s, v, m ) => s + v * P[ m ][ j ], 0 ) ) );
		const top = Math.max( ...Q.flat().map( Math.abs ) );
		P = Q.map( ( row ) => row.map( ( v ) => v / top ) );

	}

	const col = [ 0, 1, 2, 3 ].reduce( ( a, j ) => Math.abs( P[ j ][ j ] ) > Math.abs( P[ a ][ a ] ) ? j : a, 0 );
	const q = new THREE.Quaternion( P[ 1 ][ col ], P[ 2 ][ col ], P[ 3 ][ col ], P[ 0 ][ col ] ).normalize();
	if ( q.w < 0 ) q.set( - q.x, - q.y, - q.z, - q.w );

	const axis = new THREE.Vector3( q.x, q.y, q.z ), sin = axis.length();
	const angle = 2 * Math.atan2( sin, q.w );
	const rotation = sin > 1e-9 ? axis.multiplyScalar( angle / sin ) : new THREE.Vector3();
	return { q, t: cb.sub( ca.applyQuaternion( q ) ), angle, rotation };

}

/** Weights of the knots' values in the natural cubic spline through them, at x. */
function naturalSplineWeights( knots, x ) {

	const n = knots.length;
	let table = splineCache.get( knots );
	if ( ! table ) {

		// second derivatives as a linear map of the values: solve the tridiagonal system per unit vector
		table = Array.from( { length: n }, ( _, k ) => {

			const y = knots.map( ( _, i ) => i === k ? 1 : 0 );
			const m = new Array( n ).fill( 0 ), u = new Array( n ).fill( 0 );
			for ( let i = 1; i < n - 1; i ++ ) {

				const h0 = knots[ i ] - knots[ i - 1 ], h1 = knots[ i + 1 ] - knots[ i ];
				const sig = h0 / ( h0 + h1 ), p = sig * m[ i - 1 ] + 2;
				m[ i ] = ( sig - 1 ) / p;
				u[ i ] = ( 6 * ( ( y[ i + 1 ] - y[ i ] ) / h1 - ( y[ i ] - y[ i - 1 ] ) / h0 ) / ( h0 + h1 ) - sig * u[ i - 1 ] ) / p;

			}

			m[ n - 1 ] = 0;
			for ( let i = n - 2; i >= 0; i -- ) m[ i ] = i === 0 ? 0 : m[ i ] * m[ i + 1 ] + u[ i ];
			return m;

		} );
		splineCache.set( knots, table );

	}

	let i = 0;
	while ( i < n - 2 && x > knots[ i + 1 ] ) i ++;
	const h = knots[ i + 1 ] - knots[ i ], a = ( knots[ i + 1 ] - x ) / h, b = 1 - a;
	const ca = ( a * a * a - a ) * h * h / 6, cb = ( b * b * b - b ) * h * h / 6;
	return table.map( ( m, k ) => ( k === i ? a : 0 ) + ( k === i + 1 ? b : 0 ) + ca * m[ i ] + cb * m[ i + 1 ] );

}

const splineCache = new WeakMap();

/** Least squares over rows [ ...features, value ], optionally damped towards 0. Null when singular. */
function leastSquares( rows, damping = 0 ) {

	const n = rows[ 0 ]?.length - 1;
	if ( ! ( rows.length >= n ) ) return null;
	const A = Array.from( { length: n }, () => new Float64Array( n + 1 ) );
	for ( const r of rows ) for ( let i = 0; i < n; i ++ ) if ( r[ i ] !== 0 ) for ( let j = 0; j <= n; j ++ ) A[ i ][ j ] += r[ i ] * r[ j ];
	for ( let i = 0; i < n; i ++ ) A[ i ][ i ] += damping;

	for ( let k = 0; k < n; k ++ ) {

		let piv = k;
		for ( let i = k + 1; i < n; i ++ ) if ( Math.abs( A[ i ][ k ] ) > Math.abs( A[ piv ][ k ] ) ) piv = i;
		if ( Math.abs( A[ piv ][ k ] ) < 1e-14 ) return null;
		[ A[ k ], A[ piv ] ] = [ A[ piv ], A[ k ] ];
		for ( let i = 0; i < n; i ++ ) {

			if ( i === k ) continue;
			const f = A[ i ][ k ] / A[ k ][ k ];
			if ( f !== 0 ) for ( let j = k; j <= n; j ++ ) A[ i ][ j ] -= f * A[ k ][ j ];

		}

	}

	return A.map( ( row, i ) => row[ n ] / row[ i ] );

}
