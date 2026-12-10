import * as THREE from 'three/webgpu';
import { NodeMaterial } from 'three/webgpu';
import {
	Fn, add, int, ivec2, mat3, mat4, attribute, reference, referenceBuffer, buffer, texture, textureSize,
	positionLocal, positionPrevious, normalLocal, tangentLocal, OnObjectUpdate
} from 'three/tsl';

/**
 * Skinning without the 4-bone-influence limit.
 *
 * three.js skins with `skinIndex` / `skinWeight` only (glTF JOINTS_0 / WEIGHTS_0); further sets
 * (JOINTS_1.., WEIGHTS_1..) are loaded as plain attributes and ignored, and GLTFLoader rescales the
 * first four weights to sum to 1. MetaHuman exports from Unreal carry up to 12 influences.
 *
 * `prepareMultiInfluence( mesh )` restores the original weights, renormalises across all sets and
 * packs the extra sets into two interleaved vertex buffers (all joints, all weights), so even 12
 * influences fit WebGPU's 8 vertex-buffer limit. `installMultiInfluenceSkinning()` patches
 * NodeMaterial.setupPosition so such meshes are skinned with every influence — position, normal,
 * tangent and the previous-frame position used for TRAA motion vectors.
 *
 * Meshes with up to four influences take the same path (their skinIndex / skinWeight), not three's
 * own skinning: its bone-matrix buffers are unnamed, so the WGSL carries a fresh node id
 * ("NodeBuffer_<id>") on every build. No two builds of a skinned mesh then shared a shader: each
 * render pass, every precompile and every character compiled its own. Named buffers keep the code
 * identical, so the compiled shaders are reused.
 */

const EXTRA = /^(joints|weights)_(\d+)$/;

/**
 * Returns the number of 4-influence sets the mesh really uses (1: its skinIndex / skinWeight are
 * enough). Rewrites the geometry's skin attributes in place.
 */
export function prepareMultiInfluence( mesh ) {

	const g = mesh.geometry;
	const sets = [];
	for ( let k = 1; g.attributes[ `joints_${k}` ] && g.attributes[ `weights_${k}` ]; k ++ ) sets.push( k );
	if ( ! sets.length || ! g.attributes.skinIndex || ! g.attributes.skinWeight ) return 1;

	const n = g.attributes.position.count;
	const N = sets.length + 1;
	const joints = [ g.attributes.skinIndex, ...sets.map( ( k ) => g.attributes[ `joints_${k}` ] ) ];
	const weights = [ g.attributes.skinWeight, ...sets.map( ( k ) => g.attributes[ `weights_${k}` ] ) ];

	// is anything beyond the first set non-zero?
	let used = 1;
	for ( let s = 1; s < N; s ++ ) {

		for ( let i = 0; i < n && used <= s; i ++ ) {

			const w = weights[ s ];
			if ( w.getX( i ) > 1e-5 || w.getY( i ) > 1e-5 || w.getZ( i ) > 1e-5 || w.getW( i ) > 1e-5 ) used = s + 1;

		}

	}

	for ( const name of Object.keys( g.attributes ) ) if ( EXTRA.test( name ) && Number( name.split( '_' )[ 1 ] ) >= used ) g.deleteAttribute( name );
	if ( used === 1 ) return 1;

	// Weights as authored: GLTFLoader scaled set 0 to sum to 1; its true sum is 1 - (other sets).
	// All sets go into one joints + one weights buffer for the GPU. skinIndex / skinWeight stay as
	// GLTFLoader left them (a normalised 4-influence approximation) for CPU-side helpers such as
	// bounds and getVertexPosition.
	const J = new Uint16Array( n * 4 * used );
	const W = new Float32Array( n * 4 * used );
	for ( let i = 0; i < n; i ++ ) {

		let rest = 0;
		for ( let s = 1; s < used; s ++ ) for ( let c = 0; c < 4; c ++ ) rest += weights[ s ].getComponent( i, c );
		const scale0 = Math.max( 0, 1 - rest );
		let sum = 0;
		for ( let s = 0; s < used; s ++ ) for ( let c = 0; c < 4; c ++ ) {

			const o = ( i * used + s ) * 4 + c;
			sum += W[ o ] = weights[ s ].getComponent( i, c ) * ( s === 0 ? scale0 : 1 );
			J[ o ] = joints[ s ].getComponent( i, c );

		}

		if ( sum > 0 ) for ( let k = 0; k < 4 * used; k ++ ) W[ i * 4 * used + k ] /= sum;

	}

	for ( const name of Object.keys( g.attributes ) ) if ( EXTRA.test( name ) ) g.deleteAttribute( name );
	const jb = new THREE.InterleavedBuffer( J, 4 * used );
	const wb = new THREE.InterleavedBuffer( W, 4 * used );
	for ( let s = 0; s < used; s ++ ) {

		g.setAttribute( `skinIndexN${s}`, new THREE.InterleavedBufferAttribute( jb, 4, s * 4 ) );
		g.setAttribute( `skinWeightN${s}`, new THREE.InterleavedBufferAttribute( wb, 4, s * 4 ) );

	}

	mesh.userData.skinSets = used;
	return used;

}

// ---- shader side ----------------------------------------------------------------------

function boneMatrixAccessor( builder, skeleton, data = null ) {

	const fits = skeleton.bones.length * 16 * 4 <= builder.getUniformBufferLimit();
	if ( data ) {

		// previous-frame matrices (our own copy)
		if ( fits ) return buffer( data, 'mat4', skeleton.bones.length ).setName( 'previousBoneMatrices' );
		if ( skeleton.boneTexture === null ) skeleton.computeBoneTexture();
		const { width, height } = skeleton.boneTexture.image;
		const tex = new THREE.DataTexture( data, width, height, THREE.RGBAFormat, THREE.FloatType );
		tex.needsUpdate = true;
		skeleton.userData = skeleton.userData ?? {};
		skeleton.userData.previousBoneTexture = tex;
		return textureMatrices( texture( tex ) );

	}

	if ( fits ) return referenceBuffer( 'skeleton.boneMatrices', 'mat4', skeleton.bones.length ).setName( 'boneMatrices' );
	if ( skeleton.boneTexture === null ) skeleton.computeBoneTexture();
	const tex = texture( skeleton.boneTexture );
	OnObjectUpdate( ( { object } ) => {

		if ( object.skeleton.boneTexture === null ) object.skeleton.computeBoneTexture();
		tex.value = object.skeleton.boneTexture;

	} );
	return textureMatrices( tex );

}

function textureMatrices( boneTexture ) {

	return {
		element: ( i ) => {

			const size = int( textureSize( boneTexture ).x ).toConst();
			const j = int( i ).mul( 4 ).toConst();
			const y = j.div( size ).toConst();
			const x = j.sub( y.mul( size ) ).toConst();
			return mat4(
				boneTexture.load( ivec2( x, y ) ),
				boneTexture.load( ivec2( x.add( 1 ), y ) ),
				boneTexture.load( ivec2( x.add( 2 ), y ) ),
				boneTexture.load( ivec2( x.add( 3 ), y ) )
			);

		}
	};

}

/** Σ weight · boneMatrix over every influence of every set. */
function skinMatrix( boneMatrices, sets ) {

	const terms = [];
	for ( const { index, weight } of sets ) {

		for ( const c of [ 'x', 'y', 'z', 'w' ] ) terms.push( weight[ c ].mul( boneMatrices.element( index[ c ] ) ) );

	}

	return add( ...terms );

}

// previous bone matrices per skeleton, independent of the order objects are updated in a frame
const _history = new WeakMap();

const skinningN = Fn( ( [ mesh ], builder ) => {

	const skeleton = mesh.skeleton;
	const count = mesh.userData.skinSets ?? 1;
	const sets = [];
	if ( count > 1 ) for ( let s = 0; s < count; s ++ ) sets.push( { index: attribute( `skinIndexN${s}`, 'uvec4' ), weight: attribute( `skinWeightN${s}`, 'vec4' ) } );
	else sets.push( { index: attribute( 'skinIndex', 'uvec4' ), weight: attribute( 'skinWeight', 'vec4' ) } );

	const bindMatrix = reference( 'bindMatrix', 'mat4' );
	const bindMatrixInverse = reference( 'bindMatrixInverse', 'mat4' );
	const bones = boneMatrixAccessor( builder, skeleton );

	let history = _history.get( skeleton );
	if ( ! history ) {

		skeleton.update();
		history = { frame: - 1, current: new Float32Array( skeleton.boneMatrices ), previous: new Float32Array( skeleton.boneMatrices ), node: null };
		_history.set( skeleton, history );

	}

	OnObjectUpdate( ( { object, frameId } ) => {

		const h = _history.get( object.skeleton );
		if ( h.frame === frameId ) return;
		h.frame = frameId;
		h.previous.set( h.current );
		object.skeleton.update();
		h.current.set( object.skeleton.boneMatrices );
		object.skeleton.userData?.previousBoneTexture && ( object.skeleton.userData.previousBoneTexture.needsUpdate = true );

	} );

	if ( builder.needsPreviousData() ) {

		history.node ??= boneMatrixAccessor( builder, skeleton, history.previous );
		const previous = bindMatrixInverse.mul( skinMatrix( history.node, sets ) ).mul( bindMatrix.mul( positionPrevious ) ).xyz;
		positionPrevious.assign( previous );

	}

	const M = skinMatrix( bones, sets ).toVar();
	positionLocal.assign( bindMatrixInverse.mul( M ).mul( bindMatrix.mul( positionLocal ) ).xyz );

	if ( builder.hasGeometryAttribute( 'normal' ) ) {

		const m3 = mat3( bindMatrixInverse.mul( M ).mul( bindMatrix ) );
		normalLocal.assign( m3.mul( normalLocal ) );
		if ( builder.hasGeometryAttribute( 'tangent' ) ) tangentLocal.assign( m3.mul( tangentLocal ) );

	}

}, 'void' );

let installed = false;

/**
 * Patches NodeMaterial.setupPosition once: every skinned mesh is skinned here instead of by three's
 * skinning (more than four influences, and stable shader code, see the top). Order matches three's (morph targets
 * first, then skinning); these meshes have no positionNode / displacement map of their own.
 * Also names three's morph-weight buffer, for the same stable shader code.
 */
export function installMultiInfluenceSkinning() {

	if ( installed ) return;
	installed = true;
	const setupPosition = NodeMaterial.prototype.setupPosition;
	NodeMaterial.prototype.setupPosition = function ( builder ) {

		const object = builder.object;
		if ( ! object.isSkinnedMesh ) return setupPosition.call( this, builder );

		object.isSkinnedMesh = false; // run morphs (and the rest) without three's skinning
		try {

			setupPosition.call( this, builder );

		} finally {

			object.isSkinnedMesh = true;

		}

		skinningN( object );
		return positionLocal;

	};

	// three's morph targets read their weights from an unnamed uniform array (Morph.js), which
	// became "NodeBuffer_<id>" too: the head, eyes, lashes, teeth and their shadow passes were new
	// shader code on every character load, so the driver compiled them all again
	const setupArray = THREE.UniformArrayNode.prototype.setup;
	THREE.UniformArrayNode.prototype.setup = function ( builder ) {

		if ( this.name === '' && this.array === builder.object?.morphTargetInfluences ) this.setName( 'morphTargetInfluences' );
		return setupArray.call( this, builder );

	};

}
