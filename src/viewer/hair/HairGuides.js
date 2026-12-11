import * as THREE from 'three/webgpu';
import {
	Fn, storage, instanceIndex, uint, float, vec2, vec3, vec4, uvec2, cross, dot, max, min, mix, smoothstep,
	unpackUnorm2x16, unpackSnorm4x8, packUnorm2x16, packSnorm4x8
} from 'three/tsl';

/**
 * Simulation guides on the GPU (claude/GROOM_SIM_PLAN.md, phases 2–3).
 *
 * A scalp groom's `.hair` file carries a few hundred guide strands (16 points each) and, per
 * rendered strand, the 3 guides it follows with their weights (scripts/lib/hairguides.mjs). This
 * class keeps the guides' rest pose and current pose in storage buffers and, whenever the current
 * pose changes, runs a small compute pass that turns it into a frame per guide point:
 *
 *   disp = current - rest                          (how far the guide point moved)
 *   q    = rotation from the rest tangent to the current tangent (shortest arc, no twist)
 *
 * The strand vertex shader (deform) then moves each strand point by its 3 guides, each sampled at
 * the point's strand parameter t (lerp between two guide points):
 *
 *   p' = p + Σ w ( disp(t) + R(t) (p - rest(t)) - (p - rest(t)) )
 *
 * so a strand keeps its offset from the guide in the guide's own frame (it rotates with the guide
 * instead of shearing), and its baked tangent is rotated the same way. At the rest pose every term
 * is exactly zero (q.xyz = 0), so the groom renders bit-identically to the rigid one. The rotation
 * fades in over the first guide segment, so roots stay on the scalp.
 *
 * Two ways to apply it (claude/GROOM_SIM_PLAN.md, phase 2 measured both):
 * - 'vertex': deform() runs in the strand vertex shader, in every pass that draws the strands.
 * - 'compute': a compute pass (buildDeformPass) writes the deformed points and tangents once per
 *   change, in the same packed layout as the rigid buffers (unorm16 in a groom bbox grown by half
 *   its size, so swinging hair stays inside), and the passes read those as they read rigid hair.
 *
 * Space: file meters (glTF character space of the groom), the space of the .hair points before
 * quantisation. Phase 3's solver writes `current` in the same space.
 */
export class HairGuides {

	/**
	 * @param {{ count: number, points: number, positions: Float32Array, strandGuides: Uint16Array, strandWeights: Uint8Array }} guides
	 *   decoded guide sections (HairStrands decodeGuides): positions in file meters, per strand in file order
	 */
	constructor( guides ) {

		const G = guides.count, GP = guides.points, n = G * GP;
		this.count = G;
		this.points = GP;
		this.strandCount = guides.strandGuides.length / 3;

		const rest = new Float32Array( n * 4 );
		for ( let i = 0; i < n; i ++ ) rest.set( guides.positions.subarray( i * 3, i * 3 + 3 ), i * 4 );
		this.restArray = rest;
		this.rest = new THREE.StorageBufferAttribute( rest, 4 );
		this.current = new THREE.StorageBufferAttribute( rest.slice(), 4 );
		// per guide point: [disp.xyz, 0], [q]; identity until the first compute
		const frame = new Float32Array( n * 8 );
		for ( let i = 0; i < n; i ++ ) frame[ i * 8 + 7 ] = 1;
		this.frame = new THREE.StorageBufferAttribute( frame, 4 );

		// per strand: [g0 | g1 << 16, g2 | w0 << 16 | w1 << 24] (weights unorm8, w2 = 1 - w0 - w1)
		const S = this.strandCount;
		const words = new Uint32Array( S * 2 );
		for ( let s = 0; s < S; s ++ ) {

			const g = guides.strandGuides, w = guides.strandWeights;
			words[ s * 2 ] = ( g[ s * 3 ] | ( g[ s * 3 + 1 ] << 16 ) ) >>> 0;
			words[ s * 2 + 1 ] = ( g[ s * 3 + 2 ] | ( w[ s * 2 ] << 16 ) | ( w[ s * 2 + 1 ] << 24 ) ) >>> 0;

		}

		this.strands = new THREE.StorageBufferAttribute( words, 2 );

		this.dirty = false; // `current` written on the CPU: guide frames to recompute
		this.poseChanged = false; // the deformed strands must follow a new pose
		this.version = 0; // bumps whenever `current` changes (guide view refresh)
		this._computeFrames = this._buildFramePass();
		this._deformPass = null; // 'compute' route only (buildDeformPass)
		this._deformed = 0; // strands the deform pass has written for the current pose
		this.alwaysDeform = false; // timing: rerun the deform pass every frame, as the solver will

	}

	/** Compute pass: one thread per guide point, current + rest pose -> displacement and rotation. */
	_buildFramePass() {

		const GP = this.points, n = this.count * GP;
		const rest = storage( this.rest, 'vec4', n ).toReadOnly();
		const current = storage( this.current, 'vec4', n ).toReadOnly();
		const frame = storage( this.frame, 'vec4', n * 2 );

		return Fn( () => {

			const i = instanceIndex;
			const k = i.mod( uint( GP ) );
			const base = i.sub( k );
			// central difference along the guide (one-sided at the ends)
			const a = base.add( max( k, uint( 1 ) ).sub( 1 ) );
			const b = base.add( min( k.add( 1 ), uint( GP - 1 ) ) );
			const tr = rest.element( b ).xyz.sub( rest.element( a ).xyz ).normalize();
			const tc = current.element( b ).xyz.sub( current.element( a ).xyz ).normalize();
			// shortest-arc rotation tr -> tc; identical tangents give exactly q.xyz = 0
			const q = vec4( cross( tr, tc ), dot( tr, tc ).add( 1 ) );
			const qn = q.div( max( q.length(), 1e-8 ) );
			frame.element( i.mul( uint( 2 ) ) ).assign( vec4( current.element( i ).xyz.sub( rest.element( i ).xyz ), 0 ) );
			frame.element( i.mul( uint( 2 ) ).add( uint( 1 ) ) ).assign( qn );

		} )().compute( n ).setName( 'hairGuideFrames' );

	}

	/** Marks `current` as changed (CPU writes); the frames are recomputed before the next render. */
	markChanged() {

		this.current.needsUpdate = true;
		this.dirty = true;
		this.poseChanged = true;
		this.version ++;

	}

	/** The solver (HairSim) wrote `current` and the guide frames on the GPU. */
	markSimulated() {

		this.poseChanged = true;
		this.version ++;

	}

	/**
	 * 'compute' route: buffers for deformed strand points (same layout as the rigid ones) and the
	 * pass that fills them. Returns the grown bbox the material and mesh must dequantise with.
	 * @param {{ pos: THREE.StorageBufferAttribute, tan: THREE.StorageBufferAttribute }} buffers rigid strand buffers
	 * @param {{ count: number, points: number, min: number[], max: number[] }} hair
	 */
	buildDeformPass( buffers, hair ) {

		const P = hair.points, n = hair.count * P;
		const size = hair.max.map( ( v, c ) => v - hair.min[ c ] );
		const margin = 0.5 * Math.max( ...size );
		const min = hair.min.map( ( v ) => v - margin ), max = hair.max.map( ( v ) => v + margin );
		const sizeE = size.map( ( v ) => v + 2 * margin );
		// previous: last frame's points, for motion vectors (TRAA) when the hair moves on its own
		this.deformed = {
			pos: new THREE.StorageBufferAttribute( new Uint32Array( n * 2 ), 2 ),
			tan: new THREE.StorageBufferAttribute( new Uint32Array( n ), 1 ),
			previous: new THREE.StorageBufferAttribute( new Uint32Array( n * 2 ), 2 )
		};
		this._points = P;
		const cur = storage( this.deformed.pos, 'uvec2', n ).setName( 'strandPointsNow' ).toReadOnly();
		const prv = storage( this.deformed.previous, 'uvec2', n ).setName( 'strandPointsBefore' );
		this._copyPass = Fn( () => {

			prv.element( instanceIndex ).assign( cur.element( instanceIndex ) );

		} )().compute( n ).setName( 'hairDeformPrevious' );

		const src = storage( buffers.pos, 'uvec2', n ).setName( 'strandPointsRest' ).toReadOnly();
		const srcTan = storage( buffers.tan, 'uint', n ).setName( 'strandTangentsRest' ).toReadOnly();
		const dst = storage( this.deformed.pos, 'uvec2', n ).setName( 'strandPointsOut' );
		const dstTan = storage( this.deformed.tan, 'uint', n ).setName( 'strandTangentsOut' );

		this._deformPass = Fn( () => {

			const i = instanceIndex;
			const word = src.element( i );
			const hp = vec4( unpackUnorm2x16( word.x ), unpackUnorm2x16( word.y ) );
			const ht = unpackSnorm4x8( srcTan.element( i ) );
			const pm = hp.xyz.mul( vec3( ...size ) ).add( vec3( ...hair.min ) );
			const { delta, dTangent } = this.deform( i.div( uint( P ) ), hp.w, pm, ht.xyz );
			const pe = pm.add( delta ).sub( vec3( ...min ) ).div( vec3( ...sizeE ) ).clamp( 0, 1 );
			const te = ht.xyz.add( dTangent ).normalize();
			dst.element( i ).assign( uvec2( packUnorm2x16( pe.xy ), packUnorm2x16( vec2( pe.z, hp.w ) ) ) );
			dstTan.element( i ).assign( packSnorm4x8( vec4( te, ht.w ) ) );

		} )().compute( n ).setName( 'hairDeform' );

		this._deformed = 0;
		return { min, max };

	}

	/**
	 * Per frame, before rendering: guide frames when the pose changed; on the 'compute' route the
	 * deformed strands too (only the `drawn` LOD prefix, again when LOD draws more).
	 */
	update( renderer, drawn = this.strandCount ) {

		if ( this.dirty ) {

			renderer.compute( this._computeFrames );
			this.dirty = false;

		}

		const changed = this.poseChanged || this.alwaysDeform;
		this.poseChanged = false;
		if ( ! this._deformPass ) return;

		const count = drawn * this._points;
		this._deformPass.count = count;
		this._copyPass.count = count;
		const grew = drawn > this._deformed;
		if ( changed || grew ) {

			// previous = last frame's pose, then the new one. The first time, or when only the LOD
			// grew, there is no motion: previous = current. (Strands LOD adds during a moving frame
			// start from stale previous points for that one frame; they fade in anyway.)
			if ( this._deformed ) renderer.compute( this._copyPass );
			renderer.compute( this._deformPass );
			if ( ! this._deformed || ! changed ) renderer.compute( this._copyPass );
			this._deformed = changed ? drawn : Math.max( this._deformed, drawn );
			this._still = false;

		} else if ( ! this._still ) {

			// the first frame without a new pose: previous = current, so the motion vectors stop
			renderer.compute( this._copyPass );
			this._still = true;

		}

	}

	/** Back to the groomed shape. */
	reset() {

		this.current.array.set( this.restArray );
		this.markChanged();

	}

	/**
	 * Debug pose (phase 2 test): rotates whole guides rigidly about their roots by `degrees`
	 * around `axis` (file space; default X, so tips swing forward / back). `guide` -1 bends all.
	 */
	bend( degrees, { guide = - 1, axis = new THREE.Vector3( 1, 0, 0 ) } = {} ) {

		const GP = this.points, cur = this.current.array, rest = this.restArray;
		const q = new THREE.Quaternion().setFromAxisAngle( axis.clone().normalize(), THREE.MathUtils.degToRad( degrees ) );
		const v = new THREE.Vector3();
		cur.set( rest );
		const from = guide < 0 ? 0 : guide, to = guide < 0 ? this.count : guide + 1;
		for ( let g = from; g < to; g ++ ) {

			const r = g * GP * 4;
			for ( let k = 1; k < GP; k ++ ) {

				const o = ( g * GP + k ) * 4;
				v.set( rest[ o ] - rest[ r ], rest[ o + 1 ] - rest[ r + 1 ], rest[ o + 2 ] - rest[ r + 2 ] ).applyQuaternion( q );
				cur[ o ] = rest[ r ] + v.x;
				cur[ o + 1 ] = rest[ r + 1 ] + v.y;
				cur[ o + 2 ] = rest[ r + 2 ] + v.z;

			}

		}

		this.markChanged();

	}

	/**
	 * Vertex-shader nodes: the displacement (meters) and the tangent change for one strand point.
	 * @param {Node} strandId uint, file order
	 * @param {Node} t float strand parameter 0..1
	 * @param {Node} p vec3 point in file meters
	 * @param {Node} tangent vec3 baked tangent (meters)
	 * @returns {{ delta: Node, dTangent: Node }} p' = p + delta, tangent' = tangent + dTangent
	 */
	deform( strandId, t, p, tangent ) {

		const GP = this.points, n = this.count * GP;
		const rest = storage( this.rest, 'vec4', n ).setName( 'guideRest' ).toReadOnly();
		const frame = storage( this.frame, 'vec4', n * 2 ).setName( 'guideFrames' ).toReadOnly();
		const word = storage( this.strands, 'uvec2', this.strandCount ).setName( 'strandGuides' ).toReadOnly().element( strandId );

		const ids = [ word.x.bitAnd( uint( 0xffff ) ), word.x.shiftRight( uint( 16 ) ), word.y.bitAnd( uint( 0xffff ) ) ];
		const w0 = word.y.shiftRight( uint( 16 ) ).bitAnd( uint( 255 ) ).toFloat().div( 255 );
		const w1 = word.y.shiftRight( uint( 24 ) ).toFloat().div( 255 );
		const weights = [ w0, w1, float( 1 ).sub( w0 ).sub( w1 ) ];

		// guide segment and position along it at this t
		const f = t.mul( GP - 1 );
		const segF = f.floor().min( GP - 2 );
		const frac = f.sub( segF );
		const seg = segF.toUint();
		// the rotation fades in over the first guide segment (roots stay on the scalp)
		const rootFade = smoothstep( 0, 1 / ( GP - 1 ), t );

		const rotate = ( q, v ) => v.add( cross( q.xyz, cross( q.xyz, v ).add( v.mul( q.w ) ) ).mul( 2 ) );

		let delta = vec3( 0 ), dTangent = vec3( 0 );
		for ( let k = 0; k < 3; k ++ ) {

			const i0 = ids[ k ].mul( uint( GP ) ).add( seg ), i1 = i0.add( uint( 1 ) );
			const r = mix( rest.element( i0 ).xyz, rest.element( i1 ).xyz, frac );
			const disp = mix( frame.element( i0.mul( uint( 2 ) ) ).xyz, frame.element( i1.mul( uint( 2 ) ) ).xyz, frac );
			const qa = frame.element( i0.mul( uint( 2 ) ).add( uint( 1 ) ) ), qb = frame.element( i1.mul( uint( 2 ) ).add( uint( 1 ) ) );
			// nlerp along the segment, then towards identity at the root (xyz scaled: exact 0 stays 0)
			const qm = mix( qa, qb, frac );
			const ql = qm.div( max( qm.length(), 1e-8 ) );
			const q = vec4( ql.xyz.mul( rootFade ), mix( float( 1 ), ql.w, rootFade ) );
			const qq = q.div( max( q.length(), 1e-8 ) );
			const off = p.sub( r );
			delta = delta.add( disp.add( rotate( qq, off ).sub( off ) ).mul( weights[ k ] ) );
			dTangent = dTangent.add( rotate( qq, tangent ).sub( tangent ).mul( weights[ k ] ) );

		}

		return { delta, dTangent };

	}

	/** Frees the GPU buffers (they belong to no geometry, so nothing else would). */
	dispose( renderer ) {

		const attributes = renderer?._attributes;
		if ( attributes ) for ( const a of [ this.rest, this.current, this.frame, this.strands, this.deformed?.pos, this.deformed?.tan, this.deformed?.previous ] ) if ( a ) attributes.delete( a );

	}

}
