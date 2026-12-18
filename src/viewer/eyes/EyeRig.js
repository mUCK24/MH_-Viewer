import * as THREE from 'three/webgpu';
import { analyseEyes, analyseMorphs, buildEyeGeometry } from './EyeGeometry.js';
import { TearLine } from './TearLine.js';

/**
 * Swaps a MetaHuman's eye meshes for generated ones (EyeGeometry.js) that turn like real eyeballs.
 *
 * Each eyeball gets a bone of its own under the bone the original is skinned to (the head), placed at
 * the point it turns around; update() poses those bones from the face's gaze morph weights. Position,
 * normals, tangents and TRAA's motion vectors then all come from the normal skinning path.
 */
export class EyeRig {

	constructor() {

		this.eyes = []; // { mesh, bones: [ { bone, bind, pivot } ], moves, pupil }
		this.bones = []; // of every eyeball, with their bind matrices: one skeleton for all (see replace)
		this.inverses = [];
		this.tearLine = null; // the lids' margins, where the head is the one they were bound to (addLids)

	}

	/**
	 * Replaces `mesh` (a skinned eye mesh) in the scene. Returns the new mesh, or null when it can't be
	 * replaced (not skinned, doesn't look like eyeballs): the caller keeps the original.
	 */
	replace( mesh ) {

		if ( ! mesh.isSkinnedMesh ) return null;
		const g = mesh.geometry;
		const eyes = analyseEyes( g );
		if ( ! eyes ) return null;
		const { pivots, moves } = analyseMorphs( mesh, eyes );
		const geometry = buildEyeGeometry( eyes );

		const n = geometry.attributes.position.count, side = geometry.attributes.eyeIndex;
		const skinIndex = new Uint16Array( n * 4 ), skinWeight = new Float32Array( n * 4 );
		for ( let i = 0; i < n; i ++ ) {

			skinIndex[ i * 4 ] = this.bones.length + side.getX( i );
			skinWeight[ i * 4 ] = 1;

		}

		geometry.setAttribute( 'skinIndex', new THREE.BufferAttribute( skinIndex, 4 ) );
		geometry.setAttribute( 'skinWeight', new THREE.BufferAttribute( skinWeight, 4 ) );

		const bones = eyes.map( ( eye, e ) => {

			const k = dominantBone( g, eye.ids );
			const parent = mesh.skeleton.bones[ k ];
			// geometry space -> the parent bone, in the bind pose
			const bind = mesh.skeleton.boneInverses[ k ].clone().multiply( mesh.bindMatrix );
			const bone = new THREE.Bone();
			bone.name = `viewerEye${ this.bones.length + e }`;
			bone.matrixAutoUpdate = false;
			parent.add( bone );
			return { eye, bone, bind, pivot: pivots[ e ], matrix: new THREE.Matrix4() };

		} );

		const eye = { mesh: null, bones, moves, pupil: new THREE.Vector2( 1, 1 ) };
		for ( const b of bones ) pose( b, _identity, _zero );

		this.inverses.push( ...bones.map( ( b ) => b.bind.clone().multiply( _m.makeTranslation( b.pivot ) ).invert().multiply( b.bind ).multiply( mesh.bindMatrixInverse ) ) );
		this.bones.push( ...bones.map( ( b ) => b.bone ) );
		// two eye meshes share their compiled shader, and with it the skeleton whose previous matrices the
		// skinning reads (MultiInfluenceSkinning.js), so they have to share the skeleton too
		const skeleton = new THREE.Skeleton( this.bones.slice(), this.inverses.slice() );
		for ( const other of this.eyes ) other.mesh.skeleton = skeleton;
		const out = new THREE.SkinnedMesh( geometry, mesh.material );
		out.name = mesh.name;
		out.bindMode = mesh.bindMode;
		out.position.copy( mesh.position );
		out.quaternion.copy( mesh.quaternion );
		out.scale.copy( mesh.scale );
		out.bind( skeleton, mesh.bindMatrix.clone() );
		out.userData = { ...mesh.userData, skinSets: 1, eyePupil: eye.pupil, eyeFirst: this.bones.length - bones.length };
		out.castShadow = mesh.castShadow;
		out.receiveShadow = mesh.receiveShadow;
		out.frustumCulled = false;
		eye.mesh = out;

		mesh.parent.add( out );
		mesh.removeFromParent();
		g.dispose();
		out.updateMatrixWorld( true );
		for ( const b of bones ) b.bone.parent.updateMatrixWorld( true );
		this.eyes.push( eye );
		return out;

	}

	/**
	 * Adds the tear line and the lids' shading to the replaced eyeballs. False when the head has another
	 * layout than the one they were bound to: the file's own occlusion shell then shades the eyes.
	 */
	addLids( root ) {

		const head = this.bones.length === 2 && TearLine.findHead( root );
		if ( ! head ) return false;
		this.tearLine = new TearLine( head, this.eyes.flatMap( ( e ) => e.bones ) );
		this.update( head );
		return true;

	}

	dispose() {

		this.tearLine?.dispose();

	}

	/** Poses the eyeballs from the face's morph weights (a mesh with the character's morph dictionary). */
	update( source ) {

		const weights = source?.morphTargetInfluences, dict = source?.morphTargetDictionary;
		for ( const eye of this.eyes ) {

			eye.pupil.set( 1, 1 );
			eye.bones.forEach( ( b, e ) => {

				_turn.set( 0, 0, 0 );
				_shift.set( 0, 0, 0 );
				if ( weights ) for ( const move of eye.moves ) {

					const w = weights[ dict[ move.name ] ];
					if ( ! w ) continue;
					const turn = move.turns[ e ];
					if ( turn ) {

						_turn.addScaledVector( turn.rotation, w );
						_shift.addScaledVector( turn.shift, w );

					}

					const p = eye.pupil.getComponent( e );
					eye.pupil.setComponent( e, p * ( 1 + w * ( move.pupil[ e ] - 1 ) ) );

				}

				const angle = _turn.length();
				if ( angle > 1e-6 ) _q.setFromAxisAngle( _turn.divideScalar( angle ), angle );
				else _q.identity();
				pose( b, _q, _shift );

			} );

		}

		this.tearLine?.update( this.eyes.flatMap( ( e ) => e.bones.map( ( b ) => b.matrix ) ) );

	}

}

const _identity = new THREE.Quaternion(), _zero = new THREE.Vector3();
const _q = new THREE.Quaternion(), _turn = new THREE.Vector3(), _shift = new THREE.Vector3(), _at = new THREE.Vector3();
const _m = new THREE.Matrix4(), _one = new THREE.Vector3( 1, 1, 1 );

/** The bone's matrix under its parent: the eyeball turned by `q` around its pivot, then shifted. */
function pose( { bone, bind, pivot, matrix }, q, shift ) {

	_m.compose( _at.copy( pivot ).add( shift ), q, _one );
	bone.matrix.copy( bind ).multiply( _m );
	matrix.copy( _m ).multiply( _m.makeTranslation( _at.copy( pivot ).negate() ) ); // the same in geometry space
	bone.matrixWorldNeedsUpdate = true;

}

function dominantBone( geometry, ids ) {

	const { skinIndex, skinWeight } = geometry.attributes;
	const sum = new Map();
	for ( const i of ids ) for ( let c = 0; c < 4; c ++ ) {

		const k = skinIndex.getComponent( i, c );
		sum.set( k, ( sum.get( k ) ?? 0 ) + skinWeight.getComponent( i, c ) );

	}

	return [ ...sum ].reduce( ( a, b ) => b[ 1 ] > a[ 1 ] ? b : a )[ 0 ];

}
