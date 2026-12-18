import * as THREE from 'three/webgpu';
import { screenUV, uniform, vec2, vec3, mix, smoothstep, positionLocal } from 'three/tsl';
import { temporalShadowFilter } from './ShadowFilter.js';

/**
 * Photographic studio: a procedural HDR environment made of soft boxes (rendered once
 * into a PMREM, so reflections show real light shapes like Unreal's HDRI backdrops),
 * matching shadow-casting direct lights, a shadow-catcher floor and a gradient backdrop.
 *
 * Every preset describes softboxes as { dir: [azimuthDeg, elevationDeg], size: [w, h], color, intensity }
 * and direct lights in the same angular convention, relative to the character's facing (+Z).
 */
export const LIGHT_PRESETS = {
	// Matches the Unreal Engine reference look: bright, frontal soft key from camera-left,
	// faithful albedo colours (Khronos Neutral tone mapping) and a flat charcoal backdrop.
	unreal: {
		label: 'Unreal',
		ambient: [ 0.16, 0.16, 0.16 ],
		envIntensity: 0.75,
		toneMapping: 'neutral',
		exposure: 1.85, // measured against the UE reference: jacket ≈ (205,169,122) vs (211,181,130)
		vignette: 0.1,
		shadowSoftness: 0.025,
		// Measured against the UE frame (face crop): median 107 vs 113, p99/p95 1.04 vs 1.04,
		// p95/p50 1.50 vs 1.55, same hue. The head map is a baked "complete" map with AO in it,
		// so the albedo lift mostly undoes that double darkening.
		skin: { albedoGain: 1.95, saturation: 0.92, roughnessMul: 1.45, specular: 0.4, lobeMix: 0.7, wrap: [ 0.5, 0.2, 0.1 ] },
		boxes: [
			{ dir: [ - 30, 25 ], size: [ 6, 6 ], color: [ 1, 0.98, 0.95 ], intensity: 3.2 },
			{ dir: [ 45, 10 ], size: [ 6, 6 ], color: [ 1, 1, 1 ], intensity: 1.4 },
			{ dir: [ 0, 80 ], size: [ 8, 8 ], color: [ 1, 1, 1 ], intensity: 1.2 },
			{ dir: [ 160, 30 ], size: [ 2, 6 ], color: [ 1, 1, 1 ], intensity: 2.5 }
		],
		lights: [
			{ dir: [ - 30, 30 ], color: 0xfff6ec, intensity: 8, shadow: true },
			{ dir: [ 40, 12 ], color: 0xffffff, intensity: 1.0 },
			{ dir: [ 160, 35 ], color: 0xffffff, intensity: 2.0 }
		],
		// Neutral's toe crushes darks, so this lands at ≈ #222 on screen like the UE backdrop
		backdrop: [ '#2e2e2e', '#2b2b2b' ]
	},
	studio: {
		label: 'Studio',
		toneMapping: 'agx',
		ambient: [ 0.06, 0.06, 0.065 ],
		envIntensity: 0.9,
		boxes: [
			{ dir: [ 40, 30 ], size: [ 3, 3 ], color: [ 1, 0.97, 0.92 ], intensity: 6 },
			{ dir: [ - 60, 15 ], size: [ 3, 4 ], color: [ 0.85, 0.9, 1 ], intensity: 1.6 },
			{ dir: [ 150, 25 ], size: [ 1, 5 ], color: [ 1, 1, 1 ], intensity: 7 },
			{ dir: [ - 150, 25 ], size: [ 1, 5 ], color: [ 1, 1, 1 ], intensity: 5 },
			{ dir: [ 0, 85 ], size: [ 5, 5 ], color: [ 1, 1, 1 ], intensity: 1.2 }
		],
		lights: [
			{ dir: [ 40, 30 ], color: 0xfff4e8, intensity: 2.6, shadow: true },
			{ dir: [ 150, 25 ], color: 0xffffff, intensity: 2.2 },
			{ dir: [ - 150, 25 ], color: 0xeef3ff, intensity: 1.6 }
		],
		backdrop: [ '#4a4d52', '#121315' ]
	},
	portrait: {
		label: 'Warm portrait',
		toneMapping: 'neutral',
		ambient: [ 0.07, 0.05, 0.04 ],
		envIntensity: 0.8,
		boxes: [
			{ dir: [ 35, 20 ], size: [ 4, 4 ], color: [ 1, 0.88, 0.74 ], intensity: 6 },
			{ dir: [ - 70, 5 ], size: [ 4, 4 ], color: [ 0.95, 0.85, 0.8 ], intensity: 0.9 },
			{ dir: [ - 140, 30 ], size: [ 1.2, 4 ], color: [ 1, 0.92, 0.8 ], intensity: 6 }
		],
		lights: [
			{ dir: [ 35, 20 ], color: 0xffe2c0, intensity: 3.0, shadow: true },
			{ dir: [ - 140, 30 ], color: 0xffeedd, intensity: 2.2 }
		],
		backdrop: [ '#4b3b33', '#130e0c' ]
	},
	rim: {
		label: 'Dramatic rim',
		toneMapping: 'agx',
		ambient: [ 0.02, 0.025, 0.03 ],
		envIntensity: 0.6,
		boxes: [
			{ dir: [ 130, 20 ], size: [ 1, 6 ], color: [ 0.8, 0.9, 1 ], intensity: 12 },
			{ dir: [ - 130, 20 ], size: [ 1, 6 ], color: [ 1, 0.75, 0.55 ], intensity: 10 },
			{ dir: [ 20, 40 ], size: [ 2, 2 ], color: [ 1, 1, 1 ], intensity: 2 }
		],
		lights: [
			{ dir: [ 20, 40 ], color: 0xffffff, intensity: 1.2, shadow: true },
			{ dir: [ 130, 20 ], color: 0xcfe0ff, intensity: 4.5 },
			{ dir: [ - 130, 20 ], color: 0xffbf8a, intensity: 4.0 }
		],
		backdrop: [ '#20252c', '#060708' ]
	},
	overcast: {
		label: 'Soft overcast',
		toneMapping: 'agx',
		ambient: [ 0.12, 0.12, 0.13 ],
		envIntensity: 1.3,
		boxes: [
			{ dir: [ 0, 80 ], size: [ 10, 10 ], color: [ 0.95, 0.97, 1 ], intensity: 3 },
			{ dir: [ 30, 30 ], size: [ 6, 3 ], color: [ 1, 1, 1 ], intensity: 1.5 },
			{ dir: [ - 120, 30 ], size: [ 6, 3 ], color: [ 1, 1, 1 ], intensity: 1.2 }
		],
		lights: [
			{ dir: [ 15, 60 ], color: 0xffffff, intensity: 1.2, shadow: true }
		],
		backdrop: [ '#8a8e94', '#3a3c40' ]
	}
};

const DEG = Math.PI / 180;

function dirFromAngles( az, el, out = new THREE.Vector3() ) {

	return out.set(
		Math.sin( az * DEG ) * Math.cos( el * DEG ),
		Math.sin( el * DEG ),
		Math.cos( az * DEG ) * Math.cos( el * DEG )
	);

}

function buildEnvScene( preset ) {

	const scene = new THREE.Scene();

	// Dark grey room with a gently lit ceiling and darker floor: grounds reflections.
	const room = new THREE.Mesh(
		new THREE.SphereGeometry( 50, 64, 32 ),
		new THREE.MeshBasicNodeMaterial( { side: THREE.BackSide } )
	);
	const [ r, g, b ] = preset.ambient;
	const h = positionLocal.y.div( 50 );
	room.material.colorNode = mix( vec3( r * 0.35, g * 0.35, b * 0.35 ), vec3( r, g, b ), smoothstep( - 0.2, 0.6, h ) );
	scene.add( room );

	for ( const box of preset.boxes ) {

		const mat = new THREE.MeshBasicNodeMaterial( { side: THREE.DoubleSide } );
		mat.color.setRGB( box.color[ 0 ] * box.intensity, box.color[ 1 ] * box.intensity, box.color[ 2 ] * box.intensity );
		const panel = new THREE.Mesh( new THREE.PlaneGeometry( box.size[ 0 ], box.size[ 1 ] ), mat );
		dirFromAngles( box.dir[ 0 ], box.dir[ 1 ], panel.position ).multiplyScalar( 10 );
		panel.lookAt( 0, 0, 0 );
		scene.add( panel );

	}

	return scene;

}

const _v = new THREE.Vector3();

/** Black-body colour (linear RGB, brightest channel 1) of a temperature in Kelvin (Tanner Helland's fit). */
export function kelvinToColor( kelvin, out = new THREE.Color() ) {

	const t = THREE.MathUtils.clamp( kelvin, 1000, 40000 ) / 100;
	const r = t <= 66 ? 255 : 329.698727446 * Math.pow( t - 60, - 0.1332047592 );
	const g = t <= 66 ? 99.4708025861 * Math.log( t ) - 161.1195681661 : 288.1221695283 * Math.pow( t - 60, - 0.0755148492 );
	const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log( t - 10 ) - 305.0447927307;
	const c = ( v ) => THREE.MathUtils.clamp( v, 0, 255 ) / 255;
	out.setRGB( c( r ), c( g ), c( b ), THREE.SRGBColorSpace );
	return out.multiplyScalar( 1 / Math.max( out.r, out.g, out.b, 1e-6 ) );

}

/** The temperature (Kelvin, in steps of 50) whose colour is closest in hue to a colour. */
export function estimateKelvin( color ) {

	const norm = ( c ) => {

		const sum = c.r + c.g + c.b || 1;
		return [ c.r / sum, c.g / sum, c.b / sum ];

	};

	const target = norm( color ), tmp = new THREE.Color();
	let best = 6500, bestErr = Infinity;
	for ( let k = 1500; k <= 15000; k += 50 ) {

		const n = norm( kelvinToColor( k, tmp ) );
		const err = ( n[ 0 ] - target[ 0 ] ) ** 2 + ( n[ 1 ] - target[ 1 ] ) ** 2 + ( n[ 2 ] - target[ 2 ] ) ** 2;
		if ( err < bestErr ) {

			bestErr = err;
			best = k;

		}

	}

	return best;

}

/** Display names: Key (the shadow caster), Top (overhead), Rim (behind), Fill; numbered when repeated. */
function nameLights( lights ) {

	const names = lights.map( ( l ) => {

		const [ az, el ] = l.userData.def.dir;
		return l.castShadow ? 'Key' : el > 60 ? 'Top' : Math.abs( az ) > 100 ? 'Rim' : 'Fill';

	} );

	names.forEach( ( n, i ) => {

		const total = names.filter( ( x ) => x === n ).length;
		lights[ i ].name = total > 1 ? n + ' ' + names.slice( 0, i + 1 ).filter( ( x ) => x === n ).length : n;

	} );

}

export class Studio {

	constructor( renderer, scene ) {

		this.renderer = renderer;
		this.scene = scene;
		this.pmrem = new THREE.PMREMGenerator( renderer );
		this.rig = new THREE.Group();
		this.rig.name = 'LightRig';
		scene.add( this.rig );

		this.lights = [];
		this.keyLight = null;
		this.rotation = 0; // degrees, rotates the whole rig + environment
		this.center = new THREE.Vector3();
		this.radius = 1;
		// what the lights are placed around and aimed at: the character's head bone (followed every
		// frame, see updateAim) or the centre of its bounds
		this.aim = new THREE.Vector3();
		this.aimMode = 'head'; // 'head' | 'body'
		this.aimBone = null;
		this.shadowMapSize = 4096;
		this.shadowSoftness = 0.012; // penumbra width in meters
		this.lightScale = 1; // "Light" slider: multiplies every preset light

		this.bgTop = uniform( new THREE.Color( '#4a4d52' ) );
		this.bgBottom = uniform( new THREE.Color( '#121315' ) );
		this.bgEnabled = uniform( 1 );
		this.setupBackdrop();

		this.floor = new THREE.Mesh(
			new THREE.CircleGeometry( 1, 96 ),
			new THREE.ShadowNodeMaterial( { opacity: 0.45 } )
		);
		this.floor.rotation.x = - Math.PI / 2;
		this.floor.receiveShadow = true;
		this.floor.name = 'ShadowCatcher';
		scene.add( this.floor );

	}

	setupBackdrop() {

		// Radial gradient backdrop in screen space (Sketchfab-style), centred slightly high.
		const d = screenUV.sub( vec2( 0.5, 0.42 ) ).mul( vec2( 1.3, 1 ) ).length();
		this.scene.backgroundNode = mix( this.bgTop, this.bgBottom, smoothstep( 0.0, 0.85, d ) );

	}

	async applyPreset( key ) {

		const preset = LIGHT_PRESETS[ key ];
		this.presetKey = key;
		this.preset = preset;

		const envScene = buildEnvScene( preset );
		const target = this.pmrem.fromScene( envScene, 0.02, 0.1, 100, { size: 512 } );
		if ( this.envTarget ) this.envTarget.dispose();
		this.envTarget = target;
		this.scene.environment = target.texture;
		this.scene.environmentIntensity = preset.envIntensity;
		envScene.traverse( ( o ) => {

			if ( o.isMesh ) {

				o.geometry.dispose();
				o.material.dispose();

			}

		} );

		this.shadowSoftness = preset.shadowSoftness ?? 0.012;
		this.bgTop.value.set( preset.backdrop[ 0 ] );
		this.bgBottom.value.set( preset.backdrop[ 1 ] );

		for ( const l of [ ...this.lights ] ) this.disposeLight( l );

		this.lights = [];
		this.keyLight = null;
		this.lightScale = 1;

		for ( const def of preset.lights ) this.lights.push( this.createLight( def ) );
		nameLights( this.lights );

		this.layout();
		this.updateKeyLight();

	}

	setShadowMapSize( size ) {

		this.shadowMapSize = size;
		for ( const light of this.lights ) {

			if ( ! light.castShadow ) continue;
			const s = shadowMapSizeFor( light, size );
			light.shadow.mapSize.set( s, s );
			light.shadow.map?.dispose();
			light.shadow.map = null;

		}

		this.layout();

	}

	/** Fits lights, shadow frustum and floor to the character bounds; `headBone` (optional) is what the lights aim at. */
	fit( box, headBone = null ) {

		box.getCenter( this.center );
		const size = box.getSize( new THREE.Vector3() );
		this.radius = size.length() * 0.5;
		this.floorY = box.min.y;
		this.floor.position.set( this.center.x, box.min.y + 0.0005, this.center.z );
		this.floor.scale.setScalar( this.radius * 3 );
		this.aimBone = headBone;
		this.findAim( this.aim );
		this.layout();

	}

	/** Lights aim at the head bone ('head', the default) or the centre of the character's bounds ('body'). */
	setAimMode( mode ) {

		this.aimMode = mode === 'body' ? 'body' : 'head';
		this.findAim( this.aim );
		this.layout();

	}

	findAim( out ) {

		if ( this.aimMode === 'head' && this.aimBone ) return this.aimBone.getWorldPosition( out );
		return out.copy( this.center );

	}

	/** Follows the head bone (animation, turntable): re-places the lights when it has moved. */
	updateAim() {

		if ( this.aimMode !== 'head' || ! this.aimBone ) return;
		const p = this.findAim( _v );
		if ( p.distanceToSquared( this.aim ) < 1e-10 ) return;
		this.aim.copy( p );
		this.layout();

	}

	layout() {

		for ( const light of this.lights ) this.applyLight( light );
		this.scene.environmentRotation.y = this.rotation * DEG;

	}

	/**
	 * Backdrop colour (centre of the radial gradient). The edge keeps the current preset's
	 * centre-to-edge brightness falloff.
	 */
	setBackgroundColor( hex ) {

		const [ top, bottom ] = ( this.preset?.backdrop ?? [ '#4a4d52', '#121315' ] ).map( ( c ) => new THREE.Color( c ) );
		const lum = ( c ) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
		const falloff = Math.min( 1, lum( bottom ) / Math.max( lum( top ), 1e-4 ) );
		this.bgTop.value.set( hex );
		this.bgBottom.value.copy( this.bgTop.value ).multiplyScalar( falloff );

	}

	setShadowSoftness( meters ) {

		this.shadowSoftness = meters;
		this.layout();

	}

	setRotation( deg ) {

		this.rotation = deg;
		this.layout();

	}

	setLightScale( k ) {

		this.lightScale = k;
		this.layout();

	}

	// ---- lights (presets, Look > Lights, LightGizmo.js) -------------------------------------
	//
	// Every light keeps its settings in userData, and applyLight() turns them into the three.js
	// light: type ('directional' | 'point' | 'spot'), dir [azimuth, elevation] in degrees before the
	// rig rotation, reach (distance in character radii; point / spot only, directional lights sit
	// at 4), baseIntensity (× the global Light slider), enabled, kelvin / color (null = the preset's
	// colour; a picked colour wins over the temperature), tint (-1 green .. +1 magenta), cone and
	// penumbra (spot). Point and spot intensities are given as the brightness they have at the
	// default reach of 4 radii, so switching type keeps the look and moving closer brightens.

	/** Builds a light from a preset entry or a saved one ({ type, dir, intensity, color, shadow, ... }). */
	createLight( def ) {

		const u = {
			def,
			type: def.type ?? 'directional',
			dir: [ ...( def.dir ?? [ 0, 30 ] ) ],
			reach: def.reach ?? 4,
			baseIntensity: def.intensity ?? 1,
			enabled: def.enabled ?? true,
			presetColor: new THREE.Color( ...( Array.isArray( def.color ) ? def.color : [ def.color ?? 0xffffff ] ) ),
			kelvin: def.kelvin ?? null,
			color: def.pickedColor ?? null,
			tint: def.tint ?? 0,
			cone: def.cone ?? 30,
			penumbra: def.penumbra ?? 0.5,
			added: def.added ?? false
		};
		const light = makeLight( u.type );
		light.userData = u;
		light.name = def.name ?? '';
		this.setupShadow( light, !! def.shadow );
		this.rig.add( light );
		if ( light.target ) this.rig.add( light.target );
		return light;

	}

	disposeLight( light ) {

		this.rig.remove( light );
		if ( light.target ) this.rig.remove( light.target );
		light.dispose();

	}

	setupShadow( light, on ) {

		light.castShadow = on;
		if ( ! on ) return;
		const s = shadowMapSizeFor( light, this.shadowMapSize );
		light.shadow.mapSize.set( s, s );
		light.shadow.bias = light.isDirectionalLight ? - 0.00015 : - 0.0002;
		light.shadow.normalBias = 0.01;
		if ( ! light.isPointLight ) light.shadow.filterNode = temporalShadowFilter;

	}

	/** Writes a light's settings into the three.js light. */
	applyLight( light ) {

		const u = light.userData;
		const r = this.radius;
		const reach = u.type === 'directional' ? 4 : u.reach;
		this.getLightDirection( light, light.position ).multiplyScalar( r * reach ).add( this.aim );
		light.target?.position.copy( this.aim );
		// shadow frustums are centred on the aim point but must still hold the whole figure
		const offset = this.aim.distanceTo( this.center );

		const atDefault = u.type === 'directional' ? 1 : ( 4 * r ) ** 2; // candela giving the same light at 4 radii
		light.intensity = u.enabled ? u.baseIntensity * this.lightScale * atDefault : 0;
		this.lightColor( light, light.color );

		if ( light.isSpotLight ) {

			light.angle = THREE.MathUtils.clamp( u.cone, 1, 89 ) * DEG;
			light.penumbra = u.penumbra;

		}

		if ( light.castShadow ) {

			const cam = light.shadow.camera;
			const size = light.shadow.mapSize.x;
			if ( light.isDirectionalLight ) {

				const half = r * 1.15 + offset;
				cam.left = - half; cam.right = half; cam.top = half; cam.bottom = - half;
				cam.near = Math.max( 0.01, r - offset ); cam.far = r * 8 + offset;
				// PCF radius is in texels; keep the penumbra a constant physical size
				light.shadow.radius = this.shadowSoftness * size / ( 2 * half );

			} else {

				cam.near = Math.max( 0.01, r * ( reach - 1.5 ) - offset );
				cam.far = r * ( reach + 2 ) + offset;
				// texels per metre at the character: map size / (frustum width there)
				const width = 2 * r * reach * Math.tan( light.isSpotLight ? light.angle : Math.PI / 4 );
				light.shadow.radius = this.shadowSoftness * size / Math.max( width, 1e-3 );

			}

			cam.updateProjectionMatrix();

		}

	}

	/** The colour a light gets from its settings (linear RGB, brightest channel 1). */
	lightColor( light, out = new THREE.Color() ) {

		const u = light.userData;
		if ( u.color ) out.set( u.color );
		else if ( u.kelvin ) kelvinToColor( u.kelvin, out );
		else out.copy( u.presetColor );
		out.g *= 1 - 0.35 * u.tint;
		return out.multiplyScalar( 1 / Math.max( out.r, out.g, out.b, 1e-6 ) );

	}

	/** The shadow caster drives the screen-space contact shadows (directional or spot: they trace towards a target). */
	updateKeyLight() {

		this.keyLight = this.lights.find( ( l ) => l.castShadow ) ?? null;
		this.onChange?.();

	}

	/** Direction of a light as azimuth / elevation in degrees (before the rig rotation). */
	setLightDirection( light, az, el ) {

		light.userData.dir = [ ( ( ( az + 180 ) % 360 ) + 360 ) % 360 - 180, THREE.MathUtils.clamp( el, - 89, 89 ) ];
		this.applyLight( light );

	}

	/** Moves a light to a world position: its direction from the character, and for point / spot lights its distance. */
	setLightFromPoint( light, point ) {

		const d = _v.copy( point ).sub( this.aim );
		const len = d.length();
		if ( len < 1e-5 ) return;
		d.divideScalar( len );
		if ( light.userData.type !== 'directional' ) light.userData.reach = THREE.MathUtils.clamp( len / this.radius, 0.6, 12 );
		this.setLightDirection( light, Math.atan2( d.x, d.z ) / DEG - this.rotation, Math.asin( d.y ) / DEG );

	}

	/** World direction from the character towards the light (unit). */
	getLightDirection( light, out = new THREE.Vector3() ) {

		const [ az, el ] = light.userData.dir;
		return dirFromAngles( az + this.rotation, el, out );

	}

	/** Changes one setting (see the list above) and applies it. */
	setLightValue( light, key, value ) {

		light.userData[ key ] = value;
		if ( key === 'kelvin' ) light.userData.color = null; // moving the temperature drops a picked colour
		this.applyLight( light );

	}

	/** Distance from the character's centre in metres (point / spot). */
	setLightDistance( light, metres ) {

		this.setLightValue( light, 'reach', THREE.MathUtils.clamp( metres / this.radius, 0.6, 12 ) );

	}

	/** Temperature shown for a light: the set one, else the one closest to its colour. */
	getLightTemperature( light ) {

		const u = light.userData;
		return u.kelvin ?? estimateKelvin( u.color ? new THREE.Color( u.color ) : u.presetColor );

	}

	/** Swaps the three.js light for one of another type, keeping every setting. Returns the new light. */
	setLightType( light, type ) {

		if ( light.userData.type === type ) return light;
		const next = makeLight( type );
		next.userData = light.userData;
		next.userData.type = type;
		next.name = light.name;
		this.setupShadow( next, light.castShadow );
		this.rig.add( next );
		if ( next.target ) this.rig.add( next.target );
		this.lights[ this.lights.indexOf( light ) ] = next;
		this.disposeLight( light );
		this.applyLight( next );
		this.updateKeyLight();
		return next;

	}

	setLightShadow( light, on ) {

		if ( light.castShadow === on ) return;
		this.setupShadow( light, on );
		if ( ! on ) {

			light.shadow.map?.dispose();
			light.shadow.map = null;

		}

		this.applyLight( light );
		this.updateKeyLight();

	}

	/** A new light, aimed at the character (a spot from the front left unless told otherwise). */
	addLight( def = {} ) {

		const n = this.lights.filter( ( l ) => l.userData.added ).length + 1;
		const light = this.createLight( { type: 'spot', dir: [ - 35, 35 ], intensity: 2, color: 0xffffff, reach: 3, cone: 25, name: 'Light ' + n, ...def, added: true } );
		this.lights.push( light );
		this.applyLight( light );
		this.updateKeyLight();
		return light;

	}

	/** Removes a light that was added (the preset's own lights can be switched off instead). */
	removeLight( light ) {

		if ( ! light.userData.added ) return;
		this.lights.splice( this.lights.indexOf( light ), 1 );
		this.disposeLight( light );
		this.updateKeyLight();

	}

	/** Back to the preset's settings. Returns the light (a new object if the type changed back). */
	resetLight( light ) {

		const def = light.userData.def;
		light = this.setLightType( light, def.type ?? 'directional' );
		const fresh = this.createLight( def );
		const u = fresh.userData;
		this.disposeLight( fresh );
		u.added = light.userData.added;
		light.userData = u;
		this.setLightShadow( light, !! def.shadow );
		this.applyLight( light );
		return light;

	}

	/** Every preset light back to its settings, added lights removed. */
	resetAllLights() {

		for ( const l of this.lights.filter( ( x ) => x.userData.added ) ) this.removeLight( l );
		for ( const l of [ ...this.lights ] ) this.resetLight( l );

	}

	/** All lights with their settings, for the saved config. */
	getLightEdits() {

		return this.lights.map( ( l ) => {

			const u = l.userData;
			const e = { name: l.name, type: u.type, dir: u.dir.map( ( v ) => + v.toFixed( 2 ) ), intensity: u.baseIntensity, enabled: u.enabled, shadow: l.castShadow,
				kelvin: u.kelvin, color: u.color, tint: u.tint };
			if ( u.type !== 'directional' ) e.reach = + u.reach.toFixed( 3 );
			if ( u.type === 'spot' ) Object.assign( e, { cone: u.cone, penumbra: u.penumbra } );
			if ( u.added ) e.added = true;
			return e;

		} );

	}

	/**
	 * Restores saved lights: entries without `added` edit the preset's lights in order, the others
	 * are created. (Files from before light types only hold dir / intensity / kelvin.)
	 */
	setLightEdits( edits ) {

		if ( ! Array.isArray( edits ) ) return;
		for ( const l of this.lights.filter( ( x ) => x.userData.added ) ) this.removeLight( l );
		const own = edits.filter( ( e ) => ! e.added );
		if ( own.length === this.lights.length ) {

			own.forEach( ( e, i ) => {

				let l = this.lights[ i ];
				if ( e.type ) l = this.setLightType( l, e.type );
				if ( e.shadow !== undefined ) this.setLightShadow( l, e.shadow );
				const u = l.userData;
				if ( e.dir ) u.dir = [ ...e.dir ];
				if ( e.intensity !== undefined ) u.baseIntensity = e.intensity;
				for ( const k of [ 'reach', 'enabled', 'tint', 'cone', 'penumbra' ] ) if ( e[ k ] !== undefined ) u[ k ] = e[ k ];
				u.kelvin = e.kelvin ?? null;
				u.color = e.color ?? null;

			} );

		}

		for ( const e of edits.filter( ( x ) => x.added ) ) this.addLight( { ...e, pickedColor: e.color, color: 0xffffff } );
		this.layout();
		this.updateKeyLight();

	}

}

function makeLight( type ) {

	if ( type === 'point' ) return Object.assign( new THREE.PointLight(), { decay: 2, distance: 0 } );
	if ( type === 'spot' ) return Object.assign( new THREE.SpotLight(), { decay: 2, distance: 0 } );
	return new THREE.DirectionalLight();

}

/** Point lights render six shadow maps, so they get a smaller size. */
function shadowMapSizeFor( light, size ) {

	return light.isPointLight ? Math.min( size, 1024 ) : light.isSpotLight ? Math.min( size, 2048 ) : size;

}
