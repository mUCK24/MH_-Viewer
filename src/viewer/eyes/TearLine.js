import * as THREE from 'three/webgpu';
import { attribute, mrt, mx_noise_float, positionViewDirection, normalView, smoothstep, uniform, uniformArray, vec4 } from 'three/tsl';
import binding from './tearline.json';

/**
 * The lid margins of a MetaHuman head, followed on the CPU through the face's morph targets:
 *
 * - the tear line: the wet strip where the lids meet the eye, and over the inner corner. The character
 *   files don't have Unreal's mesh for it; scripts/bake-tearline.mjs bound it to the head they all share.
 *   The strip's normals are bent into a meniscus, up the lid on one side and flat on the eye on the other,
 *   so it catches a thin highlight from almost any light.
 * - the lids' outline in eye space (`lidUniforms`), from which EyeMaterial.js works out how much of the
 *   light and of the reflections the lids keep from every point of the eye.
 *
 * It is ~300 head vertices with the handful of targets that are active, well under 0.1 ms a frame.
 */

/** x range (mm, inner to outer corner, 0 = the eye's centre) and samples of the lid outline. */
export const LID_REACH = 17, LID_SAMPLES = 20;
const STRIDE = 3 + LID_SAMPLES; // per eye: 3 rows of the matrix eye space -> lid space, then the outline

export const lidUniforms = {
	// [ matrix rows ×3, { upper lid y, lower lid y, their slopes } × LID_SAMPLES ] per eyeball, mm
	data: uniformArray( Array.from( { length: STRIDE * 2 }, () => new THREE.Vector4() ) ),
	stride: STRIDE,
	on: uniform( 0 ) // 0 where the head has another layout (no outline)
};

export const tearParams = { wetness: uniform( 1 ) };

export class TearLine {

	/** The mesh of `root` that has the bound head's layout, or null. */
	static findHead( root ) {

		let head = null;
		root.traverse( ( o ) => {

			const { position, uv } = o.geometry?.attributes ?? {};
			if ( head || ! o.isSkinnedMesh || ! uv || position.count !== binding.head.count ) return;
			if ( binding.head.uv.every( ( [ i, u, v ] ) => Math.abs( uv.getX( i ) - u ) < 0.002 && Math.abs( uv.getY( i ) - v ) < 0.002 ) ) head = o;

		} );
		return head;

	}

	/** `eyes`: the eyeballs of EyeRig ( { eye, bone … } ), in any order. */
	constructor( head, eyes ) {

		const g = head.geometry, pos = g.attributes.position;
		const used = [ ...new Set( binding.tri ) ], slot = new Map( used.map( ( v, i ) => [ v, i ] ) );
		this.tri = Uint16Array.from( binding.tri, ( v ) => slot.get( v ) );
		this.base = new Float32Array( used.length * 3 );
		used.forEach( ( v, i ) => this.base.set( [ pos.getX( v ), pos.getY( v ), pos.getZ( v ) ], i * 3 ) );
		this.points = new Float32Array( this.base );

		// what each morph target does to those vertices, only where it does something
		this.targets = ( g.morphAttributes.position ?? [] ).map( ( t ) => {

			const at = [], by = [];
			used.forEach( ( v, i ) => {

				const d = [ t.getX( v ), t.getY( v ), t.getZ( v ) ];
				if ( ! g.morphTargetsRelative ) for ( let c = 0; c < 3; c ++ ) d[ c ] -= this.base[ i * 3 + c ];
				if ( d[ 0 ] || d[ 1 ] || d[ 2 ] ) {

					at.push( i );
					by.push( ...d );

				}

			} );
			return at.length ? { at: Uint16Array.from( at ), by: Float32Array.from( by ) } : null;

		} );

		this.eyes = this._matchEyes( eyes );
		this.mesh = this._build( head, used );
		this.head = head;
		lidUniforms.on.value = 1;

	}

	/** The lids of each eyeball: the pair whose middle is nearest to it, and the axes of its lid space. */
	_matchEyes( eyes ) {

		this._strip();
		const p = new THREE.Vector3();
		const middle = ( { upper, lower } ) => [ ...upper, ...lower ].reduce( ( m, i ) => m.add( p.fromArray( this.strip, i * 3 ) ), new THREE.Vector3() ).divideScalar( upper.length + lower.length );
		return eyes.map( ( { eye } ) => {

			const lids = binding.lids.reduce( ( a, b ) => middle( b ).distanceTo( eye.centre ) < middle( a ).distanceTo( eye.centre ) ? b : a );
			const at = ( i ) => new THREE.Vector3().fromArray( this.strip, i * 3 );
			const Z = eye.F.clone();
			const X = at( lids.upper.at( - 1 ) ).sub( at( lids.upper[ 0 ] ) );
			X.addScaledVector( Z, - X.dot( Z ) ).normalize();
			const Y = new THREE.Vector3().crossVectors( Z, X );
			const half = lids.upper.length >> 1;
			if ( at( lids.upper[ half ] ).sub( at( lids.lower[ half ] ) ).dot( Y ) < 0 ) Y.negate(); // a mirrored eye
			// geometry space -> lid space (mm, the eyeball's centre at the origin)
			const toLids = new THREE.Matrix4().set( X.x, X.y, X.z, 0, Y.x, Y.y, Y.z, 0, Z.x, Z.y, Z.z, 0, 0, 0, 0, 1 )
				.premultiply( _m.makeScale( eye.scale, eye.scale, eye.scale ) ).multiply( _m.makeTranslation( eye.centre.clone().negate() ) );
			// eye space -> geometry space, eyes at rest
			const fromEye = new THREE.Matrix4().makeBasis( eye.U, eye.V, eye.F ).scale( p.setScalar( 1 / eye.scale ) )
				.setPosition( eye.centre.clone().addScaledVector( eye.F, eye.surface.apex / eye.scale ) );
			return { lids, toLids, fromEye, centre: eye.centre, scale: eye.scale };

		} );

	}

	_build( head, used ) {

		const n = binding.across.length;
		const g = new THREE.BufferGeometry();
		g.setAttribute( 'position', new THREE.BufferAttribute( this.strip, 3 ).setUsage( THREE.DynamicDrawUsage ) );
		g.setAttribute( 'normal', new THREE.BufferAttribute( new Float32Array( n * 3 ), 3 ).setUsage( THREE.DynamicDrawUsage ) );
		g.setAttribute( 'across', new THREE.BufferAttribute( Float32Array.from( binding.across ), 1 ) );
		const mm = this.eyes[ 0 ].scale;
		g.setAttribute( 'along', new THREE.BufferAttribute( this.strip.map( ( v ) => v * mm ), 3 ) );
		g.setIndex( binding.index );

		// the lids hang on one bone (the head's)
		const { skinIndex, skinWeight } = head.geometry.attributes;
		const sum = new Map();
		for ( const v of used ) for ( let c = 0; c < 4; c ++ ) sum.set( skinIndex.getComponent( v, c ), ( sum.get( skinIndex.getComponent( v, c ) ) ?? 0 ) + skinWeight.getComponent( v, c ) );
		const bone = [ ...sum ].reduce( ( a, b ) => b[ 1 ] > a[ 1 ] ? b : a )[ 0 ];
		g.setAttribute( 'skinIndex', new THREE.BufferAttribute( new Uint16Array( n * 4 ).map( ( _, i ) => i % 4 ? 0 : bone ), 4 ) );
		g.setAttribute( 'skinWeight', new THREE.BufferAttribute( new Float32Array( n * 4 ).map( ( _, i ) => i % 4 ? 0 : 1 ), 4 ) );

		// triangles the right way round: the file's winding belongs to Unreal's handedness
		const p = new THREE.Vector3(), q = new THREE.Vector3(), r = new THREE.Vector3();
		const index = g.index.array;
		let facing = 0;
		for ( let t = 0; t < index.length; t += 3 ) {

			p.fromArray( this.strip, index[ t ] * 3 );
			q.fromArray( this.strip, index[ t + 1 ] * 3 ).sub( p );
			r.fromArray( this.strip, index[ t + 2 ] * 3 ).sub( p );
			const eye = this.eyes.reduce( ( a, b ) => b.centre.distanceTo( p ) < a.centre.distanceTo( p ) ? b : a );
			facing += Math.sign( q.cross( r ).dot( p.sub( eye.centre ) ) );

		}

		if ( facing < 0 ) for ( let t = 0; t < index.length; t += 3 ) [ index[ t + 1 ], index[ t + 2 ] ] = [ index[ t + 2 ], index[ t + 1 ] ];

		const mesh = new THREE.SkinnedMesh( g, tearMaterial() );
		mesh.name = 'TearLine';
		mesh.position.copy( head.position );
		mesh.quaternion.copy( head.quaternion );
		mesh.scale.copy( head.scale );
		mesh.bind( head.skeleton, head.bindMatrix );
		mesh.userData = { role: 'tearLine', skinSets: 1, litOnly: true };
		mesh.frustumCulled = false;
		mesh.receiveShadow = true;
		mesh.renderOrder = - 1; // below the lashes
		head.parent.add( mesh );
		return mesh;

	}

	/** The strip on the head's vertices as they are now. */
	_strip() {

		const { bary, offset } = binding, { tri, points: p } = this;
		const out = this.strip ??= new Float32Array( tri.length );
		for ( let i = 0, n = tri.length / 3; i < n; i ++ ) {

			const a = tri[ i * 3 ] * 3, b = tri[ i * 3 + 1 ] * 3, c = tri[ i * 3 + 2 ] * 3;
			const ux = p[ b ] - p[ a ], uy = p[ b + 1 ] - p[ a + 1 ], uz = p[ b + 2 ] - p[ a + 2 ];
			const vx = p[ c ] - p[ a ], vy = p[ c + 1 ] - p[ a + 1 ], vz = p[ c + 2 ] - p[ a + 2 ];
			// the triangle's frame: t along its first edge, n its normal, b = n × t
			let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
			const area = Math.sqrt( nx * nx + ny * ny + nz * nz ) || 1, size = Math.sqrt( area );
			nx /= area; ny /= area; nz /= area;
			const l = Math.sqrt( ux * ux + uy * uy + uz * uz ) || 1, tx = ux / l, ty = uy / l, tz = uz / l;
			const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
			const w1 = bary[ i * 2 ], w2 = bary[ i * 2 + 1 ];
			const ot = offset[ i * 3 ] * size, ob = offset[ i * 3 + 1 ] * size, on = offset[ i * 3 + 2 ] * size;
			out[ i * 3 ] = p[ a ] + ux * w1 + vx * w2 + tx * ot + bx * ob + nx * on;
			out[ i * 3 + 1 ] = p[ a + 1 ] + uy * w1 + vy * w2 + ty * ot + by * ob + ny * on;
			out[ i * 3 + 2 ] = p[ a + 2 ] + uz * w1 + vz * w2 + tz * ot + bz * ob + nz * on;

		}

	}

	/** `poses`: per eyeball (same order as the constructor's) the matrix its gaze moves it by, in geometry space. */
	update( poses ) {

		const weights = this.head.morphTargetInfluences ?? [];
		const { points, targets } = this;
		points.set( this.base );
		for ( let k = 0; k < targets.length; k ++ ) {

			const w = weights[ k ], t = targets[ k ];
			if ( ! w || ! t ) continue;
			for ( let i = 0; i < t.at.length; i ++ ) for ( let c = 0; c < 3; c ++ ) points[ t.at[ i ] * 3 + c ] += w * t.by[ i * 3 + c ];

		}

		this._strip();
		this._normals();
		const { position, normal } = this.mesh.geometry.attributes;
		position.needsUpdate = normal.needsUpdate = true;

		const data = lidUniforms.data.array;
		this.eyes.forEach( ( eye, e ) => {

			_m.copy( eye.toLids ).multiply( poses[ e ] ).multiply( eye.fromEye );
			const m = _m.elements;
			for ( let r = 0; r < 3; r ++ ) data[ e * STRIDE + r ].set( m[ r ], m[ 4 + r ], m[ 8 + r ], m[ 12 + r ] );
			this._outline( eye, eye.lids.upper, data, e * STRIDE + 3, 'x' );
			this._outline( eye, eye.lids.lower, data, e * STRIDE + 3, 'y' );
			const step = 2 * LID_REACH / ( LID_SAMPLES - 1 ), at = ( s ) => data[ e * STRIDE + 3 + THREE.MathUtils.clamp( s, 0, LID_SAMPLES - 1 ) ];
			for ( let s = 0; s < LID_SAMPLES; s ++ ) {

				at( s ).z = ( at( s + 1 ).x - at( s - 1 ).x ) / ( 2 * step );
				at( s ).w = ( at( s + 1 ).y - at( s - 1 ).y ) / ( 2 * step );

			}

		} );

	}

	/** One lid's margin as height over x, at LID_SAMPLES places. */
	_outline( eye, ids, data, start, key ) {

		const line = ids.map( ( i ) => _a.fromArray( this.strip, i * 3 ).applyMatrix4( eye.toLids ).toArray() );
		let k = 0;
		for ( let s = 0; s < LID_SAMPLES; s ++ ) {

			const x = ( s / ( LID_SAMPLES - 1 ) * 2 - 1 ) * LID_REACH;
			while ( k < line.length - 2 && line[ k + 1 ][ 0 ] < x ) k ++;
			const [ x0, y0 ] = line[ k ], [ x1, y1 ] = line[ k + 1 ];
			const t = THREE.MathUtils.clamp( ( x - x0 ) / Math.max( x1 - x0, 1e-4 ), 0, 1 );
			data[ start + s ][ key ] = y0 + ( y1 - y0 ) * t;

		}

	}

	/** Smooth normals, bent across the strip: out of the lid at its margin, off the eyeball at the other side. */
	_normals() {

		const { index, attributes } = this.mesh.geometry;
		const out = attributes.normal.array, p = this.strip, tri = index.array, { across } = binding;
		const toward = this.toward ??= new Float32Array( out.length ); // from the lid to the eye
		out.fill( 0 );
		toward.fill( 0 );
		for ( let t = 0; t < tri.length; t += 3 ) {

			const i0 = tri[ t ], i1 = tri[ t + 1 ], i2 = tri[ t + 2 ];
			const a = i0 * 3, b = i1 * 3, c = i2 * 3;
			const ux = p[ b ] - p[ a ], uy = p[ b + 1 ] - p[ a + 1 ], uz = p[ b + 2 ] - p[ a + 2 ];
			const vx = p[ c ] - p[ a ], vy = p[ c + 1 ] - p[ a + 1 ], vz = p[ c + 2 ] - p[ a + 2 ];
			const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
			// the direction in which `across` grows: du ( v × n ) + dv ( n × u )
			const du = across[ i1 ] - across[ i0 ], dv = across[ i2 ] - across[ i0 ];
			const gx = ( vy * nz - vz * ny ) * du + ( ny * uz - nz * uy ) * dv;
			const gy = ( vz * nx - vx * nz ) * du + ( nz * ux - nx * uz ) * dv;
			const gz = ( vx * ny - vy * nx ) * du + ( nx * uy - ny * ux ) * dv;
			const g = Math.sqrt( gx * gx + gy * gy + gz * gz ), k = g > 0 ? Math.sqrt( nx * nx + ny * ny + nz * nz ) / g : 0;
			for ( let v = 0; v < 3; v ++ ) {

				const o = v === 0 ? a : v === 1 ? b : c;
				out[ o ] += nx; out[ o + 1 ] += ny; out[ o + 2 ] += nz;
				toward[ o ] += gx * k; toward[ o + 1 ] += gy * k; toward[ o + 2 ] += gz * k;

			}

		}

		for ( let i = 0, o = 0; i < across.length; i ++, o += 3 ) {

			const l = Math.hypot( out[ o ], out[ o + 1 ], out[ o + 2 ] ) || 1, g = Math.hypot( toward[ o ], toward[ o + 1 ], toward[ o + 2 ] ) || 1;
			const bend = 0.9 * ( 1 - across[ i ] ) ** 2 / g;
			const x = out[ o ] / l + toward[ o ] * bend, y = out[ o + 1 ] / l + toward[ o + 1 ] * bend, z = out[ o + 2 ] / l + toward[ o + 2 ] * bend;
			const m = Math.hypot( x, y, z );
			out[ o ] = x / m; out[ o + 1 ] = y / m; out[ o + 2 ] = z / m;

		}

	}

	dispose() {

		lidUniforms.on.value = 0;

	}

}

/** Clear fluid: reflections only, over whatever is below. */
function tearMaterial() {

	const m = new THREE.MeshPhysicalNodeMaterial( { name: 'TearLine', color: 0x000000, metalness: 0, ior: 1.38, transparent: true, depthWrite: false } );
	const across = attribute( 'across', 'float' );
	const fade = smoothstep( 0, 0.3, across ).mul( smoothstep( 0.8, 1, across ).oneMinus() );
	// the film is uneven along the lid: the highlight swells and breaks instead of being a drawn line
	const along = attribute( 'along', 'vec3' ); // mm, on the lid at rest
	const film = mx_noise_float( along.mul( 0.8 ) ).mul( 0.6 ).add( mx_noise_float( along.mul( 2.7 ) ).mul( 0.4 ) ).add( 0.55 ).clamp( 0.12, 1 );
	m.roughnessNode = film.oneMinus().mul( 0.16 ).add( 0.07 );
	m.specularIntensityNode = fade.mul( film ).mul( tearParams.wetness );
	// edge-on the film is thick: it hides a little of what is behind it
	const facing = normalView.dot( positionViewDirection ).clamp();
	m.opacityNode = facing.oneMinus().mul( 0.25 ).add( 0.05 ).mul( fade ).mul( tearParams.wetness );
	// reflections are added whole, not scaled by the opacity
	m.blending = THREE.CustomBlending;
	m.blendSrc = THREE.OneFactor;
	m.blendDst = THREE.OneMinusSrcAlphaFactor;
	m.mrtNode = mrt( { diffuseColor: vec4( 0 ), sss: vec4( 0 ) } ); // what is below keeps its own
	return m;

}

const _a = new THREE.Vector3();
const _m = new THREE.Matrix4();
