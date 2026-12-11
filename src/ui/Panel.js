import { LIGHT_PRESETS } from '../viewer/Studio.js';
import { QUALITY, TONE_MAPPINGS } from '../viewer/Viewer.js';
import { EXPRESSIONS } from '../viewer/Character.js';
import { skinParams, SKIN_ROUGHNESS_REF } from '../viewer/materials/SkinMaterial.js';
import { hairParams, browParams, lashStrandParams, beardParams, mustacheParams } from '../viewer/hair/HairStrands.js';
import { eyeParams } from '../viewer/materials/EyeMaterial.js';
import { clothParams } from '../viewer/materials/ClothMaterial.js';
import { teethParams } from '../viewer/materials/TeethMaterial.js';
import { lashParams } from '../viewer/materials/LashMaterial.js';
import { HEAD_MAPS } from '../viewer/HeadMaps.js';

// images in Models/Textures, offered as head maps (Look > Head maps)
const libraryMaps = Object.fromEntries( Object.entries( import.meta.glob( '../../Models/Textures/*.{png,jpg,jpeg,webp,avif}', { query: '?url', import: 'default', eager: true } ) )
	.map( ( [ path, url ] ) => [ url, path.split( '/' ).pop() ] ) );

const h = ( tag, attrs = {}, ...children ) => {

	const el = document.createElement( tag );
	for ( const [ k, v ] of Object.entries( attrs ) ) {

		if ( k.startsWith( 'on' ) ) el.addEventListener( k.slice( 2 ), v );
		else if ( v !== undefined && v !== false ) el.setAttribute( k, v === true ? '' : v );

	}

	el.append( ...children.flat().filter( ( c ) => c != null ) );
	return el;

};

let uid = 0;

function slider( label, { min, max, step = 0.01, value, format = ( v ) => v.toFixed( 2 ), onInput } ) {

	const id = 'f' + ( uid ++ );
	const out = h( 'output', {}, format( value ) );
	const input = h( 'input', { id, type: 'range', min, max, step, value, oninput: () => {

		const v = parseFloat( input.value );
		out.textContent = format( v );
		onInput( v );

	} } );
	return h( 'div', { class: 'row' }, h( 'label', { for: id }, label ), h( 'div', { class: 'slider' }, input, out ) );

}

function toggle( label, { value, onChange } ) {

	const id = 'f' + ( uid ++ );
	const input = h( 'input', { id, type: 'checkbox', onchange: () => onChange( input.checked ) } );
	input.checked = value;
	const row = h( 'div', { class: 'row' }, h( 'label', { for: id }, label ), h( 'label', { class: 'switch' }, input, h( 'span' ) ) );
	row.input = input;
	return row;

}

function select( label, { options, value, onChange } ) {

	const id = 'f' + ( uid ++ );
	const sel = h( 'select', { id, onchange: () => onChange( sel.value ) },
		Object.entries( options ).map( ( [ k, v ] ) => h( 'option', { value: k }, v ) ) );
	sel.value = value;
	const row = h( 'div', { class: 'row' }, h( 'label', { for: id }, label ), sel );
	row.select = sel;
	return row;

}

function chips( items, { value, onPick } ) {

	const wrap = h( 'div', { class: 'chips' } );
	const buttons = items.map( ( [ k, label ] ) => {

		const b = h( 'button', { class: k === value ? 'active' : undefined, onclick: () => {

			buttons.forEach( ( x ) => x.classList.toggle( 'active', x === b ) );
			onPick( k );

		} }, label );
		return b;

	} );
	wrap.append( ...buttons );
	return wrap;

}

function colorRow( label, value, onInput ) {

	const id = 'f' + ( uid ++ );
	const input = h( 'input', { id, type: 'color', value: '#' + value.getHexString(), oninput: () => onInput( input.value ) } );
	return h( 'div', { class: 'row' }, h( 'label', { for: id }, label ), input );

}

const section = ( title, ...rows ) => h( 'section', {}, h( 'h3', {}, title ), ...rows );

const fmtTime = ( t ) => t.toFixed( 1 ) + 's';

export function buildPanel( el, viewer, { models, animations, faceAnimations = [], onPickModel, onFile, characterSettings, testing = false } ) {

	const post = viewer.post;
	const ch = viewer.character;
	const studio = viewer.studio;

	const modelOptions = Object.fromEntries( models.map( ( m ) => [ m.url, m.name ] ) );
	const fileInput = h( 'input', { type: 'file', accept: '.glb,.gltf', hidden: true, onchange: () => fileInput.files[ 0 ] && onFile( fileInput.files[ 0 ] ) } );

	const postRows = {};
	let tab = 'look';
	let exportStatus = null; // { url, text } of the last export

	// ---- Animation tab -------------------------------------------------------------
	const animFileInput = h( 'input', { type: 'file', accept: '.fbx,.glb,.gltf', multiple: true, hidden: true, onchange: () => {

		for ( const file of animFileInput.files ) {

			const entry = { url: URL.createObjectURL( file ), fileName: file.name, name: file.name.replace( /\.\w+$/, '' ), local: true };
			animations.push( entry );
			playEntry( entry );

		}

		animFileInput.value = '';

	} } );

	let animError = null;
	const playEntry = async ( entry ) => {

		animError = null;
		try {

			await viewer.playAnimation( entry, { fade: ch.crossfade ?? 0.4 } );

		} catch ( e ) {

			console.error( e );
			animError = `${entry?.name}: ${e.message}`;

		}

		render();

	};

	// face animation (blendshape curves, FaceAnimations/*.json)
	let faceError = null;
	let faceLoading = null;
	const playFace = async ( entry ) => {

		faceError = null;
		faceLoading = entry;
		render();
		try {

			await ch.playFace( entry );

		} catch ( e ) {

			console.error( e );
			faceError = `${entry?.name}: ${e.message}`;

		}

		faceLoading = null;
		render();

	};

	const faceTransport = {};
	const renderFace = () => {

		const f = ch.face;
		const faceRow = ( entry ) => {

			const active = entry ? f?.entry === entry : ! f;
			return h( 'button', { class: 'clip' + ( active ? ' active' : '' ), onclick: () => playFace( entry ), 'aria-pressed': active ? 'true' : 'false' },
				h( 'span', { class: 'clip-icon' }, active ? '▶' : '' ),
				h( 'span', { class: 'clip-name' }, entry ? entry.name : 'None' ),
				h( 'span', { class: 'clip-meta' }, faceLoading === entry && entry ? 'loading…' : active && f ? fmtTime( f.duration ) : '' ) );

		};

		faceTransport.time = h( 'output', {}, f ? `${fmtTime( f.time )} / ${fmtTime( f.duration )}` : '—' );
		faceTransport.scrub = h( 'input', { type: 'range', min: 0, max: f?.duration || 1, step: 0.01, value: f?.time ?? 0, disabled: ! f,
			'aria-label': 'Face timeline',
			onpointerdown: () => faceTransport.dragging = true,
			onpointerup: () => faceTransport.dragging = false,
			oninput: () => ch.seekFace( parseFloat( faceTransport.scrub.value ) ) } );
		// a face clip paired with the body clip follows the body's transport
		const paused = f?.sync ? ch.action?.paused : f?.paused;
		const play = h( 'button', { class: 'transport-btn', disabled: ! f, onclick: () => {

			if ( f.sync ) ch.setPaused( ! paused );
			else f.paused = ! f.paused;
			render();

		} }, paused ? 'Play' : 'Pause' );

		return section( 'Face animation',
			h( 'div', { class: 'clips' }, faceRow( null ), faceAnimations.map( faceRow ) ),
			faceError ? h( 'p', { class: 'hint error' }, faceError ) : null,
			h( 'div', { class: 'transport' }, play, h( 'div', { class: 'slider' }, faceTransport.scrub, faceTransport.time ) ),
			f?.sync ? null : slider( 'Speed', { min: 0, max: 2, step: 0.05, value: f?.speed ?? 1, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => {

				if ( ch.face ) ch.face.speed = v;

			} } ),
			f?.sync ? null : toggle( 'Loop', { value: f?.loop ?? true, onChange: ( v ) => {

				if ( ch.face ) ch.face.loop = v;

			} } ),
			h( 'p', { class: 'hint' }, f
				? ( f.sync ? `Plays in sync with the body clip "${ch.current?.name}" (its speed, loop and timeline). ` : '' ) + `${f.matched} of ${f.total} curves drive this character's blendshapes (the rest, e.g. wrinkle-map masks, have no matching morph target).`
				: 'Blendshape animations exported from Unreal (scripts/ue_export_face_anim.py). Put them in /FaceAnimations.' )
		);

	};

	const transport = {};
	const renderAnimation = () => {

		const cur = ch.current?.key ?? null;
		const action = ch.action;
		const duration = action ? action.getClip().duration : 0;
		const isRest = ! cur;

		const clipRow = ( entry ) => {

			const active = entry ? cur === entry.url : isRest;
			const loading = viewer.animationLoading && viewer.animationLoading === entry;
			const dur = entry && ch.clipCache.get( entry.url )?.duration;
			return h( 'button', { class: 'clip' + ( active ? ' active' : '' ), onclick: () => playEntry( entry ), 'aria-pressed': active ? 'true' : 'false' },
				h( 'span', { class: 'clip-icon' }, active ? '▶' : '' ),
				h( 'span', { class: 'clip-name' }, entry ? entry.name : 'Rest pose (A-pose)' ),
				h( 'span', { class: 'clip-meta' }, loading ? 'loading…' : dur ? fmtTime( dur ) : entry?.local ? 'local' : '' ) );

		};

		transport.time = h( 'output', {}, action ? `${fmtTime( action.time )} / ${fmtTime( duration )}` : '—' );
		transport.scrub = h( 'input', { type: 'range', min: 0, max: duration || 1, step: 0.01, value: action?.time ?? 0, disabled: ! action || isRest,
			'aria-label': 'Timeline',
			onpointerdown: () => transport.dragging = true,
			onpointerup: () => transport.dragging = false,
			oninput: () => ch.seek( parseFloat( transport.scrub.value ) ) } );
		transport.play = h( 'button', { class: 'transport-btn', disabled: ! action || isRest, onclick: () => {

			ch.setPaused( ! action.paused );
			render();

		} }, action?.paused ? 'Play' : 'Pause' );

		return [
			section( 'Animations',
				h( 'div', { class: 'clips' }, clipRow( null ), animations.map( clipRow ) ),
				animError ? h( 'p', { class: 'hint error' }, animError ) : null,
				h( 'button', { class: 'file-btn', onclick: () => animFileInput.click() }, 'Add animation (.fbx / .glb)…' ),
				animFileInput,
				h( 'p', { class: 'hint' }, 'Clips are retargeted by bone name (Unreal / MetaHuman skeletons). Put files in /Animations to make them permanent.' )
			),
			section( 'Playback',
				h( 'div', { class: 'transport' }, transport.play, h( 'div', { class: 'slider' }, transport.scrub, transport.time ) ),
				slider( 'Speed', { min: 0, max: 2, step: 0.05, value: ch.speed ?? 1, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => ch.setSpeed( v ) } ),
				slider( 'Crossfade', { min: 0, max: 2, step: 0.05, value: ch.crossfade ?? 0.4, format: ( v ) => v.toFixed( 2 ) + 's', onInput: ( v ) => ch.crossfade = v } ),
				toggle( 'Loop', { value: ch.loop ?? true, onChange: ( v ) => ch.setLoop( v ) } ),
				toggle( 'Face idle', { value: ch.alive, onChange: ( v ) => ch.alive = v } ),
				h( 'p', { class: 'hint' }, 'Face idle adds blinks, eye saccades and breathing on top of any clip.' )
			),
			ch.morphIndex.size ? renderFace() : null,
			settingsSection()
		];

	};

	// live timeline while the Animation tab is open
	viewer.on( 'frame', () => {

		if ( tab === 'animation' && ! el.hidden && faceTransport.scrub?.isConnected && ch.face ) {

			if ( ! faceTransport.dragging ) faceTransport.scrub.value = ch.face.time;
			faceTransport.time.textContent = `${fmtTime( ch.face.time )} / ${fmtTime( ch.face.duration )}`;

		}

		if ( tab !== 'animation' || el.hidden || ! transport.scrub || ! ch.action ) return;
		const a = ch.action;
		if ( ! transport.dragging ) transport.scrub.value = a.time;
		transport.time.textContent = `${fmtTime( a.time )} / ${fmtTime( a.getClip().duration )}`;

	} );

	viewer.on( 'animation', ( { loading } ) => {

		viewer.animationLoading = loading ?? null;
		if ( tab === 'animation' ) render();

	} );

	const tabs = () => h( 'div', { class: 'tabs', role: 'tablist' },
		[ [ 'look', 'Look' ], [ 'hair', 'Hair' ], [ 'animation', 'Animation' ] ].map( ( [ k, label ] ) => h( 'button', {
			role: 'tab', 'aria-selected': tab === k ? 'true' : 'false', class: tab === k ? 'active' : undefined,
			onclick: () => show( k )
		}, label ) ) );

	const show = ( k ) => {

		tab = k;
		render();
		onTab?.( k );

	};

	let onTab = null;

	const render = () => {

		const content = tab === 'animation' ? renderAnimation() : tab === 'hair' ? renderHair() : renderLook();
		el.replaceChildren( tabs(), ...content.filter( Boolean ) );

	};

	// ---- Lights: per-light direction (3D gizmo), intensity, temperature (LightGizmo.js) ---
	const gizmo = viewer.lightGizmo;
	gizmo.onSelect = () => tab === 'look' && render();
	gizmo.onDragEnd = () => tab === 'look' && render();

	const LIGHT_TYPES = { directional: 'Directional (sun)', point: 'Point (bulb)', spot: 'Spot (cone)' };

	const lightsSection = () => {

		if ( ! testing ) return null; // a testing-mode tool (mode.js)
		const lights = studio.lights;
		const light = lights.includes( gizmo.selected ) ? gizmo.selected : lights[ 0 ];
		const addButton = h( 'button', { title: 'Add a light (a spot aimed at the character)', onclick: () => {

			const added = studio.addLight();
			gizmo.setEnabled( true );
			gizmo.select( added );

		} }, '+ Add' );
		const list = chips( lights.map( ( l, i ) => [ String( i ), l.name ] ), { value: String( lights.indexOf( light ) ), onPick: ( k ) => gizmo.select( lights[ + k ] ) } );
		list.append( addButton );
		if ( ! light ) return section( 'Lights', list );

		const u = light.userData;
		const r = studio.radius;
		let colorInput = null;
		const showColor = () => colorInput && ( colorInput.value = '#' + studio.lightColor( light ).getHexString() );
		const set = ( key ) => ( v ) => {

			studio.setLightValue( light, key, v );
			showColor();

		};

		const colour = colorRow( 'Colour', studio.lightColor( light ), set( 'color' ) );
		colorInput = colour.querySelector( 'input' );

		return section( 'Lights',
			toggle( '3D gizmo', { value: gizmo.enabled, onChange: ( v ) => {

				gizmo.setEnabled( v );
				if ( v && ! gizmo.selected ) gizmo.select( light );

			} } ),
			// every light is placed around and aimed at this point
			select( 'Aim at', { options: { head: 'Head bone', body: 'Body centre' }, value: studio.aimMode, onChange: ( v ) => studio.setAimMode( v ) } ),
			list,
			select( 'Type', { options: LIGHT_TYPES, value: u.type, onChange: ( t ) => gizmo.select( studio.setLightType( light, t ) ) } ),
			toggle( 'On', { value: u.enabled, onChange: set( 'enabled' ) } ),
			toggle( 'Cast shadow', { value: light.castShadow, onChange: ( v ) => studio.setLightShadow( light, v ) } ),
			slider( 'Intensity', { min: 0, max: 20, step: 0.05, value: u.baseIntensity, onInput: set( 'baseIntensity' ) } ),
			u.type !== 'directional' ? slider( 'Distance', { min: r * 0.6, max: r * 12, step: 0.01, value: u.reach * r, format: ( v ) => v.toFixed( 2 ) + ' m',
				onInput: ( v ) => studio.setLightDistance( light, v ) } ) : null,
			u.type === 'spot' ? slider( 'Cone', { min: 2, max: 80, step: 1, value: u.cone, format: ( v ) => Math.round( v ) + '°', onInput: set( 'cone' ) } ) : null,
			u.type === 'spot' ? slider( 'Cone edge', { min: 0, max: 1, value: u.penumbra, onInput: set( 'penumbra' ) } ) : null,
			slider( 'Temperature', { min: 1500, max: 12000, step: 50, value: studio.getLightTemperature( light ), format: ( v ) => Math.round( v ) + 'K', onInput: set( 'kelvin' ) } ),
			slider( 'Tint', { min: - 1, max: 1, value: u.tint, format: ( v ) => Math.abs( v ) < 0.005 ? '0' : ( v < 0 ? 'green ' : 'magenta ' ) + Math.abs( v ).toFixed( 2 ), onInput: set( 'tint' ) } ),
			colour,
			slider( 'Azimuth', { min: - 180, max: 180, step: 1, value: u.dir[ 0 ], format: ( v ) => Math.round( v ) + '°',
				onInput: ( v ) => studio.setLightDirection( light, v, light.userData.dir[ 1 ] ) } ),
			slider( 'Elevation', { min: - 89, max: 89, step: 1, value: u.dir[ 1 ], format: ( v ) => Math.round( v ) + '°',
				onInput: ( v ) => studio.setLightDirection( light, light.userData.dir[ 0 ], v ) } ),
			h( 'div', { class: 'chips' },
				h( 'button', { onclick: () => gizmo.select( studio.resetLight( light ) ) }, 'Reset light' ),
				h( 'button', { onclick: () => {

					studio.resetAllLights();
					gizmo.select( studio.lights[ 0 ] ?? null );

				} }, 'Reset all' ),
				u.added ? h( 'button', { onclick: () => {

					studio.removeLight( light );
					gizmo.select( null );

				} }, 'Remove' ) : null ),
			h( 'p', { class: 'hint' }, 'Turn on the gizmo, click a light ball in the view and drag its arrows. Directional lights only have a direction (azimuth 0° = front); point and spot lights also get closer and brighter as you move them in. Temperature and Colour set the light colour (a picked colour wins until you move Temperature); Tint shifts it to green or magenta. Reflections in the eyes and skin come from the preset’s environment and do not move.' )
		);

	};

	// ---- Head maps: swap the head skin's textures at runtime (HeadMaps.js) -----------
	let headMapStatus = null;

	const headMapsSection = () => {

		if ( ! testing ) return null; // a testing-mode tool (mode.js)
		const hm = ch.headMaps;
		if ( ! hm.available ) return null;

		const pick = async ( kind, source ) => {

			headMapStatus = { text: 'Loading ' + ( source.name ?? libraryMaps[ source ] ) + '…' };
			render();
			try {

				await hm.load( kind, source );
				headMapStatus = null;

			} catch ( e ) {

				headMapStatus = { text: 'Could not load the image: ' + e.message, error: true };

			}

			render();

		};

		const rows = Object.entries( HEAD_MAPS ).map( ( [ kind, { label } ] ) => {

			const input = h( 'input', { type: 'file', accept: 'image/*', hidden: true, onchange: () => input.files[ 0 ] && pick( kind, input.files[ 0 ] ) } );
			const options = { original: 'Original', ...libraryMaps };
			if ( hm.source[ kind ] === 'file' ) options.file = hm.name( kind );
			const id = 'f' + ( uid ++ );
			const sel = h( 'select', { id, title: hm.name( kind ), onchange: () => {

				if ( sel.value === 'original' ) {

					hm.reset( kind );
					render();

				} else if ( sel.value !== 'file' ) pick( kind, sel.value );

			} }, Object.entries( options ).map( ( [ k, v ] ) => h( 'option', { value: k }, v ) ) );
			sel.value = hm.source[ kind ] ?? 'original';
			return h( 'div', { class: 'row' }, h( 'label', { for: id }, label ),
				h( 'div', { class: 'map-pick' }, sel, h( 'button', { title: 'Load an image file', onclick: () => input.click() }, 'Load…' ), input ) );

		} );

		const convention = hm.normalConvention ? 'Loaded normal map looks ' + ( hm.normalConvention === 'directx' ? 'DirectX (Unreal): green flipped.' : 'OpenGL (glTF).' ) : null;

		return section( 'Head maps',
			...rows,
			toggle( 'Flip normal green', { value: hm.flipGreen, onChange: ( v ) => hm.setFlipGreen( v ) } ),
			headMapStatus ? h( 'p', { class: headMapStatus.error ? 'hint error' : 'hint' }, headMapStatus.text ) : null,
			h( 'p', { class: 'hint' }, convention ?? 'Pick from Models/Textures or load an image (png, jpg, webp). Normal maps from Unreal are DirectX; their green is flipped automatically.' )
		);

	};

	// ---- Hair / eyebrows (strand grooms from /Hair) --------------------------------
	const hair = viewer.hair;
	const groomInfo = new Map(); // layer -> live stats line

	viewer.on( 'frame', () => {

		if ( tab !== 'hair' || el.hidden ) return;
		for ( const [ layer, info ] of groomInfo ) if ( info.isConnected ) info.textContent = groomText( layer );

	} );

	const groomText = ( layer ) => {

		const st = layer.stats;
		if ( ! st ) return 'No groom loaded.';
		const lod = layer.lod && st.drawn < st.strands ? ' · distance LOD' : '';
		const face = layer._deform ? ' · follows the blendshapes' : '';
		const guides = st.guides ? ` · ${st.guides.toLocaleString()} sim guides` : '';
		return `${st.drawn.toLocaleString()} / ${st.strands.toLocaleString()} strands drawn · ${st.points} points each${lod}${face}${guides}`;

	};

	/** Controls of one groom layer (scalp hair or eyebrows), each with its own colour set. */
	const groomSection = ( title, layer, params, { scalp = false } = {} ) => {

		const list = layer?.available() ?? [];
		if ( ! list.length ) return null;
		// melanin / redness drive both colours; the pickers stay as manual overrides
		const rootRow = colorRow( 'Root colour', params.color.value, ( v ) => layer.setColor( v ) );
		const tipRow = colorRow( 'Tip colour', params.tipColor.value, ( v ) => layer.setTipColor( v ) );
		const setMelanin = ( m, r ) => {

			layer.setMelanin( m, r );
			rootRow.querySelector( 'input' ).value = '#' + params.color.value.getHexString();
			tipRow.querySelector( 'input' ).value = '#' + params.tipColor.value.getHexString();

		};

		const info = h( 'p', { class: 'hint' }, groomText( layer ) );
		groomInfo.set( layer, info );
		return section( title,
			toggle( 'Strands', { value: layer.enabled, onChange: ( v ) => layer.setEnabled( v ) } ),
			list.length > 1 ? select( 'Groom', { options: Object.fromEntries( list.map( ( e ) => [ e.url, e.name ] ) ), value: layer.current?.url, onChange: async ( url ) => {

				await layer.load( list.find( ( e ) => e.url === url ) );
				render();

			} } ) : null,
			slider( 'Melanin', { min: 0, max: 1, value: layer.melanin, onInput: ( v ) => setMelanin( v, layer.redness ) } ),
			slider( 'Redness', { min: 0, max: 1, value: layer.redness, onInput: ( v ) => setMelanin( layer.melanin, v ) } ),
			rootRow,
			tipRow,
			slider( 'Tip blend', { min: 0, max: 1, value: params.tipBlend.value, onInput: ( v ) => params.tipBlend.value = v } ),
			slider( 'Variation', { min: 0, max: 1, value: params.variation.value, onInput: ( v ) => params.variation.value = v } ),
			slider( 'Width', { min: 0.25, max: 4, value: params.widthScale.value, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => params.widthScale.value = v } ),
			slider( 'Shine', { min: 0, max: 1, value: params.shine.value, onInput: ( v ) => params.shine.value = v } ),
			scalp ? slider( 'Density', { min: 0.05, max: 1, value: layer.density, format: ( v ) => Math.round( v * 100 ) + '%', onInput: ( v ) => layer.density = v } ) : null,
			toggle( 'Distance LOD', { value: layer.lod, onChange: ( v ) => layer.lod = v } ),
			scalp ? null : toggle( 'Follow face', { value: layer.followMorphs, onChange: async ( v ) => {

				await layer.setFollowMorphs( v );
				render();

			} } ),
			// simulation guides (claude/GROOM_SIM_PLAN.md): only grooms exported with them
			layer.hair?.guides ? toggle( 'Show sim guides', { value: layer.showGuides, onChange: ( v ) => layer.setShowGuides( v ) } ) : null,
			layer.hair?.guides ? toggle( 'Follow guides', { value: layer.simulation, onChange: async ( v ) => {

				await layer.setSimulation( v );
				render();

			} } ) : null,
			layer.hair?.guides ? toggle( 'Simulate', { value: layer.simulate, onChange: async ( v ) => {

				await layer.setSimulate( v );
				render();

			} } ) : null,
			// test pose without the solver: guides bent rigidly about their roots
			layer._guides && ! layer._sim ? slider( 'Test bend', { min: - 60, max: 60, step: 1, value: 0, format: ( v ) => Math.round( v ) + '°', onInput: ( v ) => layer.bendGuides( v ) } ) : null,
			layer._sim ? simControls( layer ) : null,
			info
		);

	};

	// guide solver (HairSim.js); values are shared by every groom and saved with the hair layer
	const simControls = ( layer ) => {

		const S = layer.simParams;
		const set = ( k ) => ( v ) => S[ k ] = v;
		return [
			slider( 'Gravity', { min: 0, max: 20, step: 0.1, value: S.gravity, format: ( v ) => v.toFixed( 1 ) + ' m/s²', onInput: set( 'gravity' ) } ),
			slider( 'Keep groomed shape', { min: 0, max: 1, value: S.keepShape, format: ( v ) => Math.round( v * 100 ) + '%', onInput: set( 'keepShape' ) } ),
			slider( 'Stiffness (root)', { min: 0, max: 1, value: S.bendRoot, onInput: set( 'bendRoot' ) } ),
			slider( 'Stiffness (tip)', { min: 0, max: 1, value: S.bendTip, onInput: set( 'bendTip' ) } ),
			slider( 'Air drag', { min: 0, max: 1, value: S.drag, onInput: set( 'drag' ) } ),
			slider( 'Damping', { min: 0, max: 1, value: S.damping, onInput: set( 'damping' ) } ),
			slider( 'Follow head', { min: 0, max: 1, value: 1 - S.motionScale, format: ( v ) => Math.round( v * 100 ) + '%', onInput: ( v ) => S.motionScale = 1 - v } ),
			toggle( 'Collide with body', { value: S.collision, onChange: set( 'collision' ) } ),
			slider( 'Thickness', { min: 0, max: 0.01, step: 0.0005, value: S.thickness, format: ( v ) => ( v * 1000 ).toFixed( 1 ) + ' mm', onInput: set( 'thickness' ) } ),
			slider( 'Friction', { min: 0, max: 1, value: S.friction, onInput: set( 'friction' ) } ),
			slider( 'Sub-steps', { min: 1, max: 4, step: 1, value: S.substeps, format: ( v ) => String( v ), onInput: set( 'substeps' ) } ),
			slider( 'Iterations', { min: 1, max: 10, step: 1, value: S.iterations, format: ( v ) => String( v ), onInput: set( 'iterations' ) } ),
			h( 'div', { class: 'row' }, h( 'label', {}, 'Pose' ), h( 'button', { class: 'clip', onclick: () => layer.resetSim() }, 'Restart from groom' ) )
		];

	};

	const hairSection = () => groomSection( 'Hair', hair, hairParams, { scalp: true } );
	const browSection = () => groomSection( 'Eyebrows', hair.brows, browParams );
	const lashSection = () => groomSection( 'Eyelash strands', hair.lashes, lashStrandParams );
	const beardSection = () => groomSection( 'Beard', hair.beard, beardParams );
	const mustacheSection = () => groomSection( 'Moustache', hair.mustache, mustacheParams );

	// ---- Hair cards (the character's own clip + blend card meshes, HairCards.js) ---------
	const cards = viewer.hairCards;
	const cardSection = ( title, set ) => {

		if ( ! set.meshes.length ) return null;
		const P = set.params;
		const shown = set.meshes.some( ( o ) => o.visible );
		const sourceRow = select( 'Colour', { options: { 0: 'Texture', 1: 'Melanin' }, value: String( P.colorSource.value ), onChange: ( v ) => P.colorSource.value = Number( v ) } );
		const setMelanin = ( m, r ) => {

			cards.setMelanin( set, m, r );
			// moving a melanin slider switches to melanin colour
			P.colorSource.value = 1;
			sourceRow.select.value = '1';

		};

		return section( title,
			shown ? null : h( 'p', { class: 'hint' }, 'Hidden while the strand groom below is on.' ),
			sourceRow,
			slider( 'Melanin', { min: 0, max: 1, value: set.melanin, onInput: ( v ) => setMelanin( v, set.redness ) } ),
			slider( 'Redness', { min: 0, max: 1, value: set.redness, onInput: ( v ) => setMelanin( set.melanin, v ) } ),
			colorRow( 'Tint', P.tint.value, ( v ) => P.tint.value.set( v ) ),
			slider( 'Brightness', { min: 0.2, max: 4, value: P.brightness.value, onInput: ( v ) => P.brightness.value = v } ),
			slider( 'Specular', { min: 0, max: 0.5, value: P.specular.value, onInput: ( v ) => P.specular.value = v } ),
			slider( 'Shine', { min: 0, max: 1, value: P.shine.value, onInput: ( v ) => P.shine.value = v } ),
			slider( 'Strand jitter', { min: 0, max: 1, value: P.jitter.value, onInput: ( v ) => P.jitter.value = v } ),
			slider( 'Volume', { min: 0, max: 1, value: P.volume.value, onInput: ( v ) => P.volume.value = v } ),
			toggle( 'Clip layer', { value: set.clipLayer, onChange: ( v ) => cards.setLayer( set, 'clip', v ) } ),
			slider( 'Clip threshold', { min: 0.02, max: 0.95, value: P.clip.value, onInput: ( v ) => P.clip.value = v } ),
			toggle( 'Blend layer', { value: set.blendLayer, onChange: ( v ) => cards.setLayer( set, 'blend', v ) } ),
			slider( 'Blend coverage', { min: 0, max: 2, value: P.coverage.value, onInput: ( v ) => P.coverage.value = v } ),
			h( 'p', { class: 'hint' }, `${set.meshes.length} card meshes · alpha-clip core + alpha-blend strand ends, strand shading` )
		);

	};

	// ---- Hair tab ------------------------------------------------------------------
	const renderHair = () => {

		const list = [
			cardSection( 'Hair cards', cards.sets.hair ),
			cardSection( 'Facial hair cards', cards.sets.facial ),
			hairSection(),
			browSection(),
			lashSection(),
			beardSection(),
			mustacheSection()
		];
		if ( ! list.some( Boolean ) ) list.push( section( 'Hair', h( 'p', { class: 'hint' }, 'This character has no hair cards or strand groom.' ) ) );
		return list;

	};

	// ---- the shared config (save / reset / export / import) ---------------------------
	const settingsFile = h( 'input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async () => {

		const file = settingsFile.files[ 0 ];
		settingsFile.value = '';
		if ( ! file ) return;
		try {

			await characterSettings.importFile( file );

		} catch ( e ) {

			console.error( e );
			alert( `Could not import ${file.name}: ${e.message}` );

		}

		render();

	} } );

	const settingsSection = () => {

		if ( ! characterSettings?.name ) return null;
		const busy = ( fn ) => async ( e ) => {

			e.currentTarget.disabled = true;
			await fn();
			render();

		};

		return section( 'Config',
			h( 'p', { class: 'hint' }, `One config for all characters (${characterSettings.file}): every look and animation setting, applied whenever any character loads. Save overwrites it.` ),
			h( 'div', { class: 'chips' },
				h( 'button', { onclick: busy( () => characterSettings.save() ) }, 'Save' ),
				h( 'button', { onclick: busy( () => characterSettings.reset() ) }, 'Reset' ),
				h( 'button', { onclick: () => characterSettings.exportFile() }, 'Export' ),
				h( 'button', { onclick: () => settingsFile.click() }, 'Import' )
			),
			settingsFile,
			h( 'p', { class: 'hint' }, characterSettings.status )
		);

	};

	// ---- Look tab ------------------------------------------------------------------
	let irisTintRow, lashTintRow;
	const renderLook = () => {

		irisTintRow = slider( 'Iris tint', { min: 0, max: 1, value: eyeParams.irisTint.value, onInput: ( v ) => eyeParams.irisTint.value = v } );
		lashTintRow = slider( 'Tint', { min: 0, max: 1, value: lashParams.tint.value, onInput: ( v ) => lashParams.tint.value = v } );

		return [

			section( 'Model',
				models.length ? select( 'Character', { options: modelOptions, value: viewer.currentUrl, onChange: onPickModel } ) : null,
				h( 'button', { class: 'file-btn', onclick: () => fileInput.click() }, 'Open .glb…' ),
				fileInput,
				h( 'p', { class: 'hint' }, 'Or drag & drop a file anywhere.' ),
				characterSettings?.exportCharacter ? h( 'button', { class: 'file-btn', onclick: async ( e ) => {

					e.currentTarget.disabled = true;
					exportStatus = { url: viewer.currentUrl, text: ch._headMaps?.root === ch.root && Object.keys( ch._headMaps.files ).length ? 'Exporting… (compressing the face maps can take a minute)' : 'Exporting…' };
					render();
					try {

						exportStatus = { url: viewer.currentUrl, text: `Saved ${await characterSettings.exportCharacter()}.` };

					} catch ( err ) {

						console.error( err );
						exportStatus = { url: viewer.currentUrl, text: `Could not export: ${err.message}` };

					}

					render();

				} }, 'Export character file' ) : null,
				h( 'p', { class: 'hint' }, ( exportStatus && exportStatus.url === viewer.currentUrl ? exportStatus.text : null ) ?? ( ch.pack ? 'Loaded from a character file: its grooms, eye maps and look come with it.' : 'One .glb with this character\'s grooms, eye / teeth maps and current look (skin, eyes, teeth, hair), for sending: open it in the viewer like any .glb.' ) )
			),

			settingsSection(),

			section( 'Lighting',
				chips( Object.entries( LIGHT_PRESETS ).map( ( [ k, p ] ) => [ k, p.label ] ), { value: studio.presetKey, onPick: async ( k ) => {

					await viewer.setLightPreset( k );
					render();

				} } ),
				slider( 'Rotation', { min: - 180, max: 180, step: 1, value: studio.rotation, format: ( v ) => v + '°', onInput: ( v ) => studio.setRotation( v ) } ),
				slider( 'Light', { min: 0, max: 2.5, value: studio.lightScale, onInput: ( v ) => studio.setLightScale( v ) } ),
				slider( 'Environment', { min: 0, max: 3, value: viewer.scene.environmentIntensity, onInput: ( v ) => viewer.scene.environmentIntensity = v } ),
				slider( 'Exposure', { min: 0.2, max: 3, value: viewer.renderer.toneMappingExposure, onInput: ( v ) => viewer.renderer.toneMappingExposure = v } ),
				select( 'Tone map', { options: Object.fromEntries( Object.entries( TONE_MAPPINGS ).map( ( [ k, v ] ) => [ k, v.label ] ) ), value: viewer.toneMappingKey, onChange: ( k ) => viewer.setToneMapping( k ) } ),
				slider( 'Shadow soft', { min: 0, max: 0.05, step: 0.001, value: studio.shadowSoftness, format: ( v ) => ( v * 100 ).toFixed( 1 ) + 'cm', onInput: ( v ) => studio.setShadowSoftness( v ) } ),
				slider( 'Floor shadow', { min: 0, max: 1, value: studio.floor.material.opacity, onInput: ( v ) => studio.floor.material.opacity = v } ),
				colorRow( 'Background', studio.bgTop.value, ( v ) => studio.setBackgroundColor( v ) )
			),

			lightsSection(),

			section( 'Character',
				ch.morphIndex.size ? h( 'div', { class: 'row' }, h( 'label', {}, 'Expression' ),
					chips( Object.keys( EXPRESSIONS ).map( ( k ) => [ k, k[ 0 ].toUpperCase() + k.slice( 1 ) ] ), { value: ch.expressionName ?? 'neutral', onPick: ( k ) => ch.setExpression( k ) } ) ) : null,
				ch.morphIndex.size ? slider( 'Jaw open', { min: 0, max: 1, value: ch.expressionTarget?.jawOpen ?? 0, onInput: ( v ) => ch.setMorph( 'jawOpen', v ) } ) : null,
				slider( 'Turntable', { min: - 40, max: 40, step: 1, value: viewer.turntableSpeed, format: ( v ) => v + '°/s', onInput: ( v ) => viewer.turntableSpeed = v } ),
				slider( 'Camera FOV', { min: 8, max: 60, step: 1, value: Math.round( viewer.camera.fov ), format: ( v ) => v + '°', onInput: ( v ) => viewer.setFov( v ) } )
			),

			section( 'Skin',
				toggle( 'Subsurface', { value: skinParams.enabled.value > 0.5, onChange: ( v ) => skinParams.enabled.value = v ? 1 : 0 } ),
				slider( 'Brightness', { min: 0.5, max: 3, value: skinParams.albedoGain.value, onInput: ( v ) => skinParams.albedoGain.value = v } ),
				slider( 'Contrast', { min: 0.5, max: 2, value: skinParams.contrast.value, onInput: ( v ) => skinParams.contrast.value = v } ),
				slider( 'Saturation', { min: 0, max: 1.5, value: skinParams.saturation.value, onInput: ( v ) => skinParams.saturation.value = v } ),
				// the average skin roughness, the same on every character: 0 = glossy/wet, 1 = fully matte
				slider( 'Roughness', { min: 0.05, max: 1, value: Math.min( 1, SKIN_ROUGHNESS_REF * skinParams.roughnessMul.value ),
					onInput: ( v ) => skinParams.roughnessMul.value = v / SKIN_ROUGHNESS_REF } ),
				slider( 'Scatter', { min: 0, max: 1.5, value: skinParams.wrap.value.x / 0.42, onInput: ( v ) => skinParams.wrap.value.set( 0.42 * v, 0.16 * v, 0.08 * v ) } ),
				slider( 'Normal', { min: 0, max: 3, value: ch.skinNormalStrength ?? 1, onInput: ( v ) => ch.setSkinNormalStrength( v ) } ),
				// sharper sampling of the skin normal map, in mip levels: pores stay visible at portrait distance
				slider( 'Pore detail', { min: 0, max: 2, value: skinParams.poreDetail.value, onInput: ( v ) => skinParams.poreDetail.value = v } ),
				slider( 'Softness', { min: 0, max: 1, value: skinParams.normalBlur.value.x, onInput: ( v ) => skinParams.normalBlur.value.set( v, v * 0.53, v * 0.3 ) } ),
				slider( 'Back scatter', { min: 0, max: 1.5, value: skinParams.backScatter.value, onInput: ( v ) => skinParams.backScatter.value = v } ),
				slider( 'Specular', { min: 0, max: 2, value: skinParams.specular.value, onInput: ( v ) => skinParams.specular.value = v } ),
				slider( 'Oily lobe', { min: 0, max: 1, value: skinParams.lobeMix.value, onInput: ( v ) => skinParams.lobeMix.value = v } ),
				slider( 'Reflections', { min: 0, max: 1.5, value: skinParams.envSpecular.value, onInput: ( v ) => skinParams.envSpecular.value = v } ),
				slider( 'Cavity', { min: 0, max: 1, value: skinParams.cavity.value, onInput: ( v ) => skinParams.cavity.value = v } ),
				slider( 'SSS amount', { min: 0, max: 1, value: skinParams.sssStrength.value, onInput: ( v ) => skinParams.sssStrength.value = v } ),
				slider( 'SSS distance (mm)', { min: 0, max: 2, value: skinParams.sssRadius.value * 1000, onInput: ( v ) => skinParams.sssRadius.value = v / 1000 } )
			),

			headMapsSection(),

			section( 'Eyes',
				slider( 'Iris depth', { min: 0, max: 0.4, value: eyeParams.irisDepth.value, onInput: ( v ) => eyeParams.irisDepth.value = v } ),
				slider( 'Pupil', { min: 0.4, max: 2.2, value: eyeParams.pupilScale.value, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => eyeParams.pupilScale.value = v } ),
				colorRow( 'Pupil colour', eyeParams.pupilColor.value, ( v ) => eyeParams.pupilColor.value.set( v ) ),
				colorRow( 'Iris colour', eyeParams.irisColor.value, ( v ) => {

					eyeParams.irisColor.value.set( v );
					if ( eyeParams.irisTint.value === 0 ) {

						eyeParams.irisTint.value = 1; // picking a colour applies it
						irisTintRow.querySelector( 'input' ).value = 1;
						irisTintRow.querySelector( 'output' ).textContent = '1.00';

					}

				} ),
				irisTintRow,
				slider( 'Iris bright', { min: 0.3, max: 2.5, value: eyeParams.irisBrightness.value, onInput: ( v ) => eyeParams.irisBrightness.value = v } ),
				slider( 'Sclera bright', { min: 0.5, max: 1.6, value: eyeParams.scleraBrightness.value, onInput: ( v ) => eyeParams.scleraBrightness.value = v } ),
				slider( 'Limbal ring', { min: 0, max: 1, value: eyeParams.limbus.value, onInput: ( v ) => eyeParams.limbus.value = v } ),
				slider( 'Iris caustic', { min: 0, max: 1, value: eyeParams.caustic.value, onInput: ( v ) => eyeParams.caustic.value = v } ),
				// Unreal's caustics compensation: iris albedo multiplier where the cornea is seen edge-on
				slider( 'Caustic boost', { min: 1, max: 4, value: eyeParams.causticBoost.value, onInput: ( v ) => eyeParams.causticBoost.value = v } ),
				slider( 'Sclera scatter', { min: 0, max: 0.5, value: eyeParams.scleraScatter.value, onInput: ( v ) => eyeParams.scleraScatter.value = v } ),
				slider( 'Cornea gloss', { min: 0, max: 1, value: 1 - eyeParams.corneaRoughness.value / 0.3, onInput: ( v ) => eyeParams.corneaRoughness.value = ( 1 - v ) * 0.3 } ),
				toggle( 'Refraction', { value: eyeParams.refraction.value > 0.5, onChange: ( v ) => eyeParams.refraction.value = v ? 1 : 0 } ),
				// Unreal's 2k iris / sclera maps (Models/Eyes) instead of the glTF's eye texture, where the character has them
				toggle( 'Unreal eye maps', { value: eyeParams.bakedMaps.value > 0.5, onChange: ( v ) => eyeParams.bakedMaps.value = v ? 1 : 0 } )
			),

			section( 'Teeth',
				slider( 'Brightness', { min: 0.3, max: 2, value: teethParams.brightness.value, onInput: ( v ) => teethParams.brightness.value = v } ),
				slider( 'Teeth bright', { min: 0.3, max: 2, value: teethParams.teethBrightness.value, onInput: ( v ) => teethParams.teethBrightness.value = v } ),
				slider( 'Whiteness', { min: 0, max: 1, value: teethParams.whiteness.value, onInput: ( v ) => teethParams.whiteness.value = v } ),
				slider( 'Gloss', { min: 0, max: 1, value: teethParams.gloss.value, onInput: ( v ) => teethParams.gloss.value = v } ),
				slider( 'Mouth shadow', { min: 0, max: 1, value: teethParams.mouthShadow.value, onInput: ( v ) => teethParams.mouthShadow.value = v } ),
				slider( 'Gum scatter', { min: 0, max: 1, value: teethParams.scatter.value, onInput: ( v ) => teethParams.scatter.value = v } ),
				slider( 'Tongue bright', { min: 0.2, max: 1.5, value: teethParams.tongueBrightness.value, onInput: ( v ) => teethParams.tongueBrightness.value = v } ),
				slider( 'Tongue wet', { min: 0, max: 1, value: teethParams.tongueWetness.value, onInput: ( v ) => teethParams.tongueWetness.value = v } ),
				slider( 'Tongue shadow', { min: 0, max: 1, value: teethParams.tongueShadow.value, onInput: ( v ) => teethParams.tongueShadow.value = v } )
			),

			section( 'Lashes',
				toggle( 'Visible', { value: lashParams.visible.value > 0.5, onChange: ( v ) => lashParams.visible.value = v ? 1 : 0 } ),
				colorRow( 'Colour', lashParams.color.value, ( v ) => {

					lashParams.color.value.set( v );
					if ( lashParams.tint.value === 0 ) {

						lashParams.tint.value = 1; // picking a colour applies it
						lashTintRow.querySelector( 'input' ).value = 1;
						lashTintRow.querySelector( 'output' ).textContent = '1.00';

					}

				} ),
				lashTintRow,
				slider( 'Brightness', { min: 0.2, max: 3, value: lashParams.brightness.value, onInput: ( v ) => lashParams.brightness.value = v } ),
				slider( 'Density', { min: 0, max: 2, value: lashParams.density.value, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => lashParams.density.value = v } ),
				slider( 'Roughness', { min: 0.3, max: 1.6, value: lashParams.roughness.value, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => lashParams.roughness.value = v } ),
				slider( 'Shine', { min: 0, max: 1, value: lashParams.shine.value, onInput: ( v ) => lashParams.shine.value = v } )
			),

			section( 'Cloth',
				slider( 'Brightness', { min: 0.3, max: 2.5, value: clothParams.brightness.value, onInput: ( v ) => clothParams.brightness.value = v } ),
				slider( 'Saturation', { min: 0, max: 2, value: clothParams.saturation.value, onInput: ( v ) => clothParams.saturation.value = v } ),
				slider( 'Roughness', { min: 0.3, max: 1.6, value: clothParams.roughness.value, format: ( v ) => v.toFixed( 2 ) + '×', onInput: ( v ) => clothParams.roughness.value = v } ),
				slider( 'Normal', { min: 0, max: 3, value: clothParams.normalStrength.value, onInput: ( v ) => clothParams.normalStrength.value = v } ),
				slider( 'Fabric above', { min: 0, max: 1, value: clothParams.fabricThreshold.value, onInput: ( v ) => clothParams.fabricThreshold.value = v } ),
				slider( 'Sheen', { min: 0, max: 2, value: clothParams.sheen.value, onInput: ( v ) => clothParams.sheen.value = v } ),
				slider( 'Sheen rough', { min: 0.1, max: 1, value: clothParams.sheenRoughness.value, onInput: ( v ) => clothParams.sheenRoughness.value = v } ),
				slider( 'Sheen tint', { min: 0, max: 1, value: clothParams.sheenTint.value, onInput: ( v ) => clothParams.sheenTint.value = v } ),
				slider( 'Softness', { min: 0, max: 1, value: clothParams.softness.value, onInput: ( v ) => clothParams.softness.value = v } ),
				slider( 'Fabric spec', { min: 0, max: 2, value: clothParams.fabricSpecular.value, onInput: ( v ) => clothParams.fabricSpecular.value = v } ),
				slider( 'Gloss spec', { min: 0, max: 2, value: clothParams.glossSpecular.value, onInput: ( v ) => clothParams.glossSpecular.value = v } ),
				h( 'p', { class: 'hint' }, 'Each texel is fabric or a hard part (leather, buttons) by its roughness: rougher than "Fabric above" gets sheen, wrapped light and a softer highlight.' )
			),

			section( 'Post processing',
				postRows.ao = select( 'Indirect', { options: { off: 'Off', gtao: 'GTAO (ambient occlusion)', ssgi: 'SSGI (bounce light)' }, value: post.settings.ao, onChange: ( v ) => post.set( 'ao', v ) } ),
				postRows.contact = toggle( 'Contact shadows', { value: post.settings.contactShadows, onChange: ( v ) => post.set( 'contactShadows', v ) } ),
				postRows.bloom = toggle( 'Bloom', { value: post.settings.bloom, onChange: ( v ) => post.set( 'bloom', v ) } ),
				toggle( 'Depth of field', { value: post.settings.dof, onChange: ( v ) => post.set( 'dof', v ) } ),
				slider( 'DoF range', { min: 0.02, max: 1, value: post.uniforms.focalLength.value, onInput: ( v ) => post.uniforms.focalLength.value = v } ),
				postRows.sharpen = toggle( 'Sharpen', { value: post.settings.sharpen, onChange: ( v ) => post.set( 'sharpen', v ) } ),
				slider( 'Vignette', { min: 0, max: 0.8, value: post.uniforms.vignette.value, onInput: ( v ) => post.uniforms.vignette.value = v } ),
				slider( 'Film grain', { min: 0, max: 0.06, step: 0.001, value: post.uniforms.grain.value, format: ( v ) => v.toFixed( 3 ), onInput: ( v ) => post.uniforms.grain.value = v } ),
				slider( 'Image saturation', { min: 0, max: 2, value: post.uniforms.saturation.value, onInput: ( v ) => post.uniforms.saturation.value = v } ),
				slider( 'Image contrast', { min: 0.5, max: 1.6, value: post.uniforms.contrast.value, onInput: ( v ) => post.uniforms.contrast.value = v } ),
				slider( 'Image hue', { min: - 180, max: 180, step: 1, value: Math.round( post.uniforms.hue.value * 180 / Math.PI ), format: ( v ) => v + '°', onInput: ( v ) => post.uniforms.hue.value = v * Math.PI / 180 } )
			),

			section( 'Performance',
				h( 'div', { class: 'row' }, h( 'label', {}, 'Quality' ),
					chips( Object.entries( QUALITY ).map( ( [ k, q ] ) => [ k, q.label ] ), { value: viewer.quality, onPick: ( k ) => {

						viewer.setQuality( k );
						render();

					} } ) ),
				h( 'p', { class: 'hint' }, `Renderer: ${viewer.backend}. Ultra adds screen-space GI and supersampling.` )
			)

		];

	};

	render();
	return {
		render,
		show,
		get tab() {

			return tab;

		},
		set onTab( fn ) {

			onTab = fn;

		}
	};

}
