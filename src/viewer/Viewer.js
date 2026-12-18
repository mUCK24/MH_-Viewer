import * as THREE from 'three/webgpu';
import { texture, normalMap as normalMapNode, normalView, vec4 } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LightGizmo } from './LightGizmo.js';
import { Studio } from './Studio.js';
import { PostFX } from './PostFX.js';
import { Character } from './Character.js';
import { applySkinLook } from './materials/SkinMaterial.js';
import { gltfMaterials } from './materials/CharacterMaterials.js';
import { HairStrands } from './hair/HairStrands.js';
import { HairCards } from './hair/HairCards.js';
import { applyEyeMaps } from './EyeMaps.js';
import { applyTeethMaps } from './TeethMaps.js';
import { applyBlinkMaps } from './AnimatedMaps.js';
import { applyPackHeadMaps } from './HeadMaps.js';
import { DEFAULTS } from './defaults.js';
import { retainPipelines } from './RetainPipelines.js';

export const QUALITY = {
	low: { label: 'Low', pixelRatio: 1, shadow: 2048, ao: 'gtao', contactShadows: false, bloom: false, sharpen: false },
	medium: { label: 'Medium', pixelRatio: 1.5, shadow: 2048, ao: 'gtao', contactShadows: true, bloom: true, sharpen: true },
	high: { label: 'High', pixelRatio: 2, shadow: 4096, ao: 'gtao', contactShadows: true, bloom: true, sharpen: true },
	ultra: { label: 'Ultra', pixelRatio: 2.5, shadow: 4096, ao: 'ssgi', contactShadows: true, bloom: true, sharpen: true }
};

export const TONE_MAPPINGS = {
	agx: { label: 'AgX (filmic)', value: THREE.AgXToneMapping },
	aces: { label: 'ACES', value: THREE.ACESFilmicToneMapping },
	neutral: { label: 'Khronos Neutral', value: THREE.NeutralToneMapping }
};

export class Viewer {

	constructor( container ) {

		this.container = container;
		this.clock = new THREE.Timer();
		this.turntable = false;
		this.turntableSpeed = DEFAULTS.turntableSpeed; // deg/s
		this.renderMode = 'lit';
		this.camAnim = null;
		this.listeners = {};

	}

	on( name, fn ) {

		( this.listeners[ name ] ||= [] ).push( fn );

	}

	emit( name, payload ) {

		for ( const fn of this.listeners[ name ] || [] ) fn( payload );

	}

	async init() {

		const renderer = new THREE.WebGPURenderer( { antialias: false, alpha: false } );
		renderer.setPixelRatio( Math.min( window.devicePixelRatio, 2 ) );
		renderer.setSize( this.container.clientWidth, this.container.clientHeight );
		renderer.toneMapping = THREE.NeutralToneMapping;
		renderer.toneMappingExposure = 1.0;
		renderer.shadowMap.enabled = true;
		renderer.shadowMap.type = THREE.PCFShadowMap; // soft via shadow.radius
		this.container.appendChild( renderer.domElement );
		await renderer.init();
		retainPipelines( renderer ); // a character switch reuses the compiled shaders
		this.renderer = renderer;
		this.backend = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2';

		const scene = new THREE.Scene();
		this.scene = scene;

		const camera = new THREE.PerspectiveCamera( 28, 1, 0.01, 100 );
		camera.position.set( 0, 1.6, 4 );
		this.camera = camera;

		const controls = new OrbitControls( camera, renderer.domElement );
		controls.enableDamping = true;
		controls.dampingFactor = 0.07;
		controls.rotateSpeed = 0.6;
		controls.zoomSpeed = 0.8;
		controls.panSpeed = 0.6;
		controls.screenSpacePanning = true;
		controls.addEventListener( 'start', () => {

			this.camAnim = null;

		} );
		this.controls = controls;

		this.studio = new Studio( renderer, scene );
		this.post = new PostFX( renderer, scene, camera );
		// contact shadows trace from the key light towards its target: not for point lights
		this.studio.onChange = () => this.post.setKeyLight( this.studio.keyLight?.isPointLight ? null : this.studio.keyLight );
		this.lightGizmo = new LightGizmo( this );
		this.toneMappingKey = 'neutral';
		await this.setLightPreset( DEFAULTS.lightPreset );
		this.studio.setRotation( DEFAULTS.lightRotation );
		this.studio.floor.material.opacity = DEFAULTS.floorShadow;

		this.character = new Character( renderer );
		this.hair = new HairStrands( this );
		this.hairCards = new HairCards();

		this.resizeObserver = new ResizeObserver( () => this.resize() );
		this.resizeObserver.observe( this.container );
		this.resize();

		this.setQuality( DEFAULTS.quality );
		Object.assign( this.post.settings, DEFAULTS.post );
		for ( const [ k, val ] of Object.entries( DEFAULTS.postUniforms ) ) this.post.uniforms[ k ].value = val;
		this.post.rebuild();
		renderer.setAnimationLoop( ( t ) => this.frame( t ) );

	}

	resize() {

		// a recording (Recorder.js) renders at its own fixed size, whatever the window does
		const fixed = this.fixedSize;
		const w = fixed?.width ?? this.container.clientWidth, h = fixed?.height ?? this.container.clientHeight;
		if ( ! w || ! h ) return;
		this.camera.aspect = w / h;
		this.camera.updateProjectionMatrix();
		this.renderer.setSize( w, h, false );
		this.renderer.domElement.style.width = '100%';
		this.renderer.domElement.style.height = '100%';

	}

	setQuality( key ) {

		const q = QUALITY[ key ];
		this.quality = key;
		this.renderer.setPixelRatio( Math.min( window.devicePixelRatio * ( key === 'ultra' ? 1.25 : 1 ), q.pixelRatio ) );
		this.resize();
		this.studio.setShadowMapSize( q.shadow );
		Object.assign( this.post.settings, { ao: q.ao, contactShadows: q.contactShadows, bloom: q.bloom, sharpen: q.sharpen } );
		this.post.rebuild();
		this.emit( 'settings' );

	}

	/**
	 * Loads a character. `prepare` (optional, async) runs once it is set up and before its shaders
	 * compile: settings applied there (lights, grooms, post) are compiled with it instead of
	 * recompiling in the first frames.
	 */
	async loadModel( url, name = 'model', { prepare = null } = {} ) {

		this.emit( 'loading', { name, progress: 0 } );
		const ch = this.character;
		const anisotropy = this.renderer.getMaxAnisotropy?.() ?? 8;

		// the idle clip downloads and parses alongside the character (kept for the session)
		if ( this.idleAnimation ) ch.loadClipSource( this.idleAnimation ).catch( () => {} );

		// the character joins the scene only when it is complete (reveal): the render loop would
		// otherwise compile its shaders in between the steps below, some for materials replaced moments
		// later (teeth, render modes, settings)
		await ch.load( url, ( p ) => this.emit( 'loading', { name, progress: p } ) );

		// Unreal's baked eye and closed-lid maps for this character, when there are any (Models/Eyes,
		// Face), and the common teeth set (Models/Teeth): each is optional, all load together
		const optional = async ( label, apply ) => {

			try {

				return await apply();

			} catch ( e ) {

				console.warn( `${label} failed:`, e );
				return null;

			}

		};

		// a character file (CharacterPack.js) carries its own: those apply whatever the file is called
		const packed = ( folder ) => {

			const list = ch.pack?.files.filter( ( f ) => f.folder === folder ).map( ( f ) => [ f.name, f.file ] );
			return list?.length ? list : null;

		};

		[ this.eyeMaps, this.teethMaps, this.blinkMaps ] = await Promise.all( [
			optional( 'Eye maps', () => applyEyeMaps( ch.root, name, { anisotropy, files: packed( 'Eyes' ) } ) ),
			optional( 'Teeth maps', () => applyTeethMaps( ch.root, { anisotropy, files: packed( 'Teeth' ) } ) ),
			optional( 'Blink maps', () => applyBlinkMaps( ch.root, name, { anisotropy, files: packed( 'Face' ) } ) )
		] );
		// head skin maps swapped in before the file was exported (Look > Head maps)
		await optional( 'Head maps', () => applyPackHeadMaps( ch, ch.pack?.files, ch.pack?.settings?.headMaps ) );

		this.originalMaterials = new Map();
		ch.root.traverse( ( o ) => o.isMesh && this.originalMaterials.set( o, o.material ) );
		this.modeMaterials = new Map();
		if ( this.renderMode !== 'lit' ) this.setRenderMode( this.renderMode );

		// strand groom: bound to the head bone in the bind pose. The render loop has been running the
		// procedural idle sway on this skeleton during the awaits above, so the head is wherever that
		// left it: back to the bind pose first, or the groom sits that far off the head (up to ~1 cm).
		// Both binds record their head-bone offsets synchronously, before their first await.
		try {

			this.emit( 'loading', { name, progress: 1, text: 'Loading hair…' } );
			await this.hair.setPackGrooms( ch.pack?.files.filter( ( f ) => f.folder === 'Hair' ) );
			ch.applyRestPose();
			ch.root.updateMatrixWorld( true );
			this.hairCards.bindCharacter( ch );
			await this.hair.bindCharacter( ch, name );

		} catch ( e ) {

			console.warn( 'Hair strands failed:', e );

		}

		const box = ch.getBounds();
		this.bounds = box;
		// the whole figure's height, skeleton included: a head-only test cut keeps a normal face shot
		this.figureHeight = ch.getFigureHeight();
		this.focusPoint = ch.getHeadPosition( box );
		this._rootInverseAtLoad = ch.root.matrixWorld.clone().invert(); // follows turntable rotation
		this.studio.fit( box, ch.bones?.head ?? null );

		const size = box.getSize( new THREE.Vector3() );
		const maxDim = Math.max( size.x, size.y, size.z );
		this.camera.near = maxDim * 0.005;
		this.camera.far = maxDim * 40;
		this.camera.updateProjectionMatrix();
		this.controls.minDistance = maxDim * 0.12;
		this.controls.maxDistance = maxDim * 6;

		// idle body animation (bounds/framing above are taken from the bind pose); none for static
		// test models (scripts/strip-glb.mjs --static)
		if ( this.idleAnimation && ! ch.staticPose ) {

			try {

				this.emit( 'loading', { name, progress: 1, text: 'Loading idle animation…' } );
				await this.playAnimation( this.idleAnimation, { fade: 0 } );

			} catch ( e ) {

				console.warn( 'Idle animation failed, using procedural idle:', e );

			}

		}

		await prepare?.();

		// the first frame compiles what it draws: frame the figure first (what is out of view is skipped)
		this.emit( 'loading', { name, progress: 1, text: 'Compiling shaders…' } );
		this.frameShot( 'body', true );
		await this.reveal( ch.root );

		this.emit( 'loaded', { name, stats: ch.stats } );

	}

	/**
	 * Adds an object to the scene and draws one frame right away, behind the loading screen: that
	 * frame compiles exactly the shaders the passes draw it with (pre-pass, scene pass, shadow maps,
	 * a new post chain), which renderer.compileAsync does not (it compiles for the canvas, which no
	 * scene draw here uses). The GPU finishes that work before this returns, so the first frames
	 * the viewer sees don't stall. (An async compile per pass was measured ~0.5 s slower: three
	 * waits for each pipeline in turn.)
	 */
	async reveal( object ) {

		const renderer = this.renderer;
		this.scene.add( object );
		renderer._nodes.nodeFrame.update(); // what the animation loop does before each frame
		renderer.info.frame = renderer._nodes.nodeFrame.frameId;
		this.frame( performance.now() );
		await renderer.backend.device?.queue.onSubmittedWorkDone();

	}

	/**
	 * Vertical field of view (degrees). The camera dollies along its view line so the subject keeps
	 * its size on screen: only the perspective changes (wide = closer, telephoto = flatter).
	 */
	setFov( fov ) {

		const cam = this.camera, target = this.controls.target;
		const k = Math.tan( cam.fov * Math.PI / 360 ) / Math.tan( fov * Math.PI / 360 );
		cam.position.sub( target ).multiplyScalar( k ).add( target );
		cam.fov = fov;
		cam.updateProjectionMatrix();
		this.controls.update();

	}

	/**
	 * Wall-clock milliseconds for time-based easing (strand LOD). A recording swaps in its own
	 * clock, so every take of a shot sees the same times.
	 */
	now() {

		return this.virtualNow ?? performance.now();

	}

	/** Camera shots: 'body', 'upper', 'face'. */
	frameShot( shot, instant = false ) {

		const view = this.shotView( shot );
		if ( ! view ) return;
		const { target, distance, azimuth, elevation } = view;
		const az = azimuth * Math.PI / 180, el = elevation * Math.PI / 180;
		const pos = new THREE.Vector3(
			Math.sin( az ) * Math.cos( el ), Math.sin( el ), Math.cos( az ) * Math.cos( el )
		).multiplyScalar( distance ).add( target );

		if ( instant ) {

			this.camera.position.copy( pos );
			this.controls.target.copy( target );
			this.controls.update();

		} else {

			this.camAnim = {
				fromPos: this.camera.position.clone(), toPos: pos,
				fromTarget: this.controls.target.clone(), toTarget: target,
				t: 0, duration: 1.1
			};

		}

	}

	/**
	 * A camera shot's framing as { target, distance, azimuth, elevation } (degrees; azimuth 0 = in
	 * front of the character, positive to its left), or null before a character is loaded.
	 */
	shotView( shot ) {

		if ( ! this.bounds ) return null;
		const box = this.bounds;
		const size = box.getSize( new THREE.Vector3() );
		const center = box.getCenter( new THREE.Vector3() );
		const head = this.character.getHeadPosition( box );
		const fov = this.camera.fov * Math.PI / 180;

		let target, height, azimuth = 20, elevation = 4;
		if ( shot === 'face' ) {

			target = head.clone();
			height = ( this.figureHeight ?? size.y ) * 0.15;
			azimuth = 18; elevation = 2;

		} else if ( shot === 'upper' ) {

			target = new THREE.Vector3( center.x, box.max.y - size.y * 0.25, center.z );
			height = size.y * 0.55;
			azimuth = 22; elevation = 5;

		} else {

			target = center.clone();
			height = size.y * 1.12;
			azimuth = 25; elevation = 8;

		}

		const aspectFit = Math.max( 1, ( height * 0.6 ) / ( height * this.camera.aspect ) );
		const distance = ( height * 0.5 * aspectFit ) / Math.tan( fov / 2 );
		return { target, distance, azimuth, elevation };

	}

	setRenderMode( mode ) {

		this.renderMode = mode;
		// 'standard': the strands give way to the model's own hair cards, as three.js would show the file
		this.hair?.setRenderHidden( mode === 'standard' );
		this.hair?.setRenderMode( mode );
		if ( ! this.character.root ) return;

		this.character.root.traverse( ( o ) => {

			if ( ! o.isMesh || ! this.originalMaterials.has( o ) ) return;
			// parts the viewer adds (tear line), and parts of the file it replaces (the eyes' occlusion shell)
			if ( o.userData.litOnly ) o.visible = mode === 'lit';
			if ( o.userData.standardOnly ) o.visible = mode === 'standard';
			const orig = this.originalMaterials.get( o );
			if ( mode === 'lit' ) {

				o.material = orig;
				return;

			}

			if ( mode === 'standard' ) {

				const gltf = gltfMaterials.get( o );
				const key = ( gltf ?? orig ).uuid + mode;
				if ( ! this.modeMaterials.has( key ) ) this.modeMaterials.set( key, makeStandardMaterial( gltf ) );
				o.material = this.modeMaterials.get( key );
				return;

			}

			const key = orig.uuid + mode;
			if ( ! this.modeMaterials.has( key ) ) this.modeMaterials.set( key, makeDebugMaterial( mode, orig ) );
			o.material = this.modeMaterials.get( key );

		} );

	}

	setToneMapping( key ) {

		this.toneMappingKey = key;
		this.renderer.toneMapping = TONE_MAPPINGS[ key ].value;
		this.post.pipeline.needsUpdate = true;

	}

	/** Plays an animation entry ({ url, name, fileName }) or null for the rest pose. */
	async playAnimation( entry, opts ) {

		this.emit( 'animation', { loading: entry } );
		try {

			await this.character.play( entry, opts );

		} finally {

			this.emit( 'animation', {} );

		}

	}

	async setLightPreset( key ) {

		await this.studio.applyPreset( key );
		const p = this.studio.preset;
		if ( p.toneMapping ) this.setToneMapping( p.toneMapping );
		this.renderer.toneMappingExposure = p.exposure ?? 1;
		this.post.uniforms.vignette.value = p.vignette ?? 0.28;
		applySkinLook( p.skin );
		this.emit( 'settings' );

	}

	screenshot( scale = 2 ) {

		const r = this.renderer;
		const prev = r.getPixelRatio();
		r.setPixelRatio( prev * scale );
		this.resize();
		// let TRAA converge at the new resolution
		for ( let i = 0; i < 12; i ++ ) this.post.render( this.clock.getElapsed() );
		const url = r.domElement.toDataURL( 'image/png' );
		r.setPixelRatio( prev );
		this.resize();
		return url;

	}

	frame( time ) {

		this.clock.update( time );
		const dt = Math.min( Math.max( this.clock.getDelta(), 0 ), 0.1 ); // never negative (a late, out-of-order timestamp)
		const t = this.clock.getElapsed();

		if ( this.camAnim ) {

			const a = this.camAnim;
			a.t += dt / a.duration;
			const k = a.t >= 1 ? 1 : 1 - Math.pow( 1 - a.t, 3 );
			this.camera.position.lerpVectors( a.fromPos, a.toPos, k );
			this.controls.target.lerpVectors( a.fromTarget, a.toTarget, k );
			if ( a.t >= 1 ) this.camAnim = null;

		}

		if ( this.turntable && this.character.root ) {

			this.character.root.rotation.y += dt * this.turntableSpeed * Math.PI / 180;

		}

		this.controls.update( dt );
		this.character.update( dt, t );
		this.studio.updateAim(); // lights follow the head bone

		// autofocus depth of field on the eyes (portrait convention), measured along the view axis
		if ( this.focusPoint ) {

			const p = this.focusPoint.clone().applyMatrix4( this.character.root.matrixWorld.clone().multiply( this._rootInverseAtLoad ) );
			this.post.uniforms.focusDistance.value = - p.applyMatrix4( this.camera.matrixWorldInverse ).z;

		}

		this.hair.update( this.camera, this.renderer );
		this.hairCards.update();
		this.post.render( t );
		this.lightGizmo.render();
		this.emit( 'frame', dt );

	}

}

/**
 * The 'standard' comparison: the glTF material exactly as GLTFLoader built it (three.js's
 * MeshStandardMaterial / MeshPhysicalMaterial, the file's own textures, alpha mode and sidedness), with
 * one fix: these exports repeat the base colour in the emissive slot (a bake trick for unlit
 * viewers), which would make every surface glow flat. A genuine emissive texture is kept. Meshes
 * without a glTF material (card clip copies the viewer adds) are hidden.
 */
function makeStandardMaterial( gltf ) {

	if ( ! gltf ) {

		const m = new THREE.MeshBasicNodeMaterial();
		m.visible = false;
		return m;

	}

	const m = gltf.clone();
	const sameImage = m.emissiveMap && m.map && ( m.emissiveMap === m.map || m.emissiveMap.source === m.map.source );
	if ( sameImage ) {

		m.emissiveMap = null;
		m.emissive.setRGB( 0, 0, 0 );

	}

	m.userData.role = 'standard';
	return m;

}

function makeDebugMaterial( mode, orig ) {

	const hidden = orig.userData.role === 'eyeOcclusion';
	let m;
	switch ( mode ) {

		case 'clay':
			m = new THREE.MeshPhysicalNodeMaterial( { color: 0xb9b4ae, roughness: 0.6, metalness: 0, normalMap: orig.normalMap || null } );
			if ( orig.normalScale ) m.normalScale.copy( orig.normalScale );
			break;
		case 'albedo':
			m = new THREE.MeshBasicNodeMaterial( { map: orig.map || null, color: orig.color ?? 0xffffff } );
			break;
		case 'normals': {

			m = new THREE.MeshBasicNodeMaterial();
			const nv = orig.normalMap ? normalMapNode( texture( orig.normalMap ), orig.normalScale ) : normalView;
			m.colorNode = vec4( nv.mul( 0.5 ).add( 0.5 ), 1 );
			break;

		}

		case 'wireframe':
			m = new THREE.MeshBasicNodeMaterial( { color: 0x9fb4c8, wireframe: true } );
			break;
		default:
			m = orig;

	}

	if ( orig.alphaHash ) {

		// strand cards: keep their coverage in albedo view, hide them in the analysis views
		if ( mode === 'albedo' ) {

			m.alphaHash = true;
			m.opacity = orig.opacity;

		} else if ( mode !== 'wireframe' ) {

			m.visible = false;

		}

	}

	if ( hidden ) m.visible = false;
	m.side = orig.side;
	return m;

}
