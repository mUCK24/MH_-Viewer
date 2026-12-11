import * as THREE from 'three/webgpu';

/**
 * Body colliders for the hair solver (claude/GROOM_SIM_PLAN.md, phase 4): capsules fitted once per
 * groom from the character itself, so no hand placement per character.
 *
 * - Head: a signed distance field of the head mesh (the head- and face-driven skin), on a grid in
 *   the groom's file space so it turns with the head. Built on the CPU with jump flooding (nearest
 *   skin vertex per cell, signed by that vertex's normal). A capsule was too far inside a head's
 *   shape: limp hair sank half way into the skull before touching it.
 * - Body: capsules along bones (MetaHuman / Unreal names), their radius a percentile of the distance
 *   of the skinned vertices those bones drive (clothes included, so it is the outer surface). The
 *   fit bones are name patterns: MetaHuman skins most of a limb to twist / corrective bones
 *   (`upperarm_twist_01_l`, `upperarm_bicep_l`, `clavicle_pec_l`).
 *
 * Every capsule lives in its bone's local space at the bind pose and is moved by the bone each
 * frame. No guide point may be inside a collider at rest: each capsule's radius stays under the
 * nearest rest guide point (`restR`), and each guide point keeps the head distance it has at rest
 * as its floor (`sdf.rest`), so turning collision on never changes the groomed shape.
 */

const BODY = [
	{ name: 'neck', bone: 'neck_01', to: 'head', fit: /^neck_/, percentile: 0.5 },
	{ name: 'chest', bone: 'spine_04', to: 'neck_01', fit: /^spine_0[45]/, percentile: 0.35 },
	// neck base to each shoulder joint, so the top follows the slope of the shoulders (one capsule
	// through both joints sat at jaw height beside the neck and squeezed hair into the jaw)
	{ name: 'shoulder L', bone: 'neck_01', to: 'upperarm_l', fit: /^clavicle(_\w+)?_l$/, percentile: 0.5 },
	{ name: 'shoulder R', bone: 'neck_01', to: 'upperarm_r', fit: /^clavicle(_\w+)?_r$/, percentile: 0.5 },
	{ name: 'upper arm L', bone: 'upperarm_l', to: 'lowerarm_l', fit: /^upperarm(_\w+)?_l$/, percentile: 0.5 },
	{ name: 'upper arm R', bone: 'upperarm_r', to: 'lowerarm_r', fit: /^upperarm(_\w+)?_r$/, percentile: 0.5 }
];

export const MAX_COLLIDERS = BODY.length;
const SDF_CELLS = 48; // along the head's longest side

const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _m = new THREE.Matrix4();

function segmentDistance( p, a, b ) {

	_v.subVectors( b, a );
	const l2 = _v.lengthSq();
	const t = l2 > 0 ? Math.min( 1, Math.max( 0, _w.subVectors( p, a ).dot( _v ) / l2 ) ) : 0;
	return _w.copy( a ).addScaledVector( _v, t ).distanceTo( p );

}

function percentile( values, q ) {

	const s = Float64Array.from( values ).sort();
	return s[ Math.min( s.length - 1, Math.floor( q * s.length ) ) ];

}

/**
 * Fits the colliders for a scalp groom.
 * @param {object} character Character (root, bones)
 * @param {{ head: THREE.Bone, offset: THREE.Matrix4 }} bind the groom's attachment (file -> head-local)
 * @param {{ count: number, points: number, positions: Float32Array }} guides rest guides, file space (m)
 * @returns {{ capsules: { name: string, bone: THREE.Bone, a: THREE.Vector3, b: THREE.Vector3, radius: number, restR: number, inside: number }[], sdf: object | null }}
 */
export function fitColliders( character, bind, guides ) {

	const colliders = [];
	const result = { capsules: colliders, sdf: null };

	// skinned vertices (bind pose) with the bone that drives them most, and each bone's bind matrix
	const boneInverse = new Map();
	const verts = []; // { mesh, i, bone }
	character.root.traverse( ( o ) => {

		if ( ! o.isSkinnedMesh || ! o.geometry.attributes.skinIndex || o.visible === false ) return;
		const { bones, boneInverses } = o.skeleton;
		bones.forEach( ( b, i ) => boneInverse.has( b ) || boneInverse.set( b, boneInverses[ i ] ) );
		const si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
		for ( let i = 0; i < si.count; i ++ ) {

			let best = 0;
			for ( let k = 1; k < 4; k ++ ) if ( sw.getComponent( i, k ) > sw.getComponent( i, best ) ) best = k;
			verts.push( { mesh: o, i, bone: bones[ si.getComponent( i, best ) ] } );

		}

	} );

	const bone = ( name ) => {

		let found = null;
		character.root.traverse( ( o ) => {

			if ( ! found && o.isBone && o.name === name ) found = o;

		} );
		return found;

	};

	const head = bind.head;
	const headBind = boneInverse.get( head )?.clone().invert();
	if ( ! headBind ) return result;

	// rest guide points in head-local space
	const { count: G, points: GP, positions } = guides;
	const restHead = new Array( G * GP );
	for ( let i = 0; i < G * GP; i ++ ) restHead[ i ] = new THREE.Vector3().fromArray( positions, i * 3 ).applyMatrix4( bind.offset );
	const nearest = ( a, b, pts ) => {

		let d = Infinity;
		for ( const p of pts ) d = Math.min( d, segmentDistance( p, a, b ) );
		return d;

	};

	// head: signed distance field of the head skin in file space
	result.sdf = headField( verts, boneInverse.get( head ), bind.offset.clone().invert(), guides );

	// body: capsules along bones, radius from the vertices they drive
	for ( const spec of BODY ) {

		const A = bone( spec.bone ), B = bone( spec.to );
		const invA = A && boneInverse.get( A ), invB = B && boneInverse.get( B );
		if ( ! invA || ! invB ) continue;
		const a = new THREE.Vector3();
		const b = new THREE.Vector3().setFromMatrixPosition( _m.copy( invB ).invert() ).applyMatrix4( invA );
		const dist = [];
		const ab = _w.subVectors( b, a ).clone(), l2 = ab.lengthSq();
		for ( const v of verts ) {

			if ( ! spec.fit.test( v.bone.name ) ) continue;
			const p = new THREE.Vector3().fromBufferAttribute( v.mesh.geometry.attributes.position, v.i ).applyMatrix4( v.mesh.bindMatrix ).applyMatrix4( invA );
			const t = _v.subVectors( p, a ).dot( ab ) / l2;
			if ( t < 0 || t > 1 ) continue;
			dist.push( segmentDistance( p, a, b ) );

		}

		if ( dist.length < 20 ) continue;
		const radius = percentile( dist, spec.percentile );
		// rest guide points in this bone's bind space
		_m.copy( invA ).multiply( headBind );
		const pts = restHead.map( ( p ) => p.clone().applyMatrix4( _m ) );
		const restR = nearest( a, b, pts );
		let inside = 0;
		const floor = 0.5 * radius;
		for ( const p of pts ) if ( segmentDistance( p, a, b ) < floor ) inside ++;
		colliders.push( { name: spec.name, bone: A, a, b, radius, restR: Math.max( restR, floor ), inside } );

	}

	return result;

}

const NOT_HEAD = /^(neck|spine|clavicle|upperarm|pelvis|root)/;

/**
 * Signed distance to the head skin on a grid in file space (m): vertices of the head mesh driven
 * by the head or face bones, nearest vertex per cell by jump flooding, signed by its normal.
 * Also each guide point's distance at rest (its collision floor).
 */
function headField( verts, headInverse, fileFromHead, guides ) {

	const skin = verts.filter( ( v ) => /head/i.test( v.mesh.material?.name ?? '' ) && ! NOT_HEAD.test( v.bone.name ) );
	if ( skin.length < 100 || ! headInverse ) return null;
	const n = skin.length, P = new Float32Array( n * 3 ), N = new Float32Array( n * 3 );
	const M = new THREE.Matrix4(), nm = new THREE.Matrix3(), p = new THREE.Vector3(), q = new THREE.Vector3();
	const min = new THREE.Vector3( Infinity, Infinity, Infinity ), max = min.clone().negate();
	skin.forEach( ( v, i ) => {

		M.copy( fileFromHead ).multiply( headInverse ).multiply( v.mesh.bindMatrix );
		p.fromBufferAttribute( v.mesh.geometry.attributes.position, v.i ).applyMatrix4( M );
		q.fromBufferAttribute( v.mesh.geometry.attributes.normal, v.i ).applyMatrix3( nm.getNormalMatrix( M ) ).normalize();
		p.toArray( P, i * 3 );
		q.toArray( N, i * 3 );
		min.min( p );
		max.max( p );

	} );

	const pad = 0.02;
	min.subScalar( pad );
	max.addScalar( pad );
	const size = max.clone().sub( min );
	const cell = Math.max( size.x, size.y, size.z ) / ( SDF_CELLS - 1 );
	const dims = [ size.x, size.y, size.z ].map( ( s ) => Math.ceil( s / cell ) + 1 );
	const [ nx, ny, nz ] = dims, count = nx * ny * nz;
	const nearest = new Int32Array( count ).fill( - 1 ), best = new Float32Array( count ).fill( Infinity );
	const node = ( c, out ) => out.set( min.x + ( c % nx ) * cell, min.y + ( Math.floor( c / nx ) % ny ) * cell, min.z + Math.floor( c / ( nx * ny ) ) * cell );
	const d2 = ( c, vi ) => {

		node( c, q );
		return ( q.x - P[ vi * 3 ] ) ** 2 + ( q.y - P[ vi * 3 + 1 ] ) ** 2 + ( q.z - P[ vi * 3 + 2 ] ) ** 2;

	};

	// seeds: each vertex into its nearest node
	for ( let i = 0; i < n; i ++ ) {

		const ix = Math.round( ( P[ i * 3 ] - min.x ) / cell ), iy = Math.round( ( P[ i * 3 + 1 ] - min.y ) / cell ), iz = Math.round( ( P[ i * 3 + 2 ] - min.z ) / cell );
		const c = ix + nx * ( iy + ny * iz ), d = d2( c, i );
		if ( d < best[ c ] ) {

			best[ c ] = d;
			nearest[ c ] = i;

		}

	}

	// jump flooding, then one more pass at step 1
	const steps = [];
	for ( let s = 1 << Math.ceil( Math.log2( Math.max( nx, ny, nz ) ) ) - 1; s >= 1; s >>= 1 ) steps.push( s );
	steps.push( 1 );
	for ( const step of steps ) for ( let z = 0; z < nz; z ++ ) for ( let y = 0; y < ny; y ++ ) for ( let x = 0; x < nx; x ++ ) {

		const c = x + nx * ( y + ny * z );
		for ( let dz = - step; dz <= step; dz += step ) for ( let dy = - step; dy <= step; dy += step ) for ( let dx = - step; dx <= step; dx += step ) {

			const X = x + dx, Y = y + dy, Z = z + dz;
			if ( X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz ) continue;
			const vi = nearest[ X + nx * ( Y + ny * Z ) ];
			if ( vi < 0 ) continue;
			const d = d2( c, vi );
			if ( d < best[ c ] ) {

				best[ c ] = d;
				nearest[ c ] = vi;

			}

		}

	}

	const data = new Float32Array( count );
	for ( let c = 0; c < count; c ++ ) {

		const vi = nearest[ c ];
		node( c, q );
		const side = ( q.x - P[ vi * 3 ] ) * N[ vi * 3 ] + ( q.y - P[ vi * 3 + 1 ] ) * N[ vi * 3 + 1 ] + ( q.z - P[ vi * 3 + 2 ] ) * N[ vi * 3 + 2 ];
		data[ c ] = Math.sqrt( best[ c ] ) * ( side < 0 ? - 1 : 1 );

	}

	const field = { data, dims, min: min.toArray(), cell };
	// each guide point's distance at rest: its floor, so the groom never starts inside
	const { count: G, points: GP, positions } = guides;
	field.rest = new Float32Array( G * GP );
	for ( let i = 0; i < G * GP; i ++ ) field.rest[ i ] = sampleField( field, positions[ i * 3 ], positions[ i * 3 + 1 ], positions[ i * 3 + 2 ] );
	return field;

}

/** Trilinear sample (CPU), large outside the grid. */
export function sampleField( { data, dims, min, cell }, x, y, z ) {

	const g = [ ( x - min[ 0 ] ) / cell, ( y - min[ 1 ] ) / cell, ( z - min[ 2 ] ) / cell ];
	if ( g.some( ( v, k ) => v < 0 || v > dims[ k ] - 1 ) ) return 1e3;
	const i = g.map( ( v, k ) => Math.min( Math.floor( v ), dims[ k ] - 2 ) ), f = g.map( ( v, k ) => v - i[ k ] );
	const at = ( a, b, c ) => data[ ( i[ 0 ] + a ) + dims[ 0 ] * ( ( i[ 1 ] + b ) + dims[ 1 ] * ( i[ 2 ] + c ) ) ];
	const lx = ( b, c ) => at( 0, b, c ) * ( 1 - f[ 0 ] ) + at( 1, b, c ) * f[ 0 ];
	const ly = ( c ) => lx( 0, c ) * ( 1 - f[ 1 ] ) + lx( 1, c ) * f[ 1 ];
	return ly( 0 ) * ( 1 - f[ 2 ] ) + ly( 1 ) * f[ 2 ];

}

/**
 * Collider ends and radii in the solver's space for this frame, into `out` (2 vec4 per capsule:
 * a.xyz + radius, b.xyz). `thickness` (bone-independent, m) inflates each capsule, up to the
 * nearest rest guide point. Disabled: radius -1.
 */
export function colliderUniforms( colliders, simSpaceInv, thickness, enabled, out ) {

	for ( let i = 0; i < MAX_COLLIDERS; i ++ ) {

		const c = colliders[ i ];
		if ( ! c || ! enabled ) {

			out[ i * 2 ].set( 0, 0, 0, - 1 );
			out[ i * 2 + 1 ].set( 0, 0, 0, 0 );
			continue;

		}

		_m.multiplyMatrices( simSpaceInv, c.bone.matrixWorld );
		const scale = _v.setFromMatrixColumn( _m, 0 ).length();
		const r = Math.min( c.radius * scale + thickness, c.restR * scale * 0.999 );
		_v.copy( c.a ).applyMatrix4( _m );
		out[ i * 2 ].set( _v.x, _v.y, _v.z, r );
		_v.copy( c.b ).applyMatrix4( _m );
		out[ i * 2 + 1 ].set( _v.x, _v.y, _v.z, 0 );

	}

}

/** Wireframe capsules (line segment pairs) for the debug view, in the solver's space. */
export function colliderLines( ends, count ) {

	const out = [];
	const ring = ( c, u, w, r, from, to ) => {

		const n = 24;
		for ( let i = 0; i < n; i ++ ) {

			const t0 = from + ( to - from ) * i / n, t1 = from + ( to - from ) * ( i + 1 ) / n;
			for ( const t of [ t0, t1 ] ) out.push( c.x + r * ( Math.cos( t ) * u.x + Math.sin( t ) * w.x ), c.y + r * ( Math.cos( t ) * u.y + Math.sin( t ) * w.y ), c.z + r * ( Math.cos( t ) * u.z + Math.sin( t ) * w.z ) );

		}

	};

	for ( let i = 0; i < count; i ++ ) {

		const A = ends[ i * 2 ], B = ends[ i * 2 + 1 ], r = A.w;
		if ( r <= 0 ) continue;
		const a = new THREE.Vector3( A.x, A.y, A.z ), b = new THREE.Vector3( B.x, B.y, B.z );
		const d = b.clone().sub( a );
		const axis = d.lengthSq() > 1e-12 ? d.clone().normalize() : new THREE.Vector3( 0, 1, 0 );
		const u = new THREE.Vector3( 1, 0, 0 ).cross( axis );
		if ( u.lengthSq() < 1e-6 ) u.set( 0, 1, 0 ).cross( axis );
		u.normalize();
		const w = axis.clone().cross( u );
		ring( a, u, w, r, 0, 2 * Math.PI );
		ring( b, u, w, r, 0, 2 * Math.PI );
		ring( a, u, axis.clone().negate(), r, 0, Math.PI ); // end caps
		ring( a, w, axis.clone().negate(), r, 0, Math.PI );
		ring( b, u, axis, r, 0, Math.PI );
		ring( b, w, axis, r, 0, Math.PI );
		for ( const s of [ u, w, u.clone().negate(), w.clone().negate() ] ) out.push( a.x + s.x * r, a.y + s.y * r, a.z + s.z * r, b.x + s.x * r, b.y + s.y * r, b.z + s.z * r );

	}

	return new Float32Array( out );

}
