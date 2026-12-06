import * as THREE from 'three/webgpu';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

/**
 * 3D handles for the studio lights (Look > Lights): a coloured ball per light and a move gizmo on
 * the selected one. Directional lights only have a direction, so their balls sit on a sphere around
 * the character and settle back onto it after a drag. Point and spot lights sit where the ball is,
 * so a drag also sets how far they are (closer = brighter). Click a ball to select it.
 *
 * Drawn in its own overlay scene after the post-processing, so the handles are never blurred,
 * shaded or hidden behind the character, and add nothing to the render passes.
 */
const _v = new THREE.Vector3();

export class LightGizmo {

	constructor( viewer ) {

		this.viewer = viewer;
		this.studio = viewer.studio;
		this.enabled = false;
		this.selected = null;
		this.onSelect = null; // ( light ) => {}
		this.onDragEnd = null; // ( light ) => {}

		this.scene = new THREE.Scene();
		this.handles = new THREE.Group();
		this.scene.add( this.handles );
		this.ballGeometry = new THREE.SphereGeometry( 1, 24, 16 );
		this.items = new Map(); // light -> { ball, ring, line }

		const controls = new TransformControls( viewer.camera, viewer.renderer.domElement );
		controls.setSize( 0.7 );
		controls.enabled = false;
		controls.addEventListener( 'dragging-changed', ( e ) => {

			viewer.controls.enabled = ! e.value;
			this.dragging = e.value;
			if ( ! e.value && this.selected ) {

				this.place( this.selected ); // back onto the sphere
				this.onDragEnd?.( this.selected );

			}

		} );
		controls.addEventListener( 'objectChange', () => {

			if ( this.selected ) this.studio.setLightFromPoint( this.selected, controls.object.position );

		} );
		this.controls = controls;
		this.scene.add( controls.getHelper() );

		// click (no drag) on a ball selects its light
		const el = viewer.renderer.domElement;
		const down = new THREE.Vector2();
		this.raycaster = new THREE.Raycaster();
		el.addEventListener( 'pointerdown', ( e ) => down.set( e.clientX, e.clientY ) );
		el.addEventListener( 'pointerup', ( e ) => {

			if ( ! this.enabled || this.dragging || down.distanceTo( new THREE.Vector2( e.clientX, e.clientY ) ) > 4 ) return;
			const r = el.getBoundingClientRect();
			const ndc = new THREE.Vector2( ( e.clientX - r.left ) / r.width * 2 - 1, - ( e.clientY - r.top ) / r.height * 2 + 1 );
			this.raycaster.setFromCamera( ndc, viewer.camera );
			const hit = this.raycaster.intersectObjects( [ ...this.items.values() ].map( ( i ) => i.ball ), false )[ 0 ];
			if ( hit ) this.select( hit.object.userData.light );

		} );

	}

	setEnabled( on ) {

		this.enabled = on;
		this.controls.enabled = on && !! this.selected;
		if ( ! on ) this.viewer.controls.enabled = true;

	}

	select( light ) {

		this.selected = light;
		this.sync();
		const item = light && this.items.get( light );
		if ( item ) this.controls.attach( item.ball );
		else this.controls.detach();
		this.controls.enabled = this.enabled && !! item;
		this.onSelect?.( light );

	}

	/** Distance of the handles from the character's centre. */
	get handleDistance() {

		return this.studio.radius * 1.2;

	}

	/** Directional lights: on the handle sphere. Point / spot lights: where the light really is. */
	place( light ) {

		const item = this.items.get( light );
		if ( ! item ) return;
		if ( light.userData.type === 'directional' ) this.studio.getLightDirection( light, item.ball.position ).multiplyScalar( this.handleDistance ).add( this.studio.center );
		else item.ball.position.copy( light.position );

	}

	/** Handles follow the lights (preset changes, rig rotation, panel sliders). */
	sync() {

		const lights = new Set( this.studio.lights );
		for ( const [ light, item ] of this.items ) {

			if ( lights.has( light ) ) continue;
			if ( this.controls.object === item.ball ) this.controls.detach();
			this.handles.remove( item.ball, item.line );
			item.ball.material.dispose();
			item.line.geometry.dispose();
			item.line.material.dispose();
			this.items.delete( light );

		}

		if ( this.selected && ! lights.has( this.selected ) ) this.selected = null;

		const size = this.studio.radius * 0.035;
		for ( const light of this.studio.lights ) {

			let item = this.items.get( light );
			if ( ! item ) {

				const ball = new THREE.Mesh( this.ballGeometry, new THREE.MeshBasicMaterial( { toneMapped: false, depthTest: false, transparent: true } ) );
				ball.userData.light = light;
				const line = new THREE.Line( new THREE.BufferGeometry().setFromPoints( [ new THREE.Vector3(), new THREE.Vector3() ] ),
					new THREE.LineBasicMaterial( { toneMapped: false, depthTest: false, transparent: true, opacity: 0.5 } ) );
				this.handles.add( ball, line );
				item = { ball, line };
				this.items.set( light, item );

			}

			const isSelected = light === this.selected;
			if ( ! ( this.dragging && isSelected ) ) this.place( light );
			item.ball.scale.setScalar( size * ( isSelected ? 1.4 : 1 ) );
			// the light's colour, brightness-normalised so dim lights stay visible
			const c = this.studio.lightColor( light, item.ball.material.color );
			c.multiplyScalar( 1 / Math.max( c.r, c.g, c.b, 1e-3 ) ).convertLinearToSRGB();
			item.ball.material.opacity = ( isSelected ? 1 : 0.75 ) * ( light.userData.enabled ? 1 : 0.35 );
			item.line.material.color.copy( c );
			item.line.material.opacity = isSelected ? 0.8 : 0.3;
			const pos = item.line.geometry.attributes.position;
			pos.setXYZ( 0, item.ball.position.x, item.ball.position.y, item.ball.position.z );
			// a short stub pointing at the character, so the lines stay off the face
			const end = _v.lerpVectors( item.ball.position, this.studio.center, 0.35 );
			pos.setXYZ( 1, end.x, end.y, end.z );
			pos.needsUpdate = true;
			item.line.geometry.computeBoundingSphere();

		}

	}

	/** Draws the handles over the finished frame. */
	render() {

		if ( ! this.enabled ) return;
		this.sync();
		// straight onto the canvas: with tone mapping or an output colour space, three would draw
		// through its own framebuffer and replace the finished frame (colours below are sRGB already)
		const r = this.viewer.renderer;
		const { autoClear, toneMapping, outputColorSpace } = r;
		r.autoClear = false;
		r.toneMapping = THREE.NoToneMapping;
		r.outputColorSpace = THREE.ColorManagement.workingColorSpace;
		r.render( this.scene, this.viewer.camera );
		Object.assign( r, { autoClear, toneMapping, outputColorSpace } );

	}

}
