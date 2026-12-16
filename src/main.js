import { Node } from 'three/webgpu';
import { Viewer } from './viewer/Viewer.js';

if ( import.meta.env.DEV && new URLSearchParams( location.search ).has( 'debug' ) ) Node.captureStackTrace = true;
import { buildPanel } from './ui/Panel.js';
import { FolderBrowser, readDrop } from './ui/FolderBrowser.js';
import { skinParams } from './viewer/materials/SkinMaterial.js';
import { eyeParams } from './viewer/materials/EyeMaterial.js';
import { DEFAULTS } from './viewer/defaults.js';
import { captureSettings, applySettings } from './viewer/Settings.js';
import { exportCharacterFile } from './viewer/ExportCharacter.js';
import characterLibrary from 'virtual:character-library';
import { MODE, TESTING, switchMode } from './mode.js';
import { Recorder } from './viewer/Recorder.js';

const $ = ( id ) => document.getElementById( id );

// Every .glb/.gltf in /Models is picked up automatically, plus (dev server) the full version of
// every character in the external library (vite.config.js, CHARACTER_LIBRARY), which wins on a
// name clash.
const found = import.meta.glob( '../Models/*.{glb,gltf}', { query: '?url', import: 'default', eager: true } );
const byFile = new Map( Object.entries( found ).map( ( [ path, url ] ) => [ path.split( '/' ).pop().replace( /\.(glb|gltf)$/i, '' ), url ] ) );
for ( const { file, url } of characterLibrary ) byFile.set( file, url );
const models = [ ...byFile ].map( ( [ file, url ] ) => ( { url, file, name: file.replace( /[_-]+/g, ' ' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name ) );

// Body animations live in /Animations; DEFAULTS.idleAnimation picks the idle by file name.
const foundAnims = import.meta.glob( '../Animations/*.{fbx,glb,gltf}', { query: '?url', import: 'default', eager: true } );
const animations = Object.entries( foundAnims ).map( ( [ path, url ] ) => ( { url, fileName: path.split( '/' ).pop(), name: path.split( '/' ).pop().replace( /\.\w+$/, '' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name, undefined, { numeric: true } ) );

// Face animations: per-frame blendshape curves exported from Unreal (scripts/ue_export_face_anim.py).
const foundFace = import.meta.glob( '../FaceAnimations/*.json', { query: '?url', import: 'default', eager: true } );
const faceAnimations = Object.entries( foundFace ).map( ( [ path, url ] ) => ( { url, name: path.split( '/' ).pop().replace( /\.json$/i, '' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name ) );
// a body clip and a face animation with the same name are a pair (e.g. Unreal's MetaHuman body / face
// idle loops): the face plays in sync with the body
for ( const a of animations ) a.face = faceAnimations.find( ( f ) => f.name.toLowerCase() === a.name.toLowerCase() ) ?? null;

// Strand grooms (.hair, see scripts/groom2hair.mjs) live in /Hair; each names the model it fits.
const foundHair = import.meta.glob( '../Hair/*.hair', { query: '?url', import: 'default', eager: true } );
const grooms = Object.entries( foundHair ).map( ( [ path, url ] ) => ( { url, fileName: path.split( '/' ).pop(), name: path.split( '/' ).pop().replace( /\.hair$/i, '' ).replace( /[_-]+/g, ' ' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name ) );

// One shared config for every character, per mode (mode.js): Settings/Default.json for the viewer,
// Settings/Testing.json for testing (written by the dev server, committed with the repo), or this
// browser's storage when the page is a static build. Older per-character files are no longer read.
const CONFIG = TESTING ? 'Testing' : 'Default';
const settingsFiles = Object.fromEntries( Object.entries( import.meta.glob( '../Settings/{Default,Testing}.json', { eager: true, import: 'default' } ) )
	.map( ( [ path, data ] ) => [ path.split( '/' ).pop().replace( /\.json$/i, '' ), data ] ) );

const viewer = new Viewer( $( 'viewport' ) );
viewer.idleAnimation = animations.find( ( a ) => a.name.toLowerCase() === DEFAULTS.idleAnimation.toLowerCase() ) ?? null;
if ( import.meta.env.DEV ) Object.assign( window, { viewer, skinParams, eyeParams } );

// Demo footage (Recorder.js): shots are JSON files in Video/Shots/, recorded from the console with
// recorder.recordShot( '<file name>' ) or recorder.record( { ...shot } ); recorder.key() prints the
// current camera as a keyframe.
const shots = Object.fromEntries( Object.entries( import.meta.glob( '../Video/Shots/*.json', { eager: true, import: 'default' } ) )
	.map( ( [ path, data ] ) => [ path.split( '/' ).pop().replace( /\.json$/i, '' ), data ] ) );
const recorder = new Recorder( viewer, {
	loadModel: async ( name ) => {

		const norm = ( s ) => String( s ).toLowerCase().replace( /\.(glb|gltf)$/, '' ).replace( /[\s_-]+/g, ' ' ).trim();
		const m = models.find( ( x ) => norm( x.name ) === norm( name ) || norm( x.file ) === norm( name ) );
		if ( ! m ) throw new Error( `No character "${name}"` );
		if ( viewer.currentUrl !== m.url ) await loadUrl( m.url, m.name );

	},
	// a body clip by name (its face animation plays in sync), null = rest pose
	playAnimation: async ( name ) => {

		const entry = name === null ? null : animations.find( ( a ) => a.name.toLowerCase() === String( name ).toLowerCase() );
		if ( entry === undefined ) throw new Error( `No animation "${name}"` );
		if ( ( viewer.character.current?.name ?? null ) !== ( entry?.name ?? null ) ) await viewer.playAnimation( entry, { fade: 0 } );

	},
	config: CONFIG,
	// keeps the toolbar's render mode buttons in step
	setRenderMode: ( mode ) => {

		document.querySelectorAll( '[data-mode]' ).forEach( ( x ) => x.classList.toggle( 'active', x.dataset.mode === mode ) );
		viewer.setRenderMode( mode );

	}
} );
recorder.shots = shots;
recorder.recordShot = ( name, overrides ) => {

	const shot = shots[ name ];
	if ( ! shot ) throw new Error( `No shot "${name}" in Video/Shots (have: ${Object.keys( shots ).join( ', ' ) || 'none'})` );
	return recorder.record( { name, ...shot }, overrides );

};
window.recorder = recorder;
const loader = $( 'loader' );
const loaderText = $( 'loader-text' );
const loaderBar = $( 'loader-bar' );
let panel;

function setProgress( p, text ) {

	loaderBar.style.strokeDashoffset = String( 125.7 * ( 1 - p ) );
	if ( text ) loaderText.textContent = text;

}

function fail( err ) {

	console.error( err );
	loader.classList.remove( 'hide' );
	loaderText.innerHTML = '';
	loaderText.append( Object.assign( document.createElement( 'span' ), { className: 'error', textContent: String( err?.message || err ) } ) );

}

let hideLoader = 0;
viewer.on( 'loading', ( { name, progress, text } ) => {

	clearTimeout( hideLoader ); // the next load can start before the last one's fade-out
	loader.classList.remove( 'hide' );
	setProgress( progress, text ?? ( progress < 1 ? `Loading ${name}… ${Math.round( progress * 100 )}%` : 'Compiling shaders…' ) );

} );

viewer.on( 'loaded', ( { name, stats } ) => {

	$( 'model-name' ).textContent = name;
	const fmt = ( n ) => n >= 1000 ? ( n / 1000 ).toFixed( 1 ) + 'k' : String( n );
	$( 'stats' ).innerHTML = [
		[ fmt( stats.triangles ), 'tris' ], [ fmt( stats.vertices ), 'verts' ], [ stats.materials, 'materials' ],
		[ stats.textures, 'textures' ], [ stats.bones, 'bones' ], [ stats.influences, 'influences' ], [ stats.morphs, 'morphs' ]
	].map( ( [ v, l ] ) => `<span><b>${v}</b> ${l}</span>` ).join( '' );
	document.querySelectorAll( '[data-shot]' ).forEach( ( b ) => b.classList.toggle( 'active', b.dataset.shot === 'body' ) );
	panel?.render();
	hideLoader = setTimeout( () => loader.classList.add( 'hide' ), 150 );

} );

// ---- the shared config (Settings/Default.json), applied to every character
let startupSettings = null; // the look before any saved settings: what "Reset" returns to
let currentKey = null;
const settingsState = { status: '' };
const storageKey = ( key ) => `characterSettings:${key}`;
const safeKey = ( name ) => String( name ).replace( /[^\w.-]+/g, '_' );

async function storedSettings( key ) {

	try {

		const local = localStorage.getItem( storageKey( key ) );
		if ( local ) return { data: JSON.parse( local ), source: 'this browser' };

	} catch {}

	// dev: read the file fresh from disk (it may have been saved since the page was built)
	if ( import.meta.env.DEV ) {

		try {

			const r = await fetch( `/__settings?file=${encodeURIComponent( key )}.json` );
			if ( r.ok ) {

				const data = await r.json();
				if ( data ) settingsFiles[ key ] = data;
				else delete settingsFiles[ key ];

			}

		} catch {}

	}

	return settingsFiles[ key ] ? { data: settingsFiles[ key ], source: `Settings/${key}.json` } : null;

}

let savedAnimation = null; // the config's animation section, kept by Save on static test models

async function applyCharacterSettings( key ) {

	currentKey = key;
	startupSettings ??= captureSettings( viewer );
	let saved = await storedSettings( CONFIG );
	let inherited = false;
	if ( ! saved && TESTING ) {

		// testing starts as a copy of the viewer's config, until its own is saved
		saved = await storedSettings( 'Default' );
		inherited = !! saved;

	}

	savedAnimation = ( saved?.data ?? startupSettings ).animation;
	// a character file's own look (CharacterPack.js) goes on top of the shared config
	const look = viewer.character.pack?.settings;
	try {

		await applySettings( viewer, saved?.data ?? startupSettings, { animations, faceAnimations } );
		if ( look ) await applySettings( viewer, look, { animations, faceAnimations } );

	} catch ( e ) {

		console.warn( 'Applying saved settings failed:', e );

	}

	settingsState.status = inherited ? `No ${CONFIG}.json yet: started from the viewer's ${saved.source}; Save creates ${CONFIG}.json.`
		: saved ? `Loaded from ${saved.source}.` : `No ${CONFIG}.json yet: Save creates it.`;
	if ( look ) settingsState.status += ' The character file\'s own look is applied on top.';
	panel?.render();

}

// the config has to fit every character: which groom file a character wears stays its own
function sharedSnapshot() {

	const data = { ...captureSettings( viewer ), savedAt: new Date().toISOString() };
	for ( const k of [ 'hair', 'brows', 'lashStrands', 'beard', 'mustache' ] ) if ( data[ k ] ) delete data[ k ].groom;
	// a static test model plays nothing: saving with it loaded keeps the stored animation settings
	if ( viewer.character.staticPose && savedAnimation ) data.animation = savedAnimation;
	return data;

}

const characterSettings = {
	file: `Settings/${CONFIG}.json`,
	get name() {

		return currentKey;

	},
	get status() {

		return settingsState.status;

	},
	async save() {

		const data = sharedSnapshot();
		if ( import.meta.env.DEV ) {

			try {

				const r = await fetch( '/__settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify( { file: `${CONFIG}.json`, data } ) } );
				const res = await r.json();
				if ( ! res.ok ) throw new Error( res.error );
				settingsFiles[ CONFIG ] = data;
				try {

					localStorage.removeItem( storageKey( CONFIG ) );

				} catch {}

				return settingsState.status = `Saved to ${res.path}.`;

			} catch ( e ) {

				console.warn( 'Writing Settings/ failed, saving in the browser instead:', e );

			}

		}

		try {

			localStorage.setItem( storageKey( CONFIG ), JSON.stringify( data ) );
			return settingsState.status = 'Saved in this browser (use Export to keep a file).';

		} catch ( e ) {

			return settingsState.status = `Could not save: ${e.message}`;

		}

	},
	async reset() {

		try {

			localStorage.removeItem( storageKey( CONFIG ) );

		} catch {}

		await applySettings( viewer, startupSettings, { animations, faceAnimations } );
		settingsState.status = settingsFiles[ CONFIG ] ? `Reset to the built-in defaults (Settings/${CONFIG}.json is still on disk; save to overwrite).` : 'Reset to the built-in defaults.';

	},
	exportFile() {

		const data = sharedSnapshot();
		const a = document.createElement( 'a' );
		a.href = URL.createObjectURL( new Blob( [ JSON.stringify( data, null, '\t' ) ], { type: 'application/json' } ) );
		a.download = `${CONFIG}.json`;
		a.click();
		setTimeout( () => URL.revokeObjectURL( a.href ), 1000 );

	},
	async importFile( file ) {

		const data = JSON.parse( await file.text() );
		await applySettings( viewer, data, { animations, faceAnimations } );
		settingsState.status = `Imported ${file.name} (not saved yet).`;

	},
	// one file for this character: its .glb, grooms, eye / teeth maps, swapped face maps (compressed) and current look
	async exportCharacter() {

		const name = currentName ?? 'character';
		const notes = [];
		const data = await exportCharacterFile( viewer, { name, notes } );
		const a = document.createElement( 'a' );
		a.href = URL.createObjectURL( new Blob( [ data ], { type: 'model/gltf-binary' } ) );
		a.download = `${safeKey( name )}.glb`;
		a.click();
		setTimeout( () => URL.revokeObjectURL( a.href ), 1000 );
		const note = notes.length ? ` (${[ ...new Set( notes ) ].join( '; ' )})` : '';
		return `${a.download}: ${( data.byteLength / 1048576 ).toFixed( 1 )} MB${note}`;

	}
};

let currentName = null;

// a local folder of .glb files, previewed one at a time
const folder = new FolderBrowser( $( 'folder' ), { onPick: ( entry ) => loadUrl( entry.url, entry.name ) } );

// One load at a time: what is asked for during a load runs after it, and only the latest of those
// (stepping quickly through a folder skips the ones in between).
let loadQueue = Promise.resolve(), loadTicket = 0;

function loadUrl( url, name ) {

	const ticket = ++ loadTicket;
	folder.select( url );
	loadQueue = loadQueue.then( () => ticket === loadTicket ? loadNow( url, name ) : undefined );
	return loadQueue;

}

async function loadNow( url, name ) {

	try {

		viewer.currentUrl = url;
		currentName = name;
		// the settings go on before the character's shaders compile (they can change them)
		const key = safeKey( models.find( ( m ) => m.url === url )?.file ?? name );
		await viewer.loadModel( url, name, { prepare: () => applyCharacterSettings( key ) } );
		folder.setError( url, null );

	} catch ( e ) {

		folder.setError( url, String( e?.message || e ) );
		fail( e );

	}

}

async function loadFile( file ) {

	const url = URL.createObjectURL( file );
	await loadUrl( url, file.name.replace( /\.(glb|gltf)$/i, '' ) );

}

// ---- mode switch (Viewer | Testing): each mode has its own config, switching reloads
document.body.classList.toggle( 'testing', TESTING );
document.querySelectorAll( '[data-viewer-mode]' ).forEach( ( b ) => {

	b.classList.toggle( 'active', b.dataset.viewerMode === MODE );
	b.addEventListener( 'click', () => switchMode( b.dataset.viewerMode ) );

} );

// ---- toolbar
document.querySelectorAll( '[data-shot]' ).forEach( ( b ) => b.addEventListener( 'click', () => {

	document.querySelectorAll( '[data-shot]' ).forEach( ( x ) => x.classList.toggle( 'active', x === b ) );
	viewer.frameShot( b.dataset.shot );

} ) );

document.querySelectorAll( '[data-mode]' ).forEach( ( b ) => b.addEventListener( 'click', () => {

	document.querySelectorAll( '[data-mode]' ).forEach( ( x ) => x.classList.toggle( 'active', x === b ) );
	viewer.setRenderMode( b.dataset.mode );

} ) );

const toggleTurntable = () => {

	viewer.turntable = ! viewer.turntable;
	$( 'btn-turntable' ).classList.toggle( 'on', viewer.turntable );

};

// One panel, two tabs: the gear opens "Look", the figure opens "Animation".
// Pressing the button of the tab that is already showing closes the panel.
const syncPanelButtons = () => {

	const open = ! $( 'panel' ).hidden;
	$( 'btn-panel' ).classList.toggle( 'on', open && panel?.tab === 'look' );
	$( 'btn-anim' ).classList.toggle( 'on', open && panel?.tab === 'animation' );

};

const togglePanel = ( tab = 'look' ) => {

	const p = $( 'panel' );
	if ( ! p.hidden && panel?.tab === tab ) p.hidden = true;
	else {

		p.hidden = false;
		panel?.show( tab );

	}

	syncPanelButtons();

};

const screenshot = () => {

	const a = document.createElement( 'a' );
	a.href = viewer.screenshot( 2 );
	a.download = ( $( 'model-name' ).textContent || 'character' ).replace( /\s+/g, '_' ) + '.png';
	a.click();

};

const fullscreen = () => document.fullscreenElement ? document.exitFullscreen() : $( 'app' ).requestFullscreen();

$( 'btn-folder' ).addEventListener( 'click', () => folder.browse() );
$( 'btn-turntable' ).addEventListener( 'click', toggleTurntable );
$( 'btn-panel' ).addEventListener( 'click', () => togglePanel( 'look' ) );
$( 'btn-anim' ).addEventListener( 'click', () => togglePanel( 'animation' ) );
$( 'btn-shot' ).addEventListener( 'click', screenshot );
$( 'btn-full' ).addEventListener( 'click', fullscreen );

window.addEventListener( 'keydown', ( e ) => {

	if ( e.target.closest( 'input, select, textarea' ) ) return;
	const k = e.key.toLowerCase();
	const plain = ! ( e.ctrlKey || e.metaKey || e.altKey ); // Alt+Left, Ctrl+O are the browser's
	if ( k === 't' ) toggleTurntable();
	else if ( k === 's' ) togglePanel( 'look' );
	else if ( k === 'a' ) togglePanel( 'animation' );
	else if ( k === 'p' ) screenshot();
	else if ( k === 'f' ) fullscreen();
	else if ( plain && k === 'o' ) folder.browse();
	else if ( plain && k === 'arrowright' ) folder.step( 1 );
	else if ( plain && k === 'arrowleft' ) folder.step( - 1 );
	else if ( k === '1' ) document.querySelector( '[data-shot=body]' ).click();
	else if ( k === '2' ) document.querySelector( '[data-shot=upper]' ).click();
	else if ( k === '3' ) document.querySelector( '[data-shot=face]' ).click();

} );

// ---- drag & drop
let dragDepth = 0;
window.addEventListener( 'dragenter', ( e ) => {

	e.preventDefault();
	dragDepth ++;
	$( 'drop' ).hidden = false;

} );
window.addEventListener( 'dragleave', () => {

	if ( -- dragDepth <= 0 ) $( 'drop' ).hidden = true;

} );
window.addEventListener( 'dragover', ( e ) => e.preventDefault() );
window.addEventListener( 'drop', async ( e ) => {

	e.preventDefault();
	dragDepth = 0;
	$( 'drop' ).hidden = true;
	try {

		// a folder, or several files at once: listed; a single file: just opened
		const { files, folder: title } = await readDrop( e.dataTransfer );
		const found = files.filter( ( { file } ) => /\.(glb|gltf)$/i.test( file.name ) );
		if ( title || found.length > 1 ) folder.open( files, title ?? 'Dropped files' );
		else if ( found.length ) loadFile( found[ 0 ].file );

	} catch ( err ) {

		fail( err );

	}

} );

// ---- fps
let frames = 0, acc = 0;
viewer.on( 'frame', ( dt ) => {

	frames ++;
	acc += dt;
	if ( acc > 0.5 ) {

		$( 'fps' ).textContent = Math.round( frames / acc ) + ' fps';
		frames = 0; acc = 0;

	}

} );

// ---- boot
( async () => {

	try {

		await viewer.init();

	} catch ( e ) {

		fail( e );
		return;

	}

	$( 'backend' ).textContent = viewer.backend;
	viewer.hair.setCatalog( grooms );
	panel = buildPanel( $( 'panel' ), viewer, {
		models,
		animations,
		onPickModel: ( url ) => loadUrl( url, models.find( ( m ) => m.url === url )?.name ),
		onFile: loadFile,
		onOpenFolder: () => folder.browse(),
		faceAnimations,
		characterSettings,
		testing: TESTING
	} );
	panel.onTab = syncPanelButtons;

	const wanted = new URLSearchParams( location.search ).get( 'model' );
	const startup = TESTING ? DEFAULTS.testModel : DEFAULTS.model;
	const first = models.find( ( m ) => m.name === wanted ) || models.find( ( m ) => m.name === startup ) || models[ 0 ];
	if ( first ) await loadUrl( first.url, first.name );
	else {

		setProgress( 0, 'Drop a .glb character to begin.' );

	}

} )();
