import * as THREE from 'three/webgpu';
import { Output, Mp4OutputFormat, StreamTarget, BufferTarget, EncodedVideoPacketSource, EncodedPacket } from 'mediabunny';
import { skinParams, SKIN_ROUGHNESS_REF } from './materials/SkinMaterial.js';
import { hairParams, melaninColor } from './hair/HairStrands.js';

/**
 * Deterministic video capture for demo footage.
 *
 * A shot is rendered frame by frame on a fixed timestep (not in real time), so the result is a clean
 * 60 fps whatever the machine manages, TRAA converges as it does live, and every take of a shot
 * (e.g. `lit` and `standard` for a split screen) has the same camera path, body / face animation,
 * blinks and gaze. Frames go straight from the canvas into WebCodecs' H.264 encoder and an MP4
 * (mediabunny); in dev the file streams to Video/Captures/ through the dev server (vite.config.js),
 * a static build downloads it.
 *
 * Shot (plain object, or a JSON file in Video/Shots/):
 *   {
 *     name: '03_skin',             // file name: <name>_<take>.mp4
 *     config: 'Testing',           // optional: refuse to record under another config (page mode)
 *     model: 'Pia',                // optional: load this character first (name or file name)
 *     animation: 'MetaHuman Idle', // optional: body clip to play (null = rest pose), else as is
 *     takes: [ 'lit', 'standard' ],// one file each: a render mode, or { name, mode, post } (below)
 *     duration: 6,                 // seconds
 *     fps: 60, width: 1920, height: 1080, bitrate: 40e6,
 *     quality: 'ultra',            // the viewer quality for the take (Performance tab), else as is
 *     supersample: 2,              // render at 2× and scale down to the video size (default: 2 on
 *                                  // Ultra, which renders above 1× live too, else 1)
 *     animationTime: 0,            // where the body clip (and its synced face) starts, seconds
 *     seed: 1,                     // blink / gaze timing
 *     rotation: 0,                 // character yaw at the start, degrees
 *     turntable: 0,                // degrees per second
 *     expression: 'neutral',       // at the start (default: neutral)
 *     lightRotation: 200,          // the light rig's rotation (degrees), or keys:
 *                                  // [ { t: 0, deg: 160 }, { t: 6, deg: 260, ease: 'linear' } ]
 *     warmup: 32,                  // still frames before frame 0, for TRAA / auto-exposure to settle
 *     camera: [                    // keyframes, eased in-out between them (ease per key, see ease())
 *       { t: 0, shot: 'face', azimuth: 35, elevation: 3, distance: 1 },
 *       { t: 6, shot: 'face', azimuth: 5, elevation: 2, distance: 0.8 },
 *       { t: 8, position: [ x, y, z ], target: [ x, y, z ] }    // absolute (recorder.key())
 *     ],
 *     follow: 'head',              // camera moves with the framed point as the head moves (tight close-ups)
 *     events: [ { t: 3, mode: 'standard' }, { t: 4, expression: 'smile' } ],
 *     params: [                    // look settings changed during the shot (the panel's sliders)
 *       { key: 'skin.sssStrength', label: 'SSS amount', min: 0, max: 1,
 *         keys: [ { t: 1, value: 0.57 }, { t: 3, value: 0 } ] }   // or a fixed value
 *     ],
 *     sliders: { title: 'Skin', from: 0.5, to: 11.5 }  // draw the params as a slider panel
 *   }
 * Param keys: skin.<uniform> (sssStrength, backScatter, albedoGain, specular, saturation, contrast,
 * cavity, poreDetail, envSpecular), skin.scatter and skin.roughness (as the panel shows them),
 * hair.melanin / hair.redness (move the config's colours along the panel's melanin ramp) and
 * hair.<uniform> (shine, tipBlend, variation, widthScale). They are put back after each take.
 * A take object `{ name: 'noscatter', mode: 'lit', post: { skinScatter: false } }` records with
 * those post settings (PostFX.settings keys) and puts them back afterwards.
 * Shot keys: `shot` = body / upper / face (the toolbar's framings), azimuth / elevation in degrees
 * around its target (default: the shot's own), `distance` × the shot's distance, optional
 * `offset: [ x, y, z ]` (metres) added to the target.
 */
export class Recorder {

	constructor( viewer, { loadModel = null, playAnimation = null, setRenderMode = null, config = null } = {} ) {

		this.viewer = viewer;
		this.loadModel = loadModel; // async ( name ) => …, from main.js (applies the shared config)
		this.playAnimation = playAnimation; // async ( name | null ) => …, from main.js
		this.config = config; // the page's config (Default / Testing)
		this.setRenderMode = setRenderMode ?? ( ( mode ) => viewer.setRenderMode( mode ) );
		this.busy = false;
		this._abort = false;
		window.addEventListener( 'keydown', ( e ) => {

			if ( this.busy && e.key === 'Escape' ) this._abort = true;

		} );

	}

	/** The current camera as an absolute keyframe, to paste into a shot's `camera` list. */
	key( t = 0 ) {

		const r = ( v ) => v.toArray().map( ( x ) => + x.toFixed( 4 ) );
		return { t, position: r( this.viewer.camera.position ), target: r( this.viewer.controls.target ) };

	}

	/**
	 * Records every take of a shot; resolves with the saved files. Esc aborts. `overrides` replace
	 * shot fields, e.g. a quick draft: { width: 480, height: 270, fps: 30, name: 'draft_x' }.
	 */
	async record( shot, overrides = {} ) {

		shot = { ...shot, ...overrides };
		if ( this.busy ) throw new Error( 'Already recording' );
		if ( shot.config && this.config && shot.config !== this.config ) {

			throw new Error( `"${shot.name}" is set up for the ${shot.config} config, this page uses ${this.config}: open it with ?mode=${shot.config === 'Testing' ? 'testing' : 'viewer'}` );

		}

		this.busy = true;
		this._abort = false;
		const files = [];
		try {

			if ( shot.model && this.loadModel ) await this.loadModel( shot.model );
			if ( shot.animation !== undefined && this.playAnimation ) await this.playAnimation( shot.animation );
			const takes = shot.takes?.length ? shot.takes : [ this.viewer.renderMode ];
			for ( const take of takes ) {

				if ( this._abort ) break;
				files.push( await this._take( shot, take ) );

			}

		} finally {

			this.busy = false;
			this._overlay( null );

		}

		return files;

	}

	async _take( shot, take ) {

		take = typeof take === 'string' ? { name: take, mode: take } : { mode: 'lit', ...take, name: take.name ?? take.mode ?? 'lit' };
		const v = this.viewer, renderer = v.renderer, ch = v.character;
		if ( ! ch.root ) throw new Error( 'No character loaded' );

		const fps = shot.fps ?? 60;
		const width = even( shot.width ?? 1920 ), height = even( shot.height ?? 1080 );
		const frames = Math.round( ( shot.duration ?? 5 ) * fps );
		const warmup = shot.warmup ?? 32;
		const fileName = `${safe( shot.name ?? 'shot' )}_${safe( take.name )}.mp4`;

		// ---- encoder + muxer
		const codec = await pickCodec( width, height, fps, shot.bitrate ?? 40e6 );
		const save = await openSink( fileName );
		const output = new Output( { format: new Mp4OutputFormat( { fastStart: save.fastStart } ), target: save.target } );
		const source = new EncodedVideoPacketSource( 'avc' );
		output.addVideoTrack( source, { frameRate: fps } );
		await output.start();
		let writing = Promise.resolve();
		let failed = null;
		const encoder = new VideoEncoder( {
			output: ( chunk, meta ) => {

				writing = writing.then( () => source.add( EncodedPacket.fromEncodedChunk( chunk ), meta ) );

			},
			error: ( e ) => failed = e
		} );
		encoder.configure( codec );

		// ---- freeze the live viewer and put the scene in the shot's start state
		const saved = {
			quality: v.quality, mode: v.renderMode, clock: v.clock, turntable: v.turntable, rotation: ch.root.rotation.y,
			pixelRatio: renderer.getPixelRatio(), camAnim: v.camAnim,
			position: v.camera.position.clone(), target: v.controls.target.clone(), gizmo: v.lightGizmo?.enabled,
			lightRotation: v.studio.rotation, expression: ch.expressionName ?? 'neutral', post: { ...v.post.settings }
		};
		renderer.setAnimationLoop( null );
		// three's requestAnimationFrame loop keeps running without a callback and advances the node
		// frame id on every display refresh, so the per-frame noise phase would depend on how long
		// each frame took to encode: stop it, the recorder steps the frame id itself
		renderer._animation.stop();
		if ( shot.quality && shot.quality !== v.quality ) v.setQuality( shot.quality ); // sets its post settings too
		// animated look settings, with their values before the take
		const params = ( shot.params ?? [] ).map( ( p ) => {

			const access = lookParam( v, p.key );
			return { ...p, ...access, start: access.get(), track: keyTrack( p.keys ?? p.value, 'value' ) };

		} );
		// supersampling: the canvas renders at ss × the video size and each frame is scaled down (and
		// the slider panel is drawn over it)
		const ss = shot.supersample ?? ( v.quality === 'ultra' ? 2 : 1 );
		const scaled = ss === 1 && ! shot.sliders ? null : new OffscreenCanvas( width, height );
		const scaledContext = scaled?.getContext( '2d', { alpha: false } );
		if ( scaledContext ) scaledContext.imageSmoothingQuality = 'high';
		v.fixedSize = { width, height };
		renderer.setPixelRatio( ss );
		v.resize();
		v.turntable = false;
		v.camAnim = null;
		// OrbitControls clamps the distance to its limits on every update: a close-up would stop at
		// minDistance (~20 cm)
		saved.limits = [ v.controls.minDistance, v.controls.maxDistance ];
		v.controls.minDistance = 0;
		v.controls.maxDistance = Infinity;
		if ( v.lightGizmo?.setEnabled ) v.lightGizmo.setEnabled( false );
		this.setRenderMode( take.mode );
		if ( take.post ) {

			Object.assign( v.post.settings, take.post );
			v.post.rebuild();

		}

		ch.setExpression( shot.expression ?? 'neutral' );
		const light = keyTrack( shot.lightRotation, 'deg' );
		const clock = new FixedClock();
		v.clock = clock;
		v.virtualNow = 0;
		ch.resetIdle( mulberry32( shot.seed ?? 1 ), shot.animationTime ?? 0 );
		ch.root.rotation.y = ( shot.rotation ?? 0 ) * Math.PI / 180;
		for ( const layer of [ v.hair, ...( v.hair.facialLayers ?? [] ) ] ) {

			layer._lodFraction = NaN; // snap the strand LOD instead of easing from the live view
			layer._lodTime = 0;

		}

		let path = null;
		const events = [ ...( shot.events ?? [] ) ].sort( ( a, b ) => a.t - b.t );
		const step = 1000 / fps;
		const draw = ( ms ) => {

			const t = ms / 1000;
			while ( events.length && events[ 0 ].t <= t ) this._event( events.shift() );
			path?.apply( t );
			ch.root.rotation.y = ( ( shot.rotation ?? 0 ) + ( shot.turntable ?? 0 ) * t ) * Math.PI / 180;
			if ( light ) v.studio.setRotation( light( t ) );
			for ( const p of params ) if ( p.track ) p.set( p.track( t ) );
			v.virtualNow = ms;
			const nf = renderer._nodes.nodeFrame;
			nf.update(); // the animation loop's per-frame step: without it the passes don't re-render
			renderer.info.frame = nf.frameId;
			v.frame( ms );

		};

		try {

			// one frame in the start pose first: the shot framings are taken from the skinned eyes'
			// bounds, i.e. the bones and blendshapes as last rendered, which were the live pose
			draw( 0 );
			path = new CameraPath( v, shot.camera ?? [ { t: 0, shot: 'upper' } ], shot.follow === 'head' ? ch.bones?.head : null );

			// still frames at t = 0: TRAA history, the strand LOD and the shadow maps settle. The TRAA
			// jitter sequence restarts so every take samples the same sub-pixel offsets.
			if ( v.post.traaPass ) v.post.traaPass._jitterIndex = 0;
			// per-frame noise keyed to the frame id (GTAO: id % 6 and % 4, facial-hair dither: id % 192)
			// gets the same phase in every take: start on the next multiple of 192 (forward only, so
			// three's per-frame caches never see an id twice); SkinScatter counts its own frames
			const nf = renderer._nodes.nodeFrame;
			nf.frameId = Math.ceil( ( nf.frameId + 2 ) / 192 ) * 192 - 1;
			if ( v.post.skinScatter ) v.post.skinScatter.frame.value = 63; // its update() runs before use: 0
			for ( let i = 0; i < warmup; i ++ ) draw( 0 );
			await renderer.backend.device?.queue.onSubmittedWorkDone();

			for ( let i = 0; i < frames; i ++ ) {

				if ( this._abort ) throw new Error( 'Recording aborted' );
				if ( failed ) throw failed;
				draw( i * step );
				// read the canvas in the same task as the draw: once the task ends the WebGPU canvas
				// texture is presented and reading it gives an empty frame
				if ( scaled ) scaledContext.drawImage( renderer.domElement, 0, 0, width, height );
				if ( shot.sliders ) drawSliders( scaledContext, width, shot.sliders, params, i / fps );
				const image = scaled ?? renderer.domElement;
				shot.onFrame?.( i, image ); // tests: read the frame (same task)
				const frame = new VideoFrame( image, { timestamp: Math.round( i * 1e6 / fps ), duration: Math.round( 1e6 / fps ) } );
				encoder.encode( frame, { keyFrame: i % ( fps * 2 ) === 0 } );
				frame.close();
				this._overlay( `● ${fileName}  ${i + 1} / ${frames}  (Esc stops)` );
				await renderer.backend.device?.queue.onSubmittedWorkDone();
				while ( encoder.encodeQueueSize > 4 ) await new Promise( ( r ) => encoder.addEventListener( 'dequeue', r, { once: true } ) );
				if ( i % 30 === 29 ) await writing; // keep the upload from piling up

			}

			await encoder.flush();
			await writing;
			if ( failed ) throw failed;
			await output.finalize();
			const result = await save.finish();
			console.log( `[Recorder] ${result} (${frames} frames, ${width}×${height} @ ${fps}, ${v.quality}, ${ss}× supersampled)` );
			return result;

		} catch ( e ) {

			await output.cancel().catch( () => {} );
			throw e;

		} finally {

			if ( encoder.state !== 'closed' ) encoder.close();
			// back to the live viewer
			v.clock = saved.clock;
			v.virtualNow = null;
			for ( const p of [ ...params ].reverse() ) p.set( p.start );
			const qualityChanged = v.quality !== saved.quality;
			if ( qualityChanged ) v.setQuality( saved.quality );
			v.fixedSize = null;
			renderer.setPixelRatio( saved.pixelRatio );
			v.resize();
			v.turntable = saved.turntable;
			ch.root.rotation.y = saved.rotation;
			ch.random = Math.random;
			ch.setExpression( saved.expression );
			v.studio.setRotation( saved.lightRotation );
			if ( take.post || qualityChanged ) {

				Object.assign( v.post.settings, saved.post );
				v.post.rebuild();

			}

			[ v.controls.minDistance, v.controls.maxDistance ] = saved.limits;
			v.camera.position.copy( saved.position );
			v.controls.target.copy( saved.target );
			v.controls.update();
			if ( v.lightGizmo?.setEnabled ) v.lightGizmo.setEnabled( saved.gizmo );
			this.setRenderMode( saved.mode );
			renderer._animation.start();
			renderer.setAnimationLoop( ( t ) => v.frame( t ) );

		}

	}

	_event( e ) {

		if ( e.mode ) this.setRenderMode( e.mode );
		if ( e.expression ) this.viewer.character.setExpression( e.expression );
		if ( e.lightRotation !== undefined ) this.viewer.studio.setRotation( e.lightRotation );

	}

	_overlay( text ) {

		if ( ! this._el ) {

			this._el = document.createElement( 'div' );
			Object.assign( this._el.style, {
				position: 'fixed', left: '12px', bottom: '12px', zIndex: 1000, padding: '6px 10px',
				font: '12px system-ui, sans-serif', color: '#fff', background: 'rgba(180, 20, 20, 0.85)',
				borderRadius: '6px', pointerEvents: 'none'
			} );
			document.body.append( this._el );

		}

		this._el.hidden = ! text;
		if ( text ) this._el.textContent = text;

	}

}

/** Camera keyframes → position / target at time t (seconds). */
class CameraPath {

	constructor( viewer, keys, follow = null ) {

		const box = viewer.bounds;
		// follow: an object (the head bone) the framed point is carried by. Each frame the target moves
		// to where the head's movement since the start (turns and nods included) has taken that point,
		// and the camera moves with it without turning, so the point stays where it was in the frame.
		// The bone's matrix is the last rendered frame's, one frame behind: at idle speeds under a
		// millimetre
		this.follow = follow;
		this._startInverse = follow ? follow.matrixWorld.clone().invert() : null;
		this._carry = new THREE.Matrix4();
		this._point = new THREE.Vector3();
		this.camera = viewer.camera;
		this.controls = viewer.controls;
		this.keys = [ ...keys ].sort( ( a, b ) => a.t - b.t ).map( ( k ) => {

			if ( k.position ) {

				const target = new THREE.Vector3().fromArray( k.target ?? box.getCenter( new THREE.Vector3() ).toArray() );
				const d = new THREE.Vector3().fromArray( k.position ).sub( target );
				const distance = d.length();
				return {
					t: k.t, ease: k.ease, target, distance,
					azimuth: Math.atan2( d.x, d.z ) * 180 / Math.PI,
					elevation: Math.asin( THREE.MathUtils.clamp( d.y / distance, - 1, 1 ) ) * 180 / Math.PI
				};

			}

			const view = viewer.shotView( k.shot ?? 'upper' );
			if ( ! view ) throw new Error( 'No character loaded' );
			const target = view.target.clone();
			if ( k.offset ) target.add( new THREE.Vector3().fromArray( k.offset ) );
			return {
				t: k.t, ease: k.ease, target,
				distance: view.distance * ( k.distance ?? 1 ),
				azimuth: k.azimuth ?? view.azimuth,
				elevation: k.elevation ?? view.elevation
			};

		} );
		if ( ! this.keys.length ) throw new Error( 'A shot needs at least one camera key' );
		this._target = new THREE.Vector3();

	}

	apply( t ) {

		const keys = this.keys;
		let a = keys[ 0 ], b = a;
		for ( let i = 0; i < keys.length; i ++ ) {

			if ( keys[ i ].t <= t ) a = b = keys[ i ];
			if ( keys[ i ].t > t ) {

				b = keys[ i ];
				break;

			}

		}

		let k = b === a ? 0 : ( t - a.t ) / ( b.t - a.t );
		k = ease( k, a.ease );
		const lerp = ( x, y ) => x + ( y - x ) * k;
		const az = lerp( a.azimuth, b.azimuth ) * Math.PI / 180;
		const el = lerp( a.elevation, b.elevation ) * Math.PI / 180;
		const dist = lerp( a.distance, b.distance );
		const target = this._target.lerpVectors( a.target, b.target, k );
		if ( this.follow ) {

			this._carry.multiplyMatrices( this.follow.matrixWorld, this._startInverse );
			target.copy( this._point.copy( target ).applyMatrix4( this._carry ) );

		}
		this.camera.position.set(
			Math.sin( az ) * Math.cos( el ), Math.sin( el ), Math.cos( az ) * Math.cos( el )
		).multiplyScalar( dist ).add( target );
		this.controls.target.copy( target );
		this.camera.lookAt( target );

	}

}

/**
 * A look setting by key (see the shot format above) as { get, set }. hair.melanin / hair.redness
 * keep the config's own colours at the starting values and move them by the melanin ramp's change
 * from there, so the first frame matches the live look.
 */
function lookParam( viewer, key ) {

	const hair = viewer.hair;
	if ( key === 'hair.melanin' || key === 'hair.redness' ) {

		if ( ! hair ) throw new Error( `"${key}": no strand hair loaded` );
		const P = hair.params;
		const root = P.color.value.clone(), tip = P.tipColor.value.clone();
		const m0 = hair.melanin, r0 = hair.redness;
		const ramp0 = melaninColor( m0, r0 ), rampTip0 = melaninColor( m0 - hair.tipLighten, r0 );
		const a = new THREE.Color(), clamp = ( c ) => c.setRGB( Math.max( 0, c.r ), Math.max( 0, c.g ), Math.max( 0, c.b ) );
		const apply = ( m, r ) => {

			hair.melanin = m;
			hair.redness = r;
			clamp( P.color.value.copy( root ).add( melaninColor( m, r, a ) ).sub( ramp0 ) );
			clamp( P.tipColor.value.copy( tip ).add( melaninColor( m - hair.tipLighten, r, a ) ).sub( rampTip0 ) );

		};

		return key === 'hair.melanin'
			? { get: () => hair.melanin, set: ( x ) => apply( x, hair.redness ) }
			: { get: () => hair.redness, set: ( x ) => apply( hair.melanin, x ) };

	}

	if ( key === 'skin.scatter' ) return { get: () => skinParams.wrap.value.x / 0.42, set: ( x ) => skinParams.wrap.value.set( 0.42 * x, 0.16 * x, 0.08 * x ) };
	if ( key === 'skin.roughness' ) return { get: () => SKIN_ROUGHNESS_REF * skinParams.roughnessMul.value, set: ( x ) => skinParams.roughnessMul.value = x / SKIN_ROUGHNESS_REF };
	const [ group, name ] = key.split( '.' );
	const u = ( group === 'skin' ? skinParams : group === 'hair' ? hairParams : {} )[ name ];
	if ( typeof u?.value !== 'number' ) throw new Error( `Unknown param "${key}"` );
	return { get: () => u.value, set: ( x ) => u.value = x };

}

/**
 * The shot's params as a slider panel like the viewer's (right side, fades in at `from`, out at
 * `to`, `scale` × the default size); the slider that is moving is highlighted. Sizes are for
 * 1920 wide and scale with the video.
 */
function drawSliders( ctx, width, ui, params, t ) {

	const from = ui.from ?? 0, to = ui.to ?? Infinity, fade = 0.4;
	const alpha = Math.min( 1, Math.max( 0, ( t - from ) / fade ), Math.max( 0, ( to - t ) / fade ) );
	if ( alpha <= 0 ) return;
	const s = width / 1920 * ( ui.scale ?? 1.25 );
	const w = 440 * s, pad = 28 * s, row = 72 * s, head = 64 * s;
	const u = width / 1920; // ui.x / ui.y are in 1920-wide pixels
	const x = ui.x !== undefined ? ui.x * u : width - w - 80 * u, y = ( ui.y ?? 140 ) * u;
	const h = head + params.length * row + pad * 0.6;
	ctx.save();
	ctx.globalAlpha = alpha;
	ctx.fillStyle = 'rgba(16, 17, 20, 0.72)';
	ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
	ctx.lineWidth = 1.5 * s;
	ctx.beginPath();
	ctx.roundRect( x, y, w, h, 18 * s );
	ctx.fill();
	ctx.stroke();
	ctx.textBaseline = 'middle';
	ctx.fillStyle = 'rgba(233, 234, 236, 0.6)';
	ctx.font = `600 ${17 * s}px "Segoe UI", Inter, system-ui, sans-serif`;
	ctx.letterSpacing = `${1.6 * s}px`;
	ctx.fillText( ( ui.title ?? '' ).toUpperCase(), x + pad, y + head * 0.6 );
	ctx.letterSpacing = '0px';
	for ( let i = 0; i < params.length; i ++ ) {

		const p = params[ i ];
		const value = p.track ? p.track( t ) : p.start;
		const moving = p.track && Math.abs( p.track( t + 0.05 ) - p.track( t - 0.05 ) ) > 1e-4;
		const k = Math.min( 1, Math.max( 0, ( value - ( p.min ?? 0 ) ) / ( ( p.max ?? 1 ) - ( p.min ?? 0 ) ) ) );
		const top = y + head + i * row;
		ctx.font = `${22 * s}px "Segoe UI", Inter, system-ui, sans-serif`;
		ctx.fillStyle = moving ? '#ffffff' : 'rgba(233, 234, 236, 0.75)';
		ctx.textAlign = 'left';
		ctx.fillText( p.label ?? p.key, x + pad, top + 16 * s );
		ctx.textAlign = 'right';
		ctx.fillStyle = moving ? '#e8b46a' : 'rgba(233, 234, 236, 0.6)';
		ctx.fillText( value.toFixed( 2 ), x + w - pad, top + 16 * s );
		// track, fill up to the value, knob
		const tx = x + pad, tw = w - 2 * pad, ty = top + 46 * s;
		ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
		ctx.beginPath();
		ctx.roundRect( tx, ty - 3 * s, tw, 6 * s, 3 * s );
		ctx.fill();
		ctx.fillStyle = '#e8b46a';
		ctx.beginPath();
		ctx.roundRect( tx, ty - 3 * s, Math.max( 6 * s, tw * k ), 6 * s, 3 * s );
		ctx.fill();
		if ( moving ) {

			ctx.fillStyle = 'rgba(232, 180, 106, 0.3)';
			ctx.beginPath();
			ctx.arc( tx + tw * k, ty, 20 * s, 0, Math.PI * 2 );
			ctx.fill();

		}

		ctx.fillStyle = moving ? '#ffffff' : '#e8b46a';
		ctx.beginPath();
		ctx.arc( tx + tw * k, ty, ( moving ? 12 : 10 ) * s, 0, Math.PI * 2 );
		ctx.fill();

	}

	ctx.restore();

}

/**
 * Easing of a key's segment (set on its earlier key): 'linear' constant speed, 'in' starts slow and
 * speeds up, 'out' slows down at the end, otherwise (default) slow at both ends.
 */
function ease( k, type ) {

	if ( type === 'linear' ) return k;
	if ( type === 'in' ) return k * k;
	if ( type === 'out' ) return 1 - ( 1 - k ) * ( 1 - k );
	return k * k * ( 3 - 2 * k );

}

/**
 * A number, or keys [ { t, <field>, ease } ] eased between them (see ease()), as a function of time;
 * null when not given.
 */
function keyTrack( value, field ) {

	if ( value === undefined || value === null ) return null;
	if ( typeof value === 'number' ) return () => value;
	const keys = [ ...value ].sort( ( a, b ) => a.t - b.t );
	return ( t ) => {

		let i = 0;
		while ( i < keys.length - 1 && keys[ i + 1 ].t <= t ) i ++;
		const a = keys[ i ], b = keys[ Math.min( i + 1, keys.length - 1 ) ];
		if ( b === a || t <= a.t ) return a[ field ];
		let k = Math.min( 1, ( t - a.t ) / ( b.t - a.t ) );
		k = ease( k, a.ease );
		return a[ field ] + ( b[ field ] - a[ field ] ) * k;

	};

}

/** Viewer.clock stand-in fed with the recording's own timestamps (ms). */
class FixedClock {

	constructor() {

		this._prev = 0;
		this._delta = 0;
		this._elapsed = 0;

	}

	update( ms ) {

		this._delta = ( ms - this._prev ) / 1000;
		this._prev = ms;
		this._elapsed = ms / 1000;
		return this;

	}

	getDelta() {

		return this._delta;

	}

	getElapsed() {

		return this._elapsed;

	}

}

/** The best H.264 profile / level the browser's encoder takes for this size and rate. */
async function pickCodec( width, height, framerate, bitrate ) {

	const base = { width, height, framerate, bitrate, bitrateMode: 'variable', latencyMode: 'quality', avc: { format: 'avc' } };
	// High profile, levels 5.2 / 5.1 / 4.2 (4.2 is enough for 1080p60)
	for ( const codec of [ 'avc1.640034', 'avc1.640033', 'avc1.64002A', 'avc1.4D0034' ] ) {

		const config = { ...base, codec };
		if ( ( await VideoEncoder.isConfigSupported( config ) ).supported ) return config;

	}

	throw new Error( `No H.264 encoder for ${width}×${height} @ ${framerate} fps in this browser` );

}

/**
 * Where the MP4 goes. Dev: streamed in chunks to the dev server (POST /__video), which writes
 * Video/Captures/<file>; the MP4's index is written last (fastStart false), so memory stays flat
 * for long shots. Static build: kept in memory and downloaded.
 */
async function openSink( fileName ) {

	if ( import.meta.env.DEV ) {

		const url = ( pos, create ) => `/__video?file=${encodeURIComponent( fileName )}&pos=${pos}${create ? '&create=1' : ''}`;
		const res = await fetch( url( 0, true ), { method: 'POST', body: new Uint8Array( 0 ) } );
		if ( ! res.ok ) throw new Error( `Can't write ${fileName}: ${await res.text()}` );
		let path = `Video/Captures/${fileName}`;
		const writable = new WritableStream( {
			async write( chunk ) {

				const r = await fetch( url( chunk.position ), { method: 'POST', body: chunk.data } );
				if ( ! r.ok ) throw new Error( `Writing ${fileName} failed: ${await r.text()}` );
				path = ( await r.json() ).path ?? path;

			}
		} );
		return {
			target: new StreamTarget( writable, { chunked: true, chunkSize: 8 * 1024 * 1024 } ),
			fastStart: false,
			finish: async () => path
		};

	}

	const target = new BufferTarget();
	return {
		target,
		fastStart: 'in-memory',
		finish: async () => {

			const a = document.createElement( 'a' );
			a.href = URL.createObjectURL( new Blob( [ target.buffer ], { type: 'video/mp4' } ) );
			a.download = fileName;
			a.click();
			setTimeout( () => URL.revokeObjectURL( a.href ), 10000 );
			return `${fileName} (downloaded, ${( target.buffer.byteLength / 1048576 ).toFixed( 1 )} MB)`;

		}
	};

}

function mulberry32( seed ) {

	let a = seed >>> 0;
	return () => {

		a = ( a + 0x6D2B79F5 ) >>> 0;
		let t = a;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};

}

const even = ( n ) => Math.max( 2, Math.round( n / 2 ) * 2 );
const safe = ( s ) => String( s ).replace( /[^\w.-]+/g, '_' );
