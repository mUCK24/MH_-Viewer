import * as THREE from 'three/webgpu';

/**
 * Retargets a clip between two skeletons that share bone names and bone-local axis
 * conventions (e.g. two Unreal / MetaHuman exports), but may differ in:
 *  - the root/world frame (Z-up FBX vs Y-up glTF, conversion baked into the hip),
 *  - body proportions.
 *
 * Like Unreal's "Animation" retarget mode: rotations come from the source, bone
 * lengths (translations) stay the target's own; only the hip keeps its animated
 * translation, converted into the target frame and scaled by the hip-height ratio.
 */
export function retargetClip( srcRoot, clip, tgtRoot, { hip = 'pelvis', head = 'head', legL = 'thigh_l', legR = 'thigh_r', name = clip.name } = {} ) {

	const src = byName( srcRoot );
	const tgt = byName( tgtRoot );
	for ( const n of [ hip, head, legL, legR ] ) {

		if ( ! src[ n ] || ! tgt[ n ] ) throw new Error( `Retarget: bone "${n}" missing in ${src[ n ] ? 'character' : 'animation'}` );

	}

	srcRoot.updateMatrixWorld( true );
	tgtRoot.updateMatrixWorld( true );

	// Everything on the target side is measured relative to the character root, so its
	// placement / unit scale / turntable rotation don't leak into the clip.
	const tgtRootInv = tgtRoot.matrixWorld.clone().invert();
	const posIn = ( o, inv ) => o.getWorldPosition( new THREE.Vector3() ).applyMatrix4( inv ?? new THREE.Matrix4() );

	// Global frame conversion C (source world -> target root space) from body landmarks:
	// up = hip -> head, side = right leg -> left leg. Robust to small rest-pose differences.
	const basis = ( up, side ) => {

		const y = up.normalize();
		const x = side.sub( y.clone().multiplyScalar( side.dot( y ) ) ).normalize();
		const z = new THREE.Vector3().crossVectors( x, y );
		return new THREE.Matrix4().makeBasis( x, y, z );

	};

	const bS = basis( posIn( src[ head ] ).sub( posIn( src[ hip ] ) ), posIn( src[ legL ] ).sub( posIn( src[ legR ] ) ) );
	const bT = basis( posIn( tgt[ head ], tgtRootInv ).sub( posIn( tgt[ hip ], tgtRootInv ) ), posIn( tgt[ legL ], tgtRootInv ).sub( posIn( tgt[ legR ], tgtRootInv ) ) );
	const C = new THREE.Quaternion().setFromRotationMatrix( bT.multiply( bS.transpose() ) );

	// Hip lives in its parent's frame on both sides: K maps source-parent-local to target-parent-local.
	const worldQ = ( o ) => o.getWorldQuaternion( new THREE.Quaternion() );
	const tgtRootQInv = worldQ( tgtRoot ).invert();
	const qPt = tgtRootQInv.clone().multiply( worldQ( tgt[ hip ].parent ) );
	const qPs = worldQ( src[ hip ].parent );
	const K = qPt.clone().invert().multiply( C ).multiply( qPs );

	// Hip translation: rotate into the target parent frame, scale by hip-height ratio.
	const srcHipRest = src[ hip ].position.clone().applyQuaternion( K );
	const scale = tgt[ hip ].position.length() / Math.max( srcHipRest.length(), 1e-6 );

	const tracks = [];
	const q = new THREE.Quaternion(), v = new THREE.Vector3();

	for ( const track of clip.tracks ) {

		const [ bone, prop ] = splitTrack( track.name );
		if ( ! tgt[ bone ] || ! src[ bone ] ) continue;

		if ( prop === 'quaternion' ) {

			const values = track.values.slice();
			if ( bone === hip ) {

				for ( let i = 0; i < values.length; i += 4 ) {

					q.fromArray( values, i ).premultiply( K ).toArray( values, i );

				}

			}

			tracks.push( new THREE.QuaternionKeyframeTrack( `${bone}.quaternion`, track.times.slice(), values ) );

		} else if ( prop === 'position' && bone === hip ) {

			const values = track.values.slice();
			for ( let i = 0; i < values.length; i += 3 ) {

				v.fromArray( values, i ).applyQuaternion( K ).multiplyScalar( scale ).toArray( values, i );

			}

			tracks.push( new THREE.VectorKeyframeTrack( `${bone}.position`, track.times.slice(), values ) );

		}

	}

	const out = new THREE.AnimationClip( name, clip.duration, tracks );
	out.optimize();
	return out;

}

function byName( root ) {

	const map = {};
	root.traverse( ( o ) => {

		if ( ( o.isBone || o === root || o.children.length ) && ! map[ o.name ] ) map[ o.name ] = o;

	} );
	return map;

}

function splitTrack( name ) {

	const i = name.lastIndexOf( '.' );
	return [ name.slice( 0, i ).replace( /^.*[\/|]/, '' ), name.slice( i + 1 ) ];

}
