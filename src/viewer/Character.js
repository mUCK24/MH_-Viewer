import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { upgradeCharacter } from './materials/CharacterMaterials.js';
import { DEFAULTS } from './defaults.js';
import { HeadMaps, setKtx2Loader } from './HeadMaps.js';
import { addBlinkNormals } from './BlinkNormals.js';
import { EyeRig } from './eyes/EyeRig.js';
import { retargetClip } from './Retarget.js';
import { prepareMultiInfluence, installMultiInfluenceSkinning } from './skinning/MultiInfluenceSkinning.js';
import { readPack } from './CharacterPack.js';

installMultiInfluenceSkinning();

const clipSources = new Map(); // animation url -> Promise<{ srcRoot, clip }> (Character.loadClipSource)

/**
 * Expression presets. Keys are matched as suffixes against morph target names, so they
 * work with MetaHuman "CTRL_expressions_*" names as well as ARKit-style names.
 */
export const EXPRESSIONS = {
	neutral: {},
	smile: { mouthCornerPullL: 0.75, mouthCornerPullR: 0.75, eyeCheekRaiseL: 0.45, eyeCheekRaiseR: 0.45, mouthStretchL: 0.15, mouthStretchR: 0.15, mouthDimpleL: 0.3, mouthDimpleR: 0.3, eyeSquintInnerL: 0.2, eyeSquintInnerR: 0.2 },
	grin: { mouthCornerPullL: 0.9, mouthCornerPullR: 0.9, mouthUpperLipRaiseL: 0.35, mouthUpperLipRaiseR: 0.35, mouthLowerLipDepressL: 0.3, mouthLowerLipDepressR: 0.3, jawOpen: 0.12, eyeCheekRaiseL: 0.6, eyeCheekRaiseR: 0.6, eyeSquintInnerL: 0.3, eyeSquintInnerR: 0.3 },
	surprise: { browRaiseInL: 0.9, browRaiseInR: 0.9, browRaiseOuterL: 0.9, browRaiseOuterR: 0.9, eyeWidenL: 0.7, eyeWidenR: 0.7, jawOpen: 0.35, mouthFunnelDL: 0.2, mouthFunnelDR: 0.2 },
	anger: { browDownL: 0.9, browDownR: 0.9, browLateralL: 0.6, browLateralR: 0.6, eyeSquintInnerL: 0.5, eyeSquintInnerR: 0.5, noseWrinkleL: 0.4, noseWrinkleR: 0.4, mouthLipsPressL: 0.5, mouthLipsPressR: 0.5, jawClenchL: 0.5, jawClenchR: 0.5 },
	sad: { browRaiseInL: 0.8, browRaiseInR: 0.8, browLateralL: 0.3, browLateralR: 0.3, mouthCornerDepressL: 0.6, mouthCornerDepressR: 0.6, eyeUpperLidUpL: - 0.1, mouthUpperLipRaiseL: 0.1, jawChinRaiseDL: 0.4, jawChinRaiseDR: 0.4 },
	focused: { browDownL: 0.35, browDownR: 0.35, eyeSquintInnerL: 0.35, eyeSquintInnerR: 0.35, mouthPressUL: 0.2, mouthPressUR: 0.2, mouthPressDL: 0.2, mouthPressDR: 0.2 }
};

export class Character {

	constructor( renderer ) {

		this.renderer = renderer;
		this.root = null;
		this.morphMeshes = [];
		this.morphIndex = new Map(); // short name -> index
		this.expression = {}; // short name -> current weight
		this.expressionTarget = {};
		this.alive = true;
		this.skinNormalStrength = DEFAULTS.skinNormalStrength;
		this.bones = {};
		this.bonesRest = new Map();
		this._blink = { next: 2, t: - 1 };
		this._gaze = { next: 1, x: 0, y: 0, tx: 0, ty: 0 };
		this.random = Math.random; // blinks / saccades; a recording swaps in a seeded one (resetIdle)

		// decoders are bundled from three/examples/jsm/libs (self-hosted, no CDN)
		const draco = new DRACOLoader();
		const ktx2 = new KTX2Loader(); // finds its transcoder by import.meta.url (not pre-bundled, see vite.config.js)
		this.loader = new GLTFLoader().setDRACOLoader( draco ).setMeshoptDecoder( MeshoptDecoder );
		this.ktx2 = ktx2;
		this.ktx2Ready = false;

	}

	async load( url, onProgress ) {

		if ( ! this.ktx2Ready ) {

			this.ktx2.detectSupport( this.renderer );
			this.loader.setKTX2Loader( this.ktx2 );
			setKtx2Loader( this.ktx2 ); // eye / teeth / blink / head maps shipped as .ktx2 (HeadMaps.js)
			this.ktx2Ready = true;

		}

		// fetched here rather than by the GLTFLoader, to keep the file for Export character file
		const data = await new THREE.FileLoader().setResponseType( 'arraybuffer' ).loadAsync( url, ( e ) => onProgress?.( e.total ? e.loaded / e.total : 0 ) );
		const source = new Blob( [ data ], { type: 'model/gltf-binary' } );
		const gltf = await this.loader.parseAsync( data, THREE.LoaderUtils.extractUrlBase( url ) );
		// a character file (CharacterPack.js) brings its own grooms, eye / teeth maps and look
		const pack = await readPack( gltf.parser );
		this.dispose();
		this.pack = pack;
		this.source = source; // the .glb as loaded

		const root = gltf.scene;
		root.name = 'Character';
		root.updateMatrixWorld( true );

		// test models cut with `scripts/strip-glb.mjs --static`: no idle / body / face animation and
		// no procedural face or body motion (the viewer and the settings skip them)
		this.staticPose = root.userData.staticPose === true;
		this.alive = ! this.staticPose;

		// every bone influence the export carries, not just the first four
		this.maxInfluences = 0;
		root.traverse( ( o ) => {

			if ( o.isSkinnedMesh ) this.maxInfluences = Math.max( this.maxInfluences, prepareMultiInfluence( o ) * 4 );

		} );

		this.eyeRig = new EyeRig(); // generated eyeballs, posed in update()
		const summary = upgradeCharacter( root, { maxAnisotropy: this.renderer.getMaxAnisotropy?.() ?? 8, eyeRig: this.eyeRig } );
		// normals for the blink morphs (the exports have none): closed lids otherwise shade dark
		root.traverse( ( o ) => o.isMesh && o.material?.isSkinMaterial && addBlinkNormals( o ) );

		this.root = root;
		this.normalizeUnits();
		this.animations = gltf.animations;
		this.mixer = new THREE.AnimationMixer( root );
		this.action = null; // currently playing body action
		this.current = null; // { key, name } of the current animation, null = rest pose
		this.clipCache = new Map();
		this.restPose = new Map();
		root.traverse( ( o ) => o.isBone && this.restPose.set( o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() } ) );
		this.restClip = this.buildRestClip();
		this.indexMorphs();
		this.indexBones();
		this.face = null; // a face clip is re-matched per character (morph indices differ)
		if ( this.skinNormalStrength !== undefined ) this.setSkinNormalStrength( this.skinNormalStrength );

		this.stats = this.computeStats( summary );
		return this;

	}

	/**
	 * Loads (and caches) a body animation, FBX or glTF, retargeted onto this
	 * character's skeleton by bone name. `entry` = { url, name, fileName }.
	 */
	async getClip( entry ) {

		if ( ! this.root ) throw new Error( 'Load a character before its animation' );
		const key = entry.url;
		if ( this.clipCache.has( key ) ) return this.clipCache.get( key );

		const { srcRoot, clip } = await this.loadClipSource( entry );
		if ( ! this.root ) throw new Error( 'Character unloaded while its animation loaded' );

		// retarget against the bind pose; the mixer re-poses the skeleton on the next frame
		this.applyRestPose();
		const retargeted = retargetClip( srcRoot, clip, this.root, { name: entry.name } );
		this.clipCache.set( key, retargeted );
		return retargeted;

	}

	/**
	 * The animation file as loaded ({ srcRoot, clip }), before retargeting. Kept for the whole
	 * session and shared by every character: only the cheap retarget (~15 ms) runs per character,
	 * not the file parse (an FBX idle took seconds). Safe to call early to start the download.
	 */
	loadClipSource( entry ) {

		let source = clipSources.get( entry.url );
		if ( source ) return source;

		source = ( async () => {

			const fileName = entry.fileName ?? entry.url;
			let srcRoot;
			if ( /\.fbx$/i.test( fileName.split( '?' )[ 0 ] ) ) {

				const { FBXLoader } = await import( 'three/addons/loaders/FBXLoader.js' );
				srcRoot = await new FBXLoader().loadAsync( entry.url );

			} else {

				const gltf = await this.loader.loadAsync( entry.url );
				srcRoot = gltf.scene;
				srcRoot.animations = gltf.animations;

			}

			const clip = srcRoot.animations[ 0 ];
			if ( ! clip ) throw new Error( 'No animation found in ' + entry.name );
			return { srcRoot, clip };

		} )();
		clipSources.set( entry.url, source );
		source.catch( () => clipSources.delete( entry.url ) ); // a failed load may be retried
		return source;

	}

	/**
	 * Crossfades to an animation. `entry` null blends back to the rest (bind) pose.
	 */
	async play( entry, { fade = 0.5, loop = this.loop ?? true } = {} ) {

		const clip = entry ? await this.getClip( entry ) : this.restClip;
		const next = this.mixer.clipAction( clip );
		next.setLoop( loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity );
		next.clampWhenFinished = true;
		next.timeScale = this.speed ?? 1;
		next.paused = false;
		next.enabled = true;
		next.reset().setEffectiveWeight( 1 ).play();

		const prev = this.action;
		if ( prev && prev !== next ) {

			if ( fade > 0 ) prev.crossFadeTo( next, fade, false );
			else prev.stop();

		}

		this.action = next;
		this.current = entry ? { key: entry.url, name: entry.name } : null;

		// a body clip with a face animation of the same name (Unreal's body / face idle pair) drives
		// it in sync; leaving that clip stops it
		if ( entry?.face ) await this.playFace( entry.face, { sync: true } );
		else if ( this.face?.sync ) this.stopFace();
		return next;

	}

	setPaused( paused ) {

		if ( this.action ) this.action.paused = paused;

	}

	setSpeed( speed ) {

		this.speed = speed;
		if ( this.action ) this.action.timeScale = speed;

	}

	setLoop( loop ) {

		this.loop = loop;
		if ( this.action ) this.action.setLoop( loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity );

	}

	/** Jumps the current animation to `time` seconds (works while paused). */
	seek( time ) {

		if ( ! this.action ) return;
		this.action.time = time;
		this.mixer.update( 0 );

	}

	/** A one-key clip holding the bind pose, so "Rest pose" can be crossfaded like any clip. */
	buildRestClip() {

		const tracks = [];
		for ( const [ bone, r ] of this.restPose ) {

			tracks.push( new THREE.QuaternionKeyframeTrack( `${bone.name}.quaternion`, [ 0 ], r.q.toArray() ) );
			tracks.push( new THREE.VectorKeyframeTrack( `${bone.name}.position`, [ 0 ], r.p.toArray() ) );

		}

		return new THREE.AnimationClip( 'Rest pose', 1, tracks );

	}

	applyRestPose() {

		for ( const [ bone, r ] of this.restPose ) {

			bone.position.copy( r.p );
			bone.quaternion.copy( r.q );
			bone.scale.copy( r.s );

		}

	}

	/**
	 * Lighting, AO, contact shadows and DoF are tuned in meters. Unreal / Maya exports are
	 * often in centimeters, so detect that from the height and convert; anything else odd
	 * gets fitted to a human height. The skeleton counts too, so a head-only cut (whose skeleton
	 * still spans the whole body, scripts/strip-glb.mjs) keeps the full character's scale.
	 */
	normalizeUnits() {

		const height = this.getFigureHeight();
		let s = 1;
		if ( height > 50 && height < 400 ) s = 0.01; // centimeters
		else if ( height > 400 && height < 4000 ) s = 0.001; // millimeters
		else if ( height < 0.3 || height > 4 ) s = 1.8 / height;
		this.unitScale = s;
		if ( s !== 1 ) {

			this.root.scale.multiplyScalar( s );
			this.root.updateMatrixWorld( true );

		}

	}

	indexMorphs() {

		this.morphMeshes = [];
		this.morphIndex.clear();
		this.root.traverse( ( o ) => {

			if ( o.morphTargetDictionary && o.morphTargetInfluences ) this.morphMeshes.push( o );

		} );

		this.morphShortByLower = new Map(); // face-animation curves come lower-case from Unreal
		if ( ! this.morphMeshes.length ) return;
		const dict = this.morphMeshes[ 0 ].morphTargetDictionary;
		for ( const [ name, i ] of Object.entries( dict ) ) {

			const short = name.replace( /^.*expressions_/, '' ).replace( /^.*\./, '' );
			this.morphIndex.set( short, i );
			this.morphShortByLower.set( short.toLowerCase(), short );

		}

	}

	indexBones() {

		this.bones = {};
		this.bonesRest.clear();
		const want = { spine: /^spine_0?3$/i, chest: /^spine_0?5$/i, neck: /^neck_0?1$/i, head: /^head$/i, clavL: /^clavicle_l$/i, clavR: /^clavicle_r$/i };
		this.root.traverse( ( o ) => {

			if ( ! o.isBone ) return;
			for ( const [ k, re ] of Object.entries( want ) ) {

				if ( ! this.bones[ k ] && re.test( o.name ) ) {

					this.bones[ k ] = o;
					this.bonesRest.set( o, o.quaternion.clone() );

				}

			}

		} );

	}

	computeStats( summary ) {

		let tris = 0, verts = 0;
		const textures = new Set();
		this.root.traverse( ( o ) => {

			if ( ! o.isMesh || ! o.visible ) return;
			const g = o.geometry;
			verts += g.attributes.position.count;
			tris += ( g.index ? g.index.count : g.attributes.position.count ) / 3;
			for ( const k of [ 'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap' ] ) if ( o.material[ k ] ) textures.add( o.material[ k ] );

		} );

		return {
			triangles: Math.round( tris ),
			vertices: verts,
			materials: summary.materials.length,
			textures: textures.size,
			morphs: this.morphIndex.size,
			bones: this.root.getObjectByProperty( 'isSkinnedMesh', true )?.skeleton.bones.length ?? 0,
			influences: this.maxInfluences,
			roles: summary.byRole
		};

	}

	/** Bounding box of the visible skinned geometry in its bind pose. */
	/** Height of the meshes and the skeleton together (a head-only cut keeps its full skeleton). */
	getFigureHeight() {

		const box = this.getBounds();
		const p = new THREE.Vector3();
		this.root.traverse( ( o ) => o.isBone && box.expandByPoint( o.getWorldPosition( p ) ) );
		return box.getSize( p ).y;

	}

	getBounds() {

		const box = new THREE.Box3();
		this.root.updateMatrixWorld( true );
		this.root.traverse( ( o ) => {

			if ( o.isMesh && o.visible ) {

				if ( o.isSkinnedMesh ) {

					o.computeBoundingBox();
					box.union( o.boundingBox.clone().applyMatrix4( o.matrixWorld ) );

				} else {

					box.expandByObject( o );

				}

			}

		} );
		return box;

	}

	/** Approximate head position (for face framing), falling back to top of the bounds. */
	getHeadPosition( box ) {

		// best: centre of the eyes (face shots are framed on the eye line)
		const eyes = new THREE.Box3();
		this.root.traverse( ( o ) => {

			if ( o.isMesh && o.visible && o.userData.role === 'eye' ) {

				o.computeBoundingBox();
				eyes.union( o.boundingBox.clone().applyMatrix4( o.matrixWorld ) );

			}

		} );
		if ( ! eyes.isEmpty() ) return eyes.getCenter( new THREE.Vector3() ).add( new THREE.Vector3( 0, - 0.01, 0 ) );

		const head = this.bones.head;
		if ( head ) {

			// head joint sits near the top of the neck; the eyes are ~9 cm above it
			const p = head.getWorldPosition( new THREE.Vector3() );
			p.y += ( box.max.y - box.min.y ) * 0.05;
			return p;

		}

		const c = box.getCenter( new THREE.Vector3() );
		c.y = box.max.y - ( box.max.y - box.min.y ) * 0.07;
		return c;

	}

	setExpression( name ) {

		this.expressionName = name;
		this.expressionTarget = { ...EXPRESSIONS[ name ] };

	}

	/** Runtime swapping of the head skin maps (created on first use, see HeadMaps.js). */
	get headMaps() {

		if ( this._headMaps?.root !== this.root ) this._headMaps = new HeadMaps( this );
		return this._headMaps;

	}

	/** Scales the skin normal map relative to the authored strength (1 = as exported). */
	setSkinNormalStrength( k ) {

		this.skinNormalStrength = k;
		this.root?.traverse( ( o ) => {

			const m = o.material;
			if ( ! m?.isSkinMaterial || ! m.normalMap ) return;
			m.userData.baseNormalScale ??= m.normalScale.clone();
			m.normalScale.copy( m.userData.baseNormalScale ).multiplyScalar( k );

		} );

	}

	setMorph( short, w ) {

		this.expressionTarget[ short ] = w;

	}

	_applyMorph( short, w ) {

		const i = this.morphIndex.get( short );
		if ( i === undefined ) return;
		for ( const m of this.morphMeshes ) m.morphTargetInfluences[ i ] = w;

	}

	/**
	 * Puts the procedural face idle (blinks, saccades) and the body clip at a known state, so two
	 * recordings of a shot (Recorder.js) animate identically: `random` drives the blink / gaze
	 * timing, `time` is the body clip's start (seconds; a synced face animation follows it).
	 */
	resetIdle( random = Math.random, time = 0 ) {

		this.random = random;
		this._blink = { next: 2, t: - 1 };
		this._gaze = { next: 1, x: 0, y: 0, tx: 0, ty: 0 };
		for ( const [ key, v ] of Object.entries( this.expressionTarget ) ) this.expression[ key ] = v;
		if ( this.action ) this.mixer.setTime( time );

	}

	update( dt, t ) {

		if ( ! this.root ) return;

		// body: authored clips through the mixer (Animation tab); procedural sway only
		// when no clip has ever been played
		if ( this.action ) this.mixer.update( dt );

		// ease expression weights
		const k = 1 - Math.exp( - dt * 8 );
		const keys = new Set( [ ...Object.keys( this.expression ), ...Object.keys( this.expressionTarget ) ] );
		const frame = {};
		for ( const key of keys ) {

			const cur = this.expression[ key ] ?? 0;
			const tgt = this.expressionTarget[ key ] ?? 0;
			const v = cur + ( tgt - cur ) * k;
			if ( Math.abs( v ) < 1e-4 && tgt === 0 ) delete this.expression[ key ];
			else this.expression[ key ] = v;
			frame[ key ] = v;

		}

		if ( this.alive && this.morphMeshes.length ) this._idleFace( dt, t, frame );
		this._faceAnimation( dt, frame );
		for ( const [ key, v ] of Object.entries( frame ) ) this._applyMorph( key, v );
		this.eyeRig.update( this.morphMeshes[ 0 ] );

		if ( ! this.action ) {

			if ( this.alive ) this._idleBody( t );
			else this._restBody();

		}

	}

	// ---- face animation: per-frame blendshape curves (FaceAnimations/*.json) -------------------

	/**
	 * Plays a face animation entry ({ url, name }) exported by scripts/ue_export_face_anim.py, or
	 * stops it with null. Curves are matched to morph targets by control name
	 * (ctrl_expressions_browDownL -> browDownL); unmatched curves (e.g. wrinkle-map masks) are skipped.
	 * `sync`: the clip follows the body action's time (scaled to its length) instead of its own clock.
	 */
	async playFace( entry, { loop = this.face?.loop ?? true, speed = this.face?.speed ?? 1, sync = false } = {} ) {

		this.stopFace();
		if ( ! entry ) return null;
		this._faceCache ??= new Map();
		if ( ! this._faceCache.has( entry.url ) ) this._faceCache.set( entry.url, fetch( entry.url ).then( ( r ) => {

			if ( ! r.ok ) throw new Error( `${entry.name}: HTTP ${r.status}` );
			return r.json();

		} ) );
		const data = await this._faceCache.get( entry.url );

		const tracks = [];
		const names = Object.keys( data.curves );
		for ( const name of names ) {

			const key = this.morphShortByLower?.get( name.toLowerCase().replace( /^.*expressions_/, '' ) );
			// expression weights are 0-1 (RigLogic clamps them): some clips store a control pair as
			// mirrored signed curves (mouthLeft -0.8 / mouthRight 0.8), and a negative morph weight would
			// push the shape the wrong way
			if ( key ) tracks.push( { key, values: Float32Array.from( data.curves[ name ], ( v ) => Math.min( Math.max( v, 0 ), 1 ) ) } );

		}

		this.face = {
			entry, tracks, loop, speed, sync, paused: false, time: 0,
			fps: data.fps, frames: data.frames, duration: ( data.frames - 1 ) / data.fps,
			matched: tracks.length, total: names.length
		};
		return this.face;

	}

	stopFace() {

		if ( ! this.face ) return;
		for ( const tr of this.face.tracks ) this._applyMorph( tr.key, 0 );
		this.face = null;

	}

	seekFace( time ) {

		const f = this.face;
		if ( ! f ) return;
		if ( f.sync && this.action ) this.seek( time / f.duration * this.action.getClip().duration );
		else f.time = Math.min( Math.max( time, 0 ), f.duration );

	}

	_faceAnimation( dt, frame ) {

		const f = this.face;
		if ( ! f ) return;
		if ( f.sync && this.action ) {

			const d = this.action.getClip().duration;
			f.time = d > 0 ? Math.min( this.action.time / d, 1 ) * f.duration : 0;

		} else if ( ! f.paused ) {

			f.time += dt * f.speed;
			if ( f.time > f.duration ) f.time = f.loop ? f.time % f.duration : f.duration;

		}

		const x = Math.min( f.time * f.fps, f.frames - 1 );
		const i = Math.floor( x ), j = Math.min( i + 1, f.frames - 1 ), a = x - i;
		for ( const tr of f.tracks ) frame[ tr.key ] = tr.values[ i ] + ( tr.values[ j ] - tr.values[ i ] ) * a;

	}

	_idleFace( dt, t, frame ) {

		// blinks: fast close (60ms), slower open (120ms), random 2-6s apart, occasional double blink
		const b = this._blink;
		b.next -= dt;
		if ( b.next <= 0 && b.t < 0 ) {

			b.t = 0;
			b.next = 2 + this.random() * 4;
			if ( this.random() < 0.15 ) b.next = 0.35;

		}

		let blink = 0;
		if ( b.t >= 0 ) {

			b.t += dt;
			blink = b.t < 0.06 ? b.t / 0.06 : Math.max( 0, 1 - ( b.t - 0.06 ) / 0.12 );
			if ( b.t > 0.18 ) b.t = - 1;

		}

		frame.eyeBlinkL = Math.min( 1, ( frame.eyeBlinkL ?? 0 ) + blink );
		frame.eyeBlinkR = Math.min( 1, ( frame.eyeBlinkR ?? 0 ) + blink );

		// gaze saccades: small, quick jumps with fixations in between
		const g = this._gaze;
		g.next -= dt;
		if ( g.next <= 0 ) {

			g.next = 0.6 + this.random() * 2.2;
			g.tx = ( this.random() - 0.5 ) * 0.35;
			g.ty = ( this.random() - 0.5 ) * 0.2;

		}

		const gk = 1 - Math.exp( - dt * 30 );
		g.x += ( g.tx - g.x ) * gk;
		g.y += ( g.ty - g.y ) * gk;

		const set = ( key, v ) => {

			frame[ key ] = ( frame[ key ] ?? 0 ) + v;

		};

		if ( g.x > 0 ) {

			set( 'eyeLookLeftL', g.x ); set( 'eyeLookLeftR', g.x );

		} else {

			set( 'eyeLookRightL', - g.x ); set( 'eyeLookRightR', - g.x );

		}

		if ( g.y > 0 ) {

			set( 'eyeLookUpL', g.y ); set( 'eyeLookUpR', g.y );

		} else {

			set( 'eyeLookDownL', - g.y ); set( 'eyeLookDownR', - g.y );

		}

		// lids follow vertical gaze a little
		set( 'eyeUpperLidUpL', Math.max( 0, g.y ) * 0.3 ); set( 'eyeUpperLidUpR', Math.max( 0, g.y ) * 0.3 );

		// breathing in the nostrils / throat
		const breath = ( Math.sin( t * 1.6 ) + 1 ) * 0.5;
		set( 'noseNostrilDilateL', breath * 0.08 ); set( 'noseNostrilDilateR', breath * 0.08 );

	}

	_idleBody( t ) {

		const q = new THREE.Quaternion();
		const e = new THREE.Euler();
		const apply = ( bone, x, y, z ) => {

			if ( ! bone ) return;
			e.set( x, y, z );
			bone.quaternion.copy( this.bonesRest.get( bone ) ).multiply( q.setFromEuler( e ) );

		};

		const breath = Math.sin( t * 1.6 );
		apply( this.bones.spine, 0, 0, breath * 0.006 );
		apply( this.bones.chest, 0, 0, breath * 0.01 );
		apply( this.bones.clavL, 0, breath * 0.006, 0 );
		apply( this.bones.clavR, 0, - breath * 0.006, 0 );
		apply( this.bones.neck, Math.sin( t * 0.37 ) * 0.01, Math.sin( t * 0.23 ) * 0.015, 0 );
		apply( this.bones.head, Math.sin( t * 0.29 + 1 ) * 0.012, Math.sin( t * 0.31 ) * 0.02, Math.sin( t * 0.19 ) * 0.008 );

	}

	_restBody() {

		for ( const [ bone, rest ] of this.bonesRest ) bone.quaternion.copy( rest );

	}

	dispose() {

		if ( ! this.root ) return;
		this.eyeRig?.dispose();
		this._headMaps?.dispose();
		this._headMaps = null;
		this.root.removeFromParent();
		this.root.traverse( ( o ) => {

			if ( o.isMesh ) {

				o.geometry.dispose();
				const m = o.material;
				// shared textures (the common teeth set, TeethMaps.js) stay for the next character
				for ( const k in m ) if ( m[ k ]?.isTexture && ! m[ k ].userData.shared ) m[ k ].dispose();
				m.dispose();

			}

		} );
		this.root = null;

	}

}
