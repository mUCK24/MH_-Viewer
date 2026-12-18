#!/usr/bin/env node
/**
 * Converts a body-animation FBX (e.g. scripts/ue_export_anim_fbx.py's MetaHuman idle) into a compact
 * .glb the viewer loads in a fraction of the time: three's FBXLoader took seconds to parse a 24 MB
 * idle, the browser's main thread blocked meanwhile.
 *
 *   node scripts/fbx2glb.mjs <in.fbx> <out.glb> [--hip pelvis]
 *
 * Keeps only what the viewer's retarget (src/viewer/Retarget.js) reads: the skeleton in its rest
 * pose, every bone's rotation track and the hip's translation track (scale and other translation
 * tracks are dropped: a root-motion clip such as a walk plays in place), with repeated keys removed
 * (AnimationClip.optimize) and the extra last frame of Unreal's FBX export trimmed. The bones are written as
 * a glTF skin (on a one-triangle stand-in mesh), so the loader rebuilds them as bones, leaf bones
 * included.
 */
import fs from 'fs';
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const [ input, output, ...rest ] = process.argv.slice( 2 );
if ( ! input || ! output ) {

	console.error( 'usage: node scripts/fbx2glb.mjs <in.fbx> <out.glb> [--hip pelvis]' );
	process.exit( 1 );

}

const hip = rest.includes( '--hip' ) ? rest[ rest.indexOf( '--hip' ) + 1 ] : 'pelvis';

// GLTFExporter writes a .glb through the browser's FileReader
globalThis.FileReader ??= class {

	readAsArrayBuffer( blob ) {

		blob.arrayBuffer().then( ( buffer ) => {

			this.result = buffer;
			this.onloadend?.();

		} );

	}

};

const file = fs.readFileSync( input );
const root = new FBXLoader().parse( file.buffer.slice( file.byteOffset, file.byteOffset + file.byteLength ), '' );
const clip = root.animations[ 0 ];
if ( ! clip ) throw new Error( `${input}: no animation` );

const bones = [];
root.traverse( ( o ) => o.isBone && bones.push( o ) );
if ( ! bones.some( ( b ) => b.name === hip ) ) throw new Error( `${input}: no hip bone "${hip}" (--hip)` );

const before = clip.tracks.length;
const tracks = clip.tracks.filter( ( t ) => t.name.endsWith( '.quaternion' ) || t.name === `${hip}.position` );

// Unreal's FBX export appends one key, a copy of the last frame (a 4.1 s, 123-frame loop comes out
// 4.133 s): looped, the pose holds for two frames at the seam, a visible hitch in a walk. Drop it.
let duration = clip.duration;
const last = ( t ) => t.times[ t.times.length - 1 ];
const end = Math.max( ...tracks.map( last ) );
const repeated = tracks.every( ( t ) => {

	const n = t.times.length, size = t.getValueSize();
	if ( n < 2 || last( t ) < end - 1e-4 ) return true;
	for ( let i = 0; i < size; i ++ ) if ( Math.abs( t.values[ ( n - 1 ) * size + i ] - t.values[ ( n - 2 ) * size + i ] ) > 1e-4 ) return false;
	return true;

} );
if ( repeated ) {

	duration = Math.max( ...tracks.map( ( t ) => t.times.length > 1 && last( t ) >= end - 1e-4 ? t.times[ t.times.length - 2 ] : 0 ) );
	for ( const t of tracks ) t.trim( 0, duration + 1e-6 );

}

const out = new THREE.AnimationClip( clip.name || 'Animation', duration, tracks );
out.optimize();

// a skin, so the bones come back as bones (an unskinned node with no children loads as a plain node)
const geometry = new THREE.BufferGeometry();
geometry.setAttribute( 'position', new THREE.Float32BufferAttribute( [ 0, 0, 0, 0, 0, 0, 0, 0, 0 ], 3 ) );
geometry.setAttribute( 'skinIndex', new THREE.Uint16BufferAttribute( new Array( 12 ).fill( 0 ), 4 ) );
geometry.setAttribute( 'skinWeight', new THREE.Float32BufferAttribute( [ 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0 ], 4 ) );
const stand = new THREE.SkinnedMesh( geometry, new THREE.MeshBasicMaterial() );
stand.name = 'SkeletonHolder';
root.add( stand );
root.updateMatrixWorld( true );
stand.bind( new THREE.Skeleton( bones ) );

const glb = await new GLTFExporter().parseAsync( root, { binary: true, animations: [ out ], onlyVisible: false } );
fs.writeFileSync( output, Buffer.from( glb ) );

const keys = out.tracks.reduce( ( n, t ) => n + t.times.length, 0 );
console.log( `${output}: ${bones.length} bones, ${out.tracks.length} of ${before} tracks, ${keys} keys, ${out.duration.toFixed( 2 )} s, ${( fs.statSync( output ).size / 1048576 ).toFixed( 1 )} MB (was ${( file.length / 1048576 ).toFixed( 1 )} MB)` );
