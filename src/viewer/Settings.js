import { skinParams } from './materials/SkinMaterial.js';
import { eyeParams } from './materials/EyeMaterial.js';
import { clothParams } from './materials/ClothMaterial.js';
import { teethParams } from './materials/TeethMaterial.js';
import { lashParams } from './materials/LashMaterial.js';
import { hairParams, browParams, lashStrandParams, beardParams, mustacheParams } from './hair/HairStrands.js';

/**
 * Per-character settings: a plain JSON snapshot of everything the panel controls (lighting,
 * backdrop, materials, hair, post processing, animation), so it can be saved to
 * Settings/<Model>.json and re-applied when that character loads.
 */
// 2: facial grooms (brows / beard / moustache) got a Distance LOD toggle; in version 1 files their
// `lod: false` was just the old built-in default (no UI), so it isn't applied
export const SETTINGS_VERSION = 2;

const POST_UNIFORMS = [ 'bloomStrength', 'vignette', 'grain', 'focalLength', 'bokehScale', 'sharpness', 'saturation', 'hue', 'contrast' ];
const GROOM_UNIFORMS = [ 'color', 'tipColor', 'tipBlend', 'variation', 'widthScale', 'shine' ];

// uniform value <-> JSON (colours as sRGB hex, vectors as arrays)
const dump = ( v ) => v?.isColor ? '#' + v.getHexString() : v?.isVector3 ? v.toArray() : v;
function load( u, v ) {

	if ( v === undefined || v === null ) return;
	if ( u.value?.isColor ) u.value.set( v );
	else if ( u.value?.isVector3 ) u.value.fromArray( v );
	else u.value = v;

}

const dumpUniforms = ( params, keys = Object.keys( params ) ) => Object.fromEntries( keys.map( ( k ) => [ k, dump( params[ k ].value ) ] ) );
const loadUniforms = ( params, data = {} ) => {

	for ( const [ k, v ] of Object.entries( data ) ) if ( params[ k ] ) load( params[ k ], v );

};

function captureGroom( layer, params ) {

	if ( ! layer ) return null;
	return {
		enabled: layer.enabled,
		groom: layer.current?.name ?? null,
		melanin: layer.melanin,
		redness: layer.redness,
		density: layer.density,
		lod: layer.lod,
		followMorphs: layer.followMorphs,
		// strand simulation (scalp hair only; HairSim.js)
		...( layer.simParams ? { followGuides: layer.simulation, simulate: layer.simulate, sim: { ...layer.simParams } } : {} ),
		...dumpUniforms( params, GROOM_UNIFORMS )
	};

}

const CARD_UNIFORMS = [ 'colorSource', 'tint', 'brightness', 'shine', 'specular', 'jitter', 'volume', 'clip', 'coverage' ];

function captureCards( set ) {

	if ( ! set?.meshes.length ) return null;
	return { melanin: set.melanin, redness: set.redness, clipLayer: set.clipLayer, blendLayer: set.blendLayer, ...dumpUniforms( set.params, CARD_UNIFORMS ) };

}

function applyCards( cards, set, c ) {

	if ( ! set || ! c ) return;
	cards.setMelanin( set, c.melanin ?? set.melanin, c.redness ?? set.redness );
	if ( c.clipLayer !== undefined ) cards.setLayer( set, 'clip', c.clipLayer );
	if ( c.blendLayer !== undefined ) cards.setLayer( set, 'blend', c.blendLayer );
	loadUniforms( set.params, Object.fromEntries( CARD_UNIFORMS.map( ( k ) => [ k, c[ k ] ] ) ) );

}

async function applyGroom( layer, params, g, { applyLod = true } = {} ) {

	if ( ! layer || ! g ) return;
	// strand simulation (scalp hair): set before loading, both flags are read by load()
	let reload = false;
	if ( layer.simParams ) {

		if ( g.sim ) Object.assign( layer.simParams, g.sim );
		const simulate = g.simulate ?? false, follow = ( g.followGuides ?? false ) || simulate;
		reload = simulate !== layer.simulate || follow !== layer.simulation;
		layer.simulate = simulate;
		layer.simulation = follow;

	}

	if ( g.groom && g.groom !== layer.current?.name ) {

		const entry = layer.available().find( ( e ) => e.name === g.groom );
		if ( entry ) {

			await layer.load( entry );
			reload = false;

		}

	}

	if ( reload && layer.current ) await layer.load( layer.current );

	if ( g.followMorphs !== undefined && g.followMorphs !== layer.followMorphs ) await layer.setFollowMorphs( g.followMorphs );

	layer.setEnabled( g.enabled ?? true );
	if ( g.melanin !== undefined ) layer.melanin = g.melanin;
	if ( g.redness !== undefined ) layer.redness = g.redness;
	if ( g.density !== undefined ) layer.density = g.density;
	if ( g.lod !== undefined && applyLod ) layer.lod = g.lod;
	// explicit colours win over melanin (they may have been picked by hand)
	loadUniforms( params, Object.fromEntries( GROOM_UNIFORMS.map( ( k ) => [ k, g[ k ] ] ) ) );

}

/** Snapshot of the viewer's current look + animation settings. */
export function captureSettings( viewer ) {

	const { studio, post, character: ch, hair } = viewer;
	return {
		version: SETTINGS_VERSION,
		quality: viewer.quality,
		lighting: {
			preset: studio.presetKey,
			rotation: studio.rotation,
			lightScale: studio.lightScale,
			lights: studio.getLightEdits(), // per light of the preset: direction, intensity, temperature
			environment: viewer.scene.environmentIntensity,
			exposure: viewer.renderer.toneMappingExposure,
			toneMapping: viewer.toneMappingKey,
			shadowSoftness: studio.shadowSoftness,
			aim: studio.aimMode, // lights aim at the 'head' bone or the 'body' centre
			floorShadow: studio.floor.material.opacity,
			backgroundTop: dump( studio.bgTop.value ),
			backgroundBottom: dump( studio.bgBottom.value )
		},
		character: {
			expression: ch.expressionName ?? 'neutral',
			jawOpen: ch.expressionTarget?.jawOpen ?? 0,
			turntableSpeed: viewer.turntableSpeed,
			fov: viewer.camera.fov,
			skinNormalStrength: ch.skinNormalStrength
		},
		skin: dumpUniforms( skinParams ),
		eyes: dumpUniforms( eyeParams ),
		cloth: dumpUniforms( clothParams ),
		teeth: dumpUniforms( teethParams ),
		lashes: dumpUniforms( lashParams ),
		hair: captureGroom( hair, hairParams ),
		brows: captureGroom( hair?.brows, browParams ),
		lashStrands: captureGroom( hair?.lashes, lashStrandParams ), // `lashes` is the card material
		beard: captureGroom( hair?.beard, beardParams ),
		mustache: captureGroom( hair?.mustache, mustacheParams ),
		cards: viewer.hairCards ? { hair: captureCards( viewer.hairCards.sets.hair ), facial: captureCards( viewer.hairCards.sets.facial ) } : null,
		// on/off switches and values are kept apart (both have a "grain" and a "vignette")
		post: { settings: { ...post.settings }, uniforms: dumpUniforms( post.uniforms, POST_UNIFORMS ) },
		animation: {
			clip: ch.current?.name ?? null, // null = rest pose
			speed: ch.speed ?? 1,
			crossfade: ch.crossfade ?? 0.4,
			loop: ch.loop ?? true,
			paused: ch.action?.paused ?? false,
			faceIdle: ch.alive,
			face: ch.face ? { clip: ch.face.entry.name, speed: ch.face.speed, loop: ch.face.loop, paused: ch.face.paused } : { clip: null }
		}
	};

}

/**
 * Applies a snapshot (missing sections / keys keep their current values).
 * @param {object} options.animations the animation entries ({ url, name, fileName }) to resolve the clip by name
 * @param {object} options.faceAnimations the face animation entries ({ url, name })
 */
export async function applySettings( viewer, s, { animations = [], faceAnimations = [] } = {} ) {

	if ( ! s ) return;
	const { studio, post, character: ch, hair } = viewer;

	if ( s.quality && s.quality !== viewer.quality ) viewer.setQuality( s.quality );

	const L = s.lighting;
	if ( L ) {

		// the preset resets exposure, tone mapping, vignette, backdrop and the skin look, so it goes first
		if ( L.preset && L.preset !== studio.presetKey ) await viewer.setLightPreset( L.preset );
		if ( L.rotation !== undefined ) studio.setRotation( L.rotation );
		if ( L.lightScale !== undefined ) studio.setLightScale( L.lightScale );
		if ( L.lights ) studio.setLightEdits( L.lights );
		if ( L.environment !== undefined ) viewer.scene.environmentIntensity = L.environment;
		if ( L.exposure !== undefined ) viewer.renderer.toneMappingExposure = L.exposure;
		if ( L.toneMapping ) viewer.setToneMapping( L.toneMapping );
		if ( L.shadowSoftness !== undefined ) studio.setShadowSoftness( L.shadowSoftness );
		studio.setAimMode( L.aim ?? 'head' );
		if ( L.floorShadow !== undefined ) studio.floor.material.opacity = L.floorShadow;
		if ( L.backgroundTop ) studio.bgTop.value.set( L.backgroundTop );
		if ( L.backgroundBottom ) studio.bgBottom.value.set( L.backgroundBottom );

	}

	loadUniforms( skinParams, s.skin );
	loadUniforms( eyeParams, s.eyes );
	loadUniforms( clothParams, s.cloth );
	loadUniforms( teethParams, s.teeth );
	loadUniforms( lashParams, s.lashes );

	const C = s.character;
	if ( C ) {

		if ( C.expression ) ch.setExpression( C.expression );
		if ( C.jawOpen !== undefined ) ch.setMorph( 'jawOpen', C.jawOpen );
		if ( C.turntableSpeed !== undefined ) viewer.turntableSpeed = C.turntableSpeed;
		if ( C.fov !== undefined ) viewer.setFov( C.fov );
		if ( C.skinNormalStrength !== undefined ) ch.setSkinNormalStrength( C.skinNormalStrength );

	}

	await applyGroom( hair, hairParams, s.hair );
	const facialLod = { applyLod: ( s.version ?? 1 ) >= 2 };
	await applyGroom( hair?.brows, browParams, s.brows, facialLod );
	await applyGroom( hair?.lashes, lashStrandParams, s.lashStrands, facialLod );
	await applyGroom( hair?.beard, beardParams, s.beard, facialLod );
	await applyGroom( hair?.mustache, mustacheParams, s.mustache, facialLod );
	if ( s.cards && viewer.hairCards ) {

		applyCards( viewer.hairCards, viewer.hairCards.sets.hair, s.cards.hair );
		applyCards( viewer.hairCards, viewer.hairCards.sets.facial, s.cards.facial );

	}

	if ( s.post ) {

		for ( const k of Object.keys( post.settings ) ) if ( s.post.settings?.[ k ] !== undefined ) post.settings[ k ] = s.post.settings[ k ];
		loadUniforms( post.uniforms, Object.fromEntries( POST_UNIFORMS.map( ( k ) => [ k, s.post.uniforms?.[ k ] ] ) ) );
		post.rebuild();

	}

	// static test models (scripts/strip-glb.mjs --static) keep their bind pose: no clips, no face idle
	const A = ch.staticPose ? null : s.animation;
	if ( A ) {

		if ( A.speed !== undefined ) ch.setSpeed( A.speed );
		if ( A.crossfade !== undefined ) ch.crossfade = A.crossfade;
		if ( A.loop !== undefined ) ch.setLoop( A.loop );
		if ( A.faceIdle !== undefined ) ch.alive = A.faceIdle;
		if ( A.clip !== undefined && A.clip !== ( ch.current?.name ?? null ) ) {

			const entry = A.clip === null ? null : animations.find( ( e ) => e.name === A.clip );
			if ( entry !== undefined ) await viewer.playAnimation( entry, { fade: 0 } );

		}

		if ( A.paused !== undefined ) ch.setPaused( A.paused );
		if ( A.face ) {

			const entry = A.face.clip ? faceAnimations.find( ( e ) => e.name === A.face.clip ) : null;
			if ( ( entry ?? null ) !== ( ch.face?.entry ?? null ) ) {

				if ( entry ) await ch.playFace( entry, { loop: A.face.loop ?? true, speed: A.face.speed ?? 1 } );
				else ch.stopFace();

			}

			if ( ch.face ) Object.assign( ch.face, { speed: A.face.speed ?? ch.face.speed, loop: A.face.loop ?? ch.face.loop, paused: A.face.paused ?? false } );

		}

	}

	viewer.emit( 'settings' );

}
