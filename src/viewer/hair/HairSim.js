import * as THREE from 'three/webgpu';
import {
	Fn, storage, instanceIndex, uint, float, vec3, vec4, uniform, uniformArray, cross, dot, max, min, mix, pow, clamp, floor, Loop, If
} from 'three/tsl';
import { MAX_COLLIDERS } from './HairColliders.js';

// segment length the bend stiffness applies to (m); shorter segments are stiffer, as short hairs
// are (and a soft 0.3 mm segment can't hold against gravity moving it 0.7 mm per step)
const BEND_REFERENCE = 0.002;

/**
 * Guide strand solver (claude/GROOM_SIM_PLAN.md, phase 3): position-based dynamics on the GPU, one
 * thread per guide (16 points), every sub-step and iteration inside the thread (Gauss-Seidel along
 * the strand, no sync between threads until collisions need it).
 *
 * Space: the character's space in meters ("sim space": the root's world transform with the unit
 * scale taken out), so the turntable spinning the root doesn't fling the hair, while the head's
 * animated motion inside the character does. The head's transform from the groom's file space
 * (bind pose) into sim space is T; at the bind pose T is the identity.
 *
 * Per frame (step): the frame's dt is split into sub-steps of at most 1/(60 × substeps) s, so the
 * solver always ends at the frame's own time (a fixed step + display interpolation would let the
 * pinned roots trail the head by up to a step). Per sub-step: roots pinned to the head (T
 * interpolated across the frame), air drag + gravity, then `iterations` × root to tip (bend towards
 * the rest shape in the head's frame, then follow-the-leader stretch: the child point goes back to
 * the rest length, the parent never moves; Müller et al. 2012, "Fast simulation of inextensible
 * hair and fur"), velocities from the moved positions, damped against the parent point. Two things
 * that kept strands swinging forever at rest: splitting the stretch fix between both points, and
 * Müller's FTL velocity term (taking the child's stretch fix out of the parent's velocity turns
 * the child's weight into a constant push, so upright strands never settle). Stiffnesses are per
 * sub-step (converted per iteration), so the iteration count changes precision, not stiffness;
 * bend stiffness is for a 2 mm segment and grows for shorter ones.
 *
 * Gravity is counted from the groomed shape: a groom is authored as hair already hanging under
 * gravity, so with `keepShape` 1 the solver takes off the gravity the groom was made under (world
 * down at the bind pose, turned with the head). An upright head then holds the groom exactly and
 * only the change (head tilts) and inertia move the hair; 0 = plain gravity (the groom sags).
 *
 * Collision (phase 4, HairColliders.js): body capsules moved from last frame's pose to this one
 * across the sub-steps, and the head's distance field (file space, so it turns with the head). After
 * every constraint pass each point is pushed out of both (along the field's gradient for the head,
 * never deeper than the point was at rest), and at the end of the sub-step friction takes off part
 * of its sliding along the surface it touches.
 *
 * Results: positions back in file space (T⁻¹) into HairGuides.current, plus the guide frames
 * (displacement + rotation per guide point) that HairGuides' deform pass reads.
 */

export const SIM_DEFAULTS = {
	substeps: 2, // minimum sub-steps per 60 Hz frame
	iterations: 4,
	gravity: 9.8, // m/s²
	keepShape: 1, // 1: the groomed shape is the rest state under gravity, 0: gravity on top of it
	drag: 0.1, // air drag: velocity lost per 1/60 s
	stretch: 1, // 1 = inextensible
	bendRoot: 0.9,
	bendTip: 0.3,
	damping: 0.1, // velocity relative to the parent point lost per 1/60 s
	motionScale: 1, // 0: hair follows the head rigidly, 1: full inertia
	collision: true,
	thickness: 0.002, // m kept between guide points and the body (capsules grow up to the groom's rest pose)
	friction: 0.5, // Coulomb coefficient: sliding stops while under friction × the push-out depth
	resetDistance: 0.5 // m: a jump of the head further than this restarts the sim
};

const _off = new THREE.Vector4( 0, 0, 0, - 1 );
const _s = new THREE.Vector3(), _p = new THREE.Vector3(), _q = new THREE.Quaternion();

export class HairSim {

	/**
	 * @param {import('./HairGuides.js').HairGuides} guides
	 * @param {{ sdf: object | null }} [colliders] HairColliders.fitColliders result (the head field is baked into the pass)
	 */
	constructor( guides, colliders = null ) {

		this.guides = guides;
		this.field = colliders?.sdf ?? null;
		if ( this.field ) {

			this.fieldData = new THREE.StorageBufferAttribute( this.field.data, 1 );
			this.fieldRest = new THREE.StorageBufferAttribute( this.field.rest, 1 );

		}

		this.params = { ...SIM_DEFAULTS };
		const G = guides.count, GP = guides.points, n = G * GP;
		this.x = new THREE.StorageBufferAttribute( new Float32Array( n * 4 ), 4 );
		this.v = new THREE.StorageBufferAttribute( new Float32Array( n * 4 ), 4 );

		this.u = {
			p0: uniform( new THREE.Vector3() ), q0: uniform( new THREE.Vector4( 0, 0, 0, 1 ) ),
			p1: uniform( new THREE.Vector3() ), q1: uniform( new THREE.Vector4( 0, 0, 0, 1 ) ),
			gravity: uniform( new THREE.Vector3( 0, - 9.8, 0 ) ),
			groomGravity: uniform( new THREE.Vector3() ), // the gravity the groom holds, in file space
			dt: uniform( 1 / 120 ), substeps: uniform( 0, 'uint' ), iterations: uniform( 4, 'uint' ),
			dragKeep: uniform( 1 ), dampMix: uniform( 0 ), motionKeep: uniform( 0 ),
			stretch: uniform( 1 ), bendRoot: uniform( 0.9 ), bendTip: uniform( 0.3 ),
			friction: uniform( 0.2 ), thickness: uniform( 0.002 ),
			reset: uniform( 1, 'uint' )
		};
		// capsules, 2 vec4 each (a.xyz + radius, b.xyz); radius < 0 = off. Last frame / this frame.
		this.colliders0 = Array.from( { length: MAX_COLLIDERS * 2 }, () => new THREE.Vector4( 0, 0, 0, - 1 ) );
		this.colliders1 = Array.from( { length: MAX_COLLIDERS * 2 }, () => new THREE.Vector4( 0, 0, 0, - 1 ) );
		this.u.col0 = uniformArray( this.colliders0, 'vec4' );
		this.u.col1 = uniformArray( this.colliders1, 'vec4' );

		this._pass = this._build();
		this._T0 = null; // last frame's head transform { p, q }
		this.needsReset = true;
		this.steps = 0; // sub-steps run in the last frame (stats)

	}

	_build() {

		const { guides, u } = this;
		const GP = guides.points, n = guides.count * GP;
		const rest = storage( guides.rest, 'vec4', n ).setName( 'simRest' ).toReadOnly();
		const X = storage( this.x, 'vec4', n ).setName( 'simX' );
		const V = storage( this.v, 'vec4', n ).setName( 'simV' );
		const current = storage( guides.current, 'vec4', n ).setName( 'simCurrent' );

		// head field: trilinear sample in file space (m), 1e3 outside the grid
		let sampleField = null, fieldRest = null;
		if ( this.field ) {

			const F = this.field, [ nx, ny, nz ] = F.dims;
			const data = storage( this.fieldData, 'float', F.data.length ).setName( 'headField' ).toReadOnly();
			fieldRest = storage( this.fieldRest, 'float', n ).setName( 'headFieldRest' ).toReadOnly();
			sampleField = Fn( ( [ pf ] ) => {

				const g = pf.sub( vec3( ...F.min ) ).div( F.cell ).toVar();
				const out = float( 1e3 ).toVar();
				const inside = g.x.greaterThanEqual( 0 ).and( g.y.greaterThanEqual( 0 ) ).and( g.z.greaterThanEqual( 0 ) )
					.and( g.x.lessThanEqual( nx - 1 ) ).and( g.y.lessThanEqual( ny - 1 ) ).and( g.z.lessThanEqual( nz - 1 ) );
				If( inside, () => {

					const i = min( floor( g ), vec3( nx - 2, ny - 2, nz - 2 ) );
					const fr = g.sub( i );
					const c = uint( i.x ).add( uint( nx ).mul( uint( i.y ).add( uint( ny ).mul( uint( i.z ) ) ) ) ).toVar();
					const at = ( o ) => data.element( c.add( uint( o ) ) );
					const sx = nx * ny;
					const x00 = mix( at( 0 ), at( 1 ), fr.x ), x10 = mix( at( nx ), at( nx + 1 ), fr.x );
					const x01 = mix( at( sx ), at( sx + 1 ), fr.x ), x11 = mix( at( sx + nx ), at( sx + nx + 1 ), fr.x );
					out.assign( mix( mix( x00, x10, fr.y ), mix( x01, x11, fr.y ), fr.z ) );

				} );
				return out;

			} ).setLayout( { name: 'hairHeadField', type: 'float', inputs: [ { name: 'pf', type: 'vec3' } ] } );

		}
		const frame = storage( guides.frame, 'vec4', n * 2 ).setName( 'simFrames' );

		// q v q* (q unit)
		const rotate = ( q, v ) => v.add( cross( q.xyz, cross( q.xyz, v ).add( v.mul( q.w ) ) ).mul( 2 ) );
		const conj = ( q ) => vec4( q.xyz.negate(), q.w );
		const qmul = ( a, b ) => vec4( b.xyz.mul( a.w ).add( a.xyz.mul( b.w ) ).add( cross( a.xyz, b.xyz ) ), a.w.mul( b.w ).sub( dot( a.xyz, b.xyz ) ) );
		const nlerp = ( a, b, t ) => {

			const m = mix( a, b, t );
			return m.div( max( m.length(), 1e-8 ) );

		};

		return Fn( () => {

			const base = instanceIndex.mul( uint( GP ) );
			const r = [], L = [], x = [], v = [], prev = [], touch = [];
			for ( let k = 0; k < GP; k ++ ) {

				r.push( rest.element( base.add( uint( k ) ) ).xyz.toVar( `r${k}` ) );
				x.push( X.element( base.add( uint( k ) ) ).xyz.toVar( `x${k}` ) );
				v.push( V.element( base.add( uint( k ) ) ).xyz.toVar( `v${k}` ) );
				prev.push( vec3( 0 ).toVar( `o${k}` ) );
				touch.push( vec3( 0 ).toVar( `n${k}` ) ); // collision pushes this sub-step (normal × depth), 0 = none

			}

			const kBend = [];
			for ( let k = 0; k < GP - 1; k ++ ) {

				L.push( r[ k + 1 ].sub( r[ k ] ).length().toVar( `L${k}` ) );
				// per sub-step stiffness for this segment's length, then per iteration
				const ks = mix( u.bendRoot, u.bendTip, k / ( GP - 2 ) );
				const e = min( float( BEND_REFERENCE ).div( max( L[ k ], 1e-6 ).mul( u.iterations.toFloat() ) ), 64 );
				kBend.push( float( 1 ).sub( pow( float( 1 ).sub( ks ), e ) ).toVar( `kb${k}` ) );

			}

			If( u.reset.equal( uint( 1 ) ), () => {

				// groomed shape on the head as it is now, at rest
				for ( let k = 0; k < GP; k ++ ) {

					x[ k ].assign( u.p1.add( rotate( u.q1, r[ k ] ) ) );
					v[ k ].assign( vec3( 0 ) );

				}

			} ).Else( () => {

				// Motion scale: carry (1 - scale) of the head's frame-to-frame motion along rigidly
				const dq = nlerp( vec4( 0, 0, 0, 1 ), qmul( u.q1, conj( u.q0 ) ), u.motionKeep );
				for ( let k = 0; k < GP; k ++ ) {

					const carried = u.p1.add( rotate( u.q1, rotate( conj( u.q0 ), x[ k ].sub( u.p0 ) ) ) );
					x[ k ].assign( mix( x[ k ], carried, u.motionKeep ) );
					v[ k ].assign( rotate( dq, v[ k ] ) );

				}

			} );

			const steps = u.substeps.toFloat();
			Loop( { start: uint( 0 ), end: u.substeps, type: 'uint', condition: '<', name: 'step' }, ( { step } ) => {

				const f = step.toFloat().add( 1 ).div( max( steps, 1 ) );
				const p = mix( u.p0, u.p1, f ).toVar( 'pHead' );
				const q = nlerp( u.q0, u.q1, f ).toVar( 'qHead' );
				const dt = u.dt;
				const gravity = u.gravity.sub( rotate( q, u.groomGravity ) ).toVar( 'gravityNet' );

				// colliders at this sub-step's time
				const caps = [];
				for ( let c = 0; c < MAX_COLLIDERS; c ++ ) {

					const A = mix( u.col0.element( c * 2 ), u.col1.element( c * 2 ), f ).toVar( `ca${c}` );
					const B = mix( u.col0.element( c * 2 + 1 ), u.col1.element( c * 2 + 1 ), f ).xyz.toVar( `cb${c}` );
					caps.push( { a: A.xyz, r: u.col1.element( c * 2 ).w, b: B } );

				}

				// head field: a point may not go deeper than the thickness, nor than it was at rest. Points
				// already over 1 mm inside at rest (under an ear, in a crease: where the field is least
				// reliable) are left out; pushing them along its gradient kept them jittering.
				const collideHead = sampleField ? ( k ) => {

					const pf = rotate( conj( q ), x[ k ].sub( p ) ).toVar();
					const d = sampleField( pf );
					const rest = fieldRest.element( base.add( uint( k ) ) );
					const target = rest.lessThan( - 0.001 ).select( float( - 1e3 ), min( u.thickness, rest.sub( 0.0005 ) ) );
					If( d.lessThan( target ), () => {

						const h = this.field.cell * 0.5;
						const grad = vec3(
							sampleField( pf.add( vec3( h, 0, 0 ) ) ).sub( sampleField( pf.sub( vec3( h, 0, 0 ) ) ) ),
							sampleField( pf.add( vec3( 0, h, 0 ) ) ).sub( sampleField( pf.sub( vec3( 0, h, 0 ) ) ) ),
							sampleField( pf.add( vec3( 0, 0, h ) ) ).sub( sampleField( pf.sub( vec3( 0, 0, h ) ) ) )
						);
						const push = rotate( q, grad.div( max( grad.length(), 1e-8 ) ) ).mul( target.sub( d ) );
						x[ k ].addAssign( push );
						touch[ k ].addAssign( push );

					} );

				} : () => {};

				// body first, head last: a point squeezed between them (hair below the jaw on a shoulder)
				// ends outside the head
				const collide = ( k ) => {

					for ( const cap of caps ) {

						const ab = cap.b.sub( cap.a );
						const t = clamp( dot( x[ k ].sub( cap.a ), ab ).div( max( dot( ab, ab ), 1e-12 ) ), 0, 1 );
						const cp = cap.a.add( ab.mul( t ) );
						const d = x[ k ].sub( cp );
						const len = d.length();
						If( len.lessThan( cap.r ), () => {

							const push = d.div( max( len, 1e-7 ) ).mul( cap.r.sub( len ) );
							x[ k ].addAssign( push );
							touch[ k ].addAssign( push );

						} );

					}

					collideHead( k );

				};

				// root: pinned to the head
				const root = p.add( rotate( q, r[ 0 ] ) );
				v[ 0 ].assign( root.sub( x[ 0 ] ).div( dt ) );
				x[ 0 ].assign( root );

				// predict
				for ( let k = 1; k < GP; k ++ ) {

					prev[ k ].assign( x[ k ] );
					touch[ k ].assign( vec3( 0 ) );
					v[ k ].assign( v[ k ].mul( u.dragKeep ).add( gravity.mul( dt ) ) );
					x[ k ].assign( x[ k ].add( v[ k ].mul( dt ) ) );

				}

				// constraints, root to tip
				Loop( { start: uint( 0 ), end: u.iterations, type: 'uint', condition: '<', name: 'iter' }, () => {

					for ( let k = 0; k < GP - 1; k ++ ) {

						// bend: towards the groomed segment, turned with the head
						const target = x[ k ].add( rotate( q, r[ k + 1 ].sub( r[ k ] ) ) );
						x[ k + 1 ].addAssign( target.sub( x[ k + 1 ] ).mul( kBend[ k ] ) );

						// stretch, follow the leader: the child back to the rest length
						const d = x[ k + 1 ].sub( x[ k ] );
						x[ k + 1 ].addAssign( d.mul( L[ k ].div( max( d.length(), 1e-7 ) ).sub( 1 ) ).mul( u.stretch ) );
						collide( k + 1 );

					}

				} );

				// friction (Macklin et al. 2014, position based): sliding under friction × push depth
				// stops (static), more is cut by that much (kinetic). Contact without it kept tips
				// lying on the skin creeping.
				for ( let k = 1; k < GP; k ++ ) {

					const depth = touch[ k ].length();
					const n = touch[ k ].div( max( depth, 1e-9 ) );
					const dx = x[ k ].sub( prev[ k ] );
					const slide = dx.sub( n.mul( dot( dx, n ) ) );
					const len = slide.length();
					const keep = max( float( 0 ), float( 1 ).sub( u.friction.mul( depth ).div( max( len, 1e-9 ) ) ) );
					x[ k ].subAssign( slide.mul( float( 1 ).sub( keep ) ).mul( depth.greaterThan( 0 ).select( float( 1 ), float( 0 ) ) ) );

				}

				// velocities, damped against the parent point
				for ( let k = 1; k < GP; k ++ ) {

					const vk = x[ k ].sub( prev[ k ] ).div( dt );
					v[ k ].assign( mix( vk, v[ k - 1 ], u.dampMix ) );

				}

			} );

			// write back: state, then the pose in file space and its guide frames
			const fileX = [];
			for ( let k = 0; k < GP; k ++ ) {

				const i = base.add( uint( k ) );
				X.element( i ).assign( vec4( x[ k ], 0 ) );
				V.element( i ).assign( vec4( v[ k ], 0 ) );
				const fx = rotate( conj( u.q1 ), x[ k ].sub( u.p1 ) ).toVar( `f${k}` );
				fileX.push( fx );
				current.element( i ).assign( vec4( fx, 0 ) );

			}

			for ( let k = 0; k < GP; k ++ ) {

				const a = Math.max( k - 1, 0 ), b = Math.min( k + 1, GP - 1 );
				const tr = r[ b ].sub( r[ a ] ).normalize();
				const tc = fileX[ b ].sub( fileX[ a ] ).normalize();
				const qr = vec4( cross( tr, tc ), dot( tr, tc ).add( 1 ) );
				const i = base.add( uint( k ) );
				frame.element( i.mul( uint( 2 ) ) ).assign( vec4( fileX[ k ].sub( r[ k ] ), 0 ) );
				frame.element( i.mul( uint( 2 ) ).add( uint( 1 ) ) ).assign( qr.div( max( qr.length(), 1e-8 ) ) );

			}

		} )().compute( guides.count ).setName( 'hairSim' );

	}

	reset() {

		this.needsReset = true;

	}

	/**
	 * Advances the guides by `dt` seconds.
	 * @param {THREE.Renderer} renderer
	 * @param {number} dt frame time (s), already clamped by the viewer
	 * @param {THREE.Matrix4} T head transform: groom file space -> sim space (meters, rigid)
	 * @param {THREE.Vector3} gravityDir world down in sim space (unit)
	 * @param {THREE.Vector3} groomDown world down in the groom's file space at the bind pose (unit)
	 * @param {THREE.Vector4[]} [colliders] this frame's capsules (HairColliders.colliderUniforms)
	 */
	step( renderer, dt, T, gravityDir, groomDown, colliders = null ) {

		const P = this.params, u = this.u;
		T.decompose( _p, _q, _s );
		if ( this._T0 && _q.dot( this._T0.q ) < 0 ) _q.set( - _q.x, - _q.y, - _q.z, - _q.w ); // shortest path

		let reset = this.needsReset || ! this._T0;
		if ( this._T0 && _p.distanceTo( this._T0.p ) > P.resetDistance ) reset = true;
		const T0 = reset ? { p: _p.clone(), q: _q.clone() } : this._T0;

		// nothing to advance (paused, or a repeated timestamp): keep the pose
		if ( ! reset && dt <= 0 ) {

			this.steps = 0;
			return false;

		}

		const minSub = Math.max( 1, Math.round( P.substeps ) );
		const n = reset ? 0 : Math.max( minSub, Math.ceil( dt * 60 * minSub - 1e-6 ) );
		const h = n ? dt / n : 1 / ( 60 * minSub );
		const per60 = h * 60;

		u.p0.value.copy( T0.p ); u.q0.value.set( T0.q.x, T0.q.y, T0.q.z, T0.q.w );
		u.p1.value.copy( _p ); u.q1.value.set( _q.x, _q.y, _q.z, _q.w );
		u.gravity.value.copy( gravityDir ).multiplyScalar( P.gravity );
		u.groomGravity.value.copy( groomDown ).multiplyScalar( P.gravity * Math.min( 1, Math.max( 0, P.keepShape ) ) );
		u.dt.value = h;
		u.substeps.value = n;
		u.iterations.value = Math.max( 1, Math.round( P.iterations ) );
		u.dragKeep.value = Math.pow( 1 - Math.min( 0.999, P.drag ), per60 );
		u.dampMix.value = 1 - Math.pow( 1 - Math.min( 0.999, P.damping ), per60 );
		u.motionKeep.value = 1 - Math.min( 1, Math.max( 0, P.motionScale ) );
		// stiffness per sub-step -> per iteration (same result whatever the iteration count)
		const perIter = ( k ) => 1 - Math.pow( 1 - Math.min( 1, Math.max( 0, k ) ), 1 / u.iterations.value );
		u.stretch.value = perIter( P.stretch );
		u.bendRoot.value = Math.min( 0.9999, Math.max( 0, P.bendRoot ) ); // per sub-step; the shader converts
		u.bendTip.value = Math.min( 0.9999, Math.max( 0, P.bendTip ) );
		u.friction.value = Math.min( 1, Math.max( 0, P.friction ) );
		u.thickness.value = P.collision ? P.thickness : - 1e3;
		for ( let c = 0; c < MAX_COLLIDERS; c ++ ) {

			// last frame's capsule -> colliders0 (this frame's on a reset or when the capsule turns on)
			const fresh = reset || this.colliders1[ c * 2 ].w < 0;
			for ( let j = c * 2; j < c * 2 + 2; j ++ ) {

				const next = colliders?.[ j ] ?? _off;
				this.colliders0[ j ].copy( fresh ? next : this.colliders1[ j ] );
				this.colliders1[ j ].copy( next );

			}

		}

		u.reset.value = reset ? 1 : 0;

		renderer.compute( this._pass );
		this._T0 = { p: _p.clone(), q: _q.clone() };
		this.needsReset = false;
		this.steps = n;
		return true;

	}

	dispose( renderer ) {

		const attributes = renderer?._attributes;
		if ( attributes ) for ( const a of [ this.x, this.v, this.fieldData, this.fieldRest ] ) if ( a ) attributes.delete( a );

	}

}
