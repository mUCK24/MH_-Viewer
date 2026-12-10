import * as THREE from 'three/webgpu';

/**
 * Normal deltas for the blink morph targets only. The glTF exports carry morph position deltas
 * without normals, so a closed lid kept the open lid's normals: skin from inside the fold (facing
 * down and in) slides over the eyeball and shades as a dark band. Normals for every target (three's
 * morphAttributes.normal) were too heavy (~0.3 s a character, the morph texture doubled), so only
 * the two blinks get theirs, as the vertex attributes `blinkNormalL` / `blinkNormalR` (object
 * space). SkinMaterial.setupPosition adds them, times the blink weights, before skinning.
 *
 * Per target: the smooth normals of the closed-lid mesh minus those of the rest mesh, on vertices
 * welded by rest position (so UV seams don't open up), zero where nothing moves.
 *
 * @returns {boolean} whether the mesh got the attributes
 */
export function addBlinkNormals( mesh ) {

	const g = mesh.geometry, dict = mesh.morphTargetDictionary, targets = g.morphAttributes.position;
	if ( ! dict || ! targets || ! g.attributes.normal || g.hasAttribute( 'blinkNormalL' ) ) return false;
	const iL = dict.CTRL_expressions_eyeBlinkL, iR = dict.CTRL_expressions_eyeBlinkR;
	if ( iL === undefined || iR === undefined ) return false;

	const pos = g.attributes.position, n = pos.count;
	const P = floats( pos );
	const index = g.index ? g.index.array : null;
	const T = index ? index.length : n; // triangle corners

	// weld split vertices by rest position (1e-4 of the mesh size)
	// (the rest positions' own box: geometry.computeBoundingBox() would sweep all ~250 morph targets)
	const min = new THREE.Vector3( Infinity, Infinity, Infinity ), max = new THREE.Vector3( - Infinity, - Infinity, - Infinity );
	for ( let i = 0; i < n * 3; i += 3 ) {

		min.set( Math.min( min.x, P[ i ] ), Math.min( min.y, P[ i + 1 ] ), Math.min( min.z, P[ i + 2 ] ) );
		max.set( Math.max( max.x, P[ i ] ), Math.max( max.y, P[ i + 1 ] ), Math.max( max.z, P[ i + 2 ] ) );

	}

	const q = 1e4 / Math.max( max.distanceTo( min ), 1e-9 );
	const ids = new Map(), weld = new Uint32Array( n );
	for ( let i = 0; i < n; i ++ ) {

		// exact key: rounded offsets from the box corner are 0 … 1e4, so they pack into a double
		const k = Math.round( ( P[ i * 3 ] - min.x ) * q ) + Math.round( ( P[ i * 3 + 1 ] - min.y ) * q ) * 10003 + Math.round( ( P[ i * 3 + 2 ] - min.z ) * q ) * 10003 * 10003;
		let w = ids.get( k );
		if ( w === undefined ) ids.set( k, w = ids.size );
		weld[ i ] = w;

	}

	const W = ids.size;
	const corner = new Uint32Array( T ); // welded vertex of every triangle corner
	for ( let c = 0; c < T; c ++ ) corner[ c ] = weld[ index ? index[ c ] : c ];

	// area-weighted normals of the triangles flagged in `use`, summed per welded vertex, normalised
	const acc = new Float32Array( W * 3 );
	const smoothNormals = ( X, use, out ) => {

		acc.fill( 0 );
		for ( let c = 0; c < T; c += 3 ) {

			if ( ! use[ c / 3 ] ) continue;
			const a = index ? index[ c ] : c, b = index ? index[ c + 1 ] : c + 1, d = index ? index[ c + 2 ] : c + 2;
			const ax = X[ a * 3 ], ay = X[ a * 3 + 1 ], az = X[ a * 3 + 2 ];
			const ex = X[ b * 3 ] - ax, ey = X[ b * 3 + 1 ] - ay, ez = X[ b * 3 + 2 ] - az;
			const fx = X[ d * 3 ] - ax, fy = X[ d * 3 + 1 ] - ay, fz = X[ d * 3 + 2 ] - az;
			const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
			for ( let k = 0; k < 3; k ++ ) {

				const v = corner[ c + k ] * 3;
				acc[ v ] += nx;
				acc[ v + 1 ] += ny;
				acc[ v + 2 ] += nz;

			}

		}

		for ( let v = 0; v < W * 3; v += 3 ) {

			const l = Math.hypot( acc[ v ], acc[ v + 1 ], acc[ v + 2 ] ) || 1;
			out[ v ] = acc[ v ] / l;
			out[ v + 1 ] = acc[ v + 1 ] / l;
			out[ v + 2 ] = acc[ v + 2 ] / l;

		}

	};

	const X = new Float32Array( n * 3 ), base = new Float32Array( W * 3 ), closed = new Float32Array( W * 3 );
	const moved = new Uint8Array( W ), touched = new Uint8Array( W ), use = new Uint8Array( T / 3 );
	const delta = ( ti ) => {

		const D = floats( targets[ ti ] ), relative = g.morphTargetsRelative;
		moved.fill( 0 );
		touched.fill( 0 );
		use.fill( 0 );
		for ( let i = 0; i < n * 3; i += 3 ) {

			const dx = relative ? D[ i ] : D[ i ] - P[ i ], dy = relative ? D[ i + 1 ] : D[ i + 1 ] - P[ i + 1 ], dz = relative ? D[ i + 2 ] : D[ i + 2 ] - P[ i + 2 ];
			X[ i ] = P[ i ] + dx;
			X[ i + 1 ] = P[ i + 1 ] + dy;
			X[ i + 2 ] = P[ i + 2 ] + dz;
			if ( dx !== 0 || dy !== 0 || dz !== 0 ) moved[ weld[ i / 3 ] ] = 1;

		}

		// the vertices of triangles touching a moved vertex change normal; each needs its whole ring
		for ( let c = 0; c < T; c += 3 ) if ( moved[ corner[ c ] ] || moved[ corner[ c + 1 ] ] || moved[ corner[ c + 2 ] ] ) touched[ corner[ c ] ] = touched[ corner[ c + 1 ] ] = touched[ corner[ c + 2 ] ] = 1;
		for ( let c = 0; c < T; c += 3 ) if ( touched[ corner[ c ] ] || touched[ corner[ c + 1 ] ] || touched[ corner[ c + 2 ] ] ) use[ c / 3 ] = 1;
		smoothNormals( P, use, base );
		smoothNormals( X, use, closed );

		const out = new Float32Array( n * 3 );
		for ( let i = 0; i < n; i ++ ) {

			const w = weld[ i ];
			if ( ! touched[ w ] ) continue;
			out[ i * 3 ] = closed[ w * 3 ] - base[ w * 3 ];
			out[ i * 3 + 1 ] = closed[ w * 3 + 1 ] - base[ w * 3 + 1 ];
			out[ i * 3 + 2 ] = closed[ w * 3 + 2 ] - base[ w * 3 + 2 ];

		}

		return new THREE.BufferAttribute( out, 3 );

	};

	g.setAttribute( 'blinkNormalL', delta( iL ) );
	g.setAttribute( 'blinkNormalR', delta( iR ) );
	return true;

}

/** An attribute's xyz as a packed Float32Array (the array itself when it already is one). */
function floats( attr ) {

	if ( ! attr.isInterleavedBufferAttribute && ! attr.normalized && attr.itemSize === 3 && attr.array instanceof Float32Array ) return attr.array;
	const out = new Float32Array( attr.count * 3 );
	for ( let i = 0; i < attr.count; i ++ ) {

		out[ i * 3 ] = attr.getX( i );
		out[ i * 3 + 1 ] = attr.getY( i );
		out[ i * 3 + 2 ] = attr.getZ( i );

	}

	return out;

}
