import * as THREE from 'three/webgpu';
import { screenUV, uniform, vec2, vec3, mix, smoothstep, positionLocal } from 'three/tsl';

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
		// so the albedo lift (1.95, now the per-character skinAlbedoScale in Settings/Default.json)
		// mostly undoes that double darkening.
		skin: { saturation: 0.92, roughnessMul: 1.45, specular: 0.4, lobeMix: 0.7, wrap: [ 0.5, 0.2, 0.1 ] },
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
	// Near-daylight whites (~5800 K key): warm lights on top of skin's own red scattering and the
	// ACES curve's hue skew made faces orange.
	portrait: {
		label: 'Portrait',
		toneMapping: 'aces',
		exposure: 1.05,
		shadowSoftness: 0.015,
		ambient: [ 0.06, 0.06, 0.06 ],
		envIntensity: 0.8,
		boxes: [
			{ dir: [ 35, 20 ], size: [ 4, 4 ], color: [ 1, 0.97, 0.93 ], intensity: 6 },
			{ dir: [ - 70, 5 ], size: [ 4, 4 ], color: [ 0.95, 0.95, 0.97 ], intensity: 0.9 },
			{ dir: [ - 140, 30 ], size: [ 1.2, 4 ], color: [ 1, 0.98, 0.95 ], intensity: 6 }
		],
		lights: [
			{ dir: [ 35, 20 ], color: 0xfff5eb, intensity: 3.0, shadow: true },
			// the rim casts a (half-resolution) shadow too: otherwise it lights the inside of the far ear
			// and the eye sockets through the head
			{ dir: [ - 140, 30 ], color: 0xf4f6ff, intensity: 2.2, castShadow: true }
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

		for ( const l of this.lights ) {

			this.rig.remove( l, l.target );
			l.dispose();

		}

		this.lights = [];
		this.keyLight = null;
		this.lightScale = 1;

		for ( const def of preset.lights ) {

			const light = new THREE.DirectionalLight( def.color, def.intensity );
			light.userData.def = def;
			light.userData.baseIntensity = def.intensity;
			// shadow: the key light (full-size map, contact shadows); castShadow: any other light (half size)
			if ( def.shadow || def.castShadow ) {

				const size = def.shadow ? this.shadowMapSize : this.shadowMapSize / 2;
				light.castShadow = true;
				light.shadow.mapSize.set( size, size );
				light.shadow.bias = - 0.00015;
				light.shadow.normalBias = 0.01;
				if ( def.shadow ) this.keyLight = light;

			}

			this.rig.add( light, light.target );
			this.lights.push( light );

		}

		this.layout();
		this.onChange?.();

	}

	setShadowMapSize( size ) {

		this.shadowMapSize = size;
		for ( const light of this.lights ) {

			if ( ! light.castShadow ) continue;
			const s = light === this.keyLight ? size : size / 2;
			light.shadow.mapSize.set( s, s );
			light.shadow.map?.dispose();
			light.shadow.map = null;

		}

		this.layout();

	}

	/** Fits lights, shadow frustum and floor to the character bounds. */
	fit( box ) {

		box.getCenter( this.center );
		const size = box.getSize( new THREE.Vector3() );
		this.radius = size.length() * 0.5;
		this.floorY = box.min.y;
		this.floor.position.set( this.center.x, box.min.y + 0.0005, this.center.z );
		this.floor.scale.setScalar( this.radius * 3 );
		this.layout();

	}

	layout() {

		const rot = this.rotation;
		for ( const light of this.lights ) {

			const [ az, el ] = light.userData.def.dir;
			dirFromAngles( az + rot, el, light.position ).multiplyScalar( this.radius * 4 ).add( this.center );
			light.target.position.copy( this.center );

			if ( light.castShadow ) {

				const cam = light.shadow.camera;
				const r = this.radius * 1.15;
				cam.left = - r; cam.right = r; cam.top = r; cam.bottom = - r;
				cam.near = this.radius; cam.far = this.radius * 8;
				cam.updateProjectionMatrix();
				// PCF radius is in texels; keep the penumbra a constant physical size
				light.shadow.radius = this.shadowSoftness * light.shadow.mapSize.x / ( 2 * r );

			}

		}

		this.scene.environmentRotation.y = rot * DEG;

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
		for ( const l of this.lights ) l.intensity = l.userData.baseIntensity * k;

	}

}
