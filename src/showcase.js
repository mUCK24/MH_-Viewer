import { Viewer } from './viewer/Viewer.js';
import { DEFAULTS } from './viewer/defaults.js';
import { captureSettings, applySettings } from './viewer/Settings.js';

/**
 * The showcase: a view-only page for sharing characters (showcase.html, built with
 * `npm run build:showcase`). It ships no characters: the viewer opens character files exported
 * from the full viewer (Settings > Export character file, or scripts/pack-character.mjs) from
 * disk, by button or drag and drop. Each gets the config (Settings/Testing.json, or a config
 * .json opened the same way) with the character file's own look on top. Camera shots, turntable,
 * screenshot and fullscreen only: no settings panel, render modes or shader controls.
 */

const $ = ( id ) => document.getElementById( id );

const foundAnims = import.meta.glob( '../Animations/*.{glb,gltf}', { query: '?url', import: 'default', eager: true } );
const animations = Object.entries( foundAnims ).map( ( [ path, url ] ) => ( { url, fileName: path.split( '/' ).pop(), name: path.split( '/' ).pop().replace( /\.\w+$/, '' ) } ) );

const foundFace = import.meta.glob( '../FaceAnimations/*.json', { query: '?url', import: 'default', eager: true } );
const faceAnimations = Object.entries( foundFace ).map( ( [ path, url ] ) => ( { url, name: path.split( '/' ).pop().replace( /\.json$/i, '' ) } ) );
for ( const a of animations ) a.face = faceAnimations.find( ( f ) => f.name.toLowerCase() === a.name.toLowerCase() ) ?? null;

// the testing config as committed, animation included (falls back to the viewer's): a showcase
// ignores what this browser saved in the full viewer
const configs = import.meta.glob( '../Settings/{Testing,Default}.json', { eager: true, import: 'default' } );
let config = configs[ '../Settings/Testing.json' ] ?? configs[ '../Settings/Default.json' ] ?? null;
let configName = configs[ '../Settings/Testing.json' ] ? 'Testing' : configs[ '../Settings/Default.json' ] ? 'Default' : 'built-in';

const viewer = new Viewer( $( 'viewport' ) );
// the body clip a character starts in is the config's (none: the rest pose, e.g. Testing's A-pose)
const configClip = () => {

	const clip = config ? config.animation?.clip : DEFAULTS.idleAnimation;
	return animations.find( ( a ) => a.name.toLowerCase() === String( clip ).toLowerCase() ) ?? null;

};

viewer.idleAnimation = configClip();

const loader = $( 'loader' );
const loaderText = $( 'loader-text' );
const loaderBar = $( 'loader-bar' );

function setProgress( p, text ) {

	loaderBar.style.strokeDashoffset = String( 125.7 * ( 1 - p ) );
	if ( text ) loaderText.textContent = text;

}

function fail( err ) {

	console.error( err );
	loader.classList.remove( 'hide' );
	$( 'ring' ).hidden = true;
	$( 'start' ).hidden = false; // open something else
	loaderText.innerHTML = '';
	loaderText.append( Object.assign( document.createElement( 'span' ), { className: 'error', textContent: String( err?.message || err ) } ) );

}

viewer.on( 'loading', ( { name, progress, text } ) => {

	loader.classList.remove( 'hide' );
	$( 'start' ).hidden = true;
	$( 'ring' ).hidden = false;
	setProgress( progress, text ?? ( progress < 1 ? `Loading ${name}… ${Math.round( progress * 100 )}%` : 'Compiling shaders…' ) );

} );

viewer.on( 'loaded', ( { name } ) => {

	$( 'model-name' ).textContent = name;
	document.querySelectorAll( '[data-shot]' ).forEach( ( b ) => b.classList.toggle( 'active', b.dataset.shot === 'body' ) );
	setTimeout( () => loader.classList.add( 'hide' ), 150 );

} );

function showConfigName() {

	$( 'config-name' ).textContent = `${configName} config`;

}

// ---- the config, then the character file's own look on top
let startupSettings = null;
let busy = false;

async function applyLook() {

	startupSettings ??= captureSettings( viewer );
	try {

		await applySettings( viewer, config ?? startupSettings, { animations, faceAnimations } );
		const look = viewer.character.pack?.settings;
		if ( look ) await applySettings( viewer, look, { animations, faceAnimations } );

	} catch ( e ) {

		console.warn( 'Applying the look failed:', e );

	}

}

// the characters opened this session ({ url (blob), name, button }), switchable from the toolbar
const models = [];

async function load( model ) {

	if ( busy || viewer.currentUrl === model.url ) return;
	busy = true;
	models.forEach( ( m ) => m.button.classList.toggle( 'active', m === model ) );

	try {

		viewer.currentUrl = model.url;
		await viewer.loadModel( model.url, model.name, { prepare: applyLook } );

	} catch ( e ) {

		fail( e );

	} finally {

		busy = false;

	}

}

function addCharacter( file ) {

	const name = file.name.replace( /\.(glb|gltf)$/i, '' ).replace( /_Groom$/i, '' ).replace( /[_-]+/g, ' ' );
	let model = models.find( ( m ) => m.fileName === file.name && m.size === file.size );
	if ( ! model ) {

		model = { url: URL.createObjectURL( file ), name, fileName: file.name, size: file.size };
		model.button = Object.assign( document.createElement( 'button' ), { textContent: name, title: file.name } );
		model.button.addEventListener( 'click', () => load( model ) );
		models.push( model );
		$( 'characters' ).append( model.button );
		$( 'characters' ).hidden = $( 'characters-sep' ).hidden = false;

	}

	return model;

}

async function openConfig( file ) {

	try {

		const data = JSON.parse( await file.text() );
		if ( ! data || typeof data !== 'object' || Array.isArray( data ) ) throw new Error( 'not a viewer config' );
		config = data;
		configName = file.name.replace( /\.json$/i, '' );
		viewer.idleAnimation = configClip();
		showConfigName();
		if ( viewer.character.root && ! busy ) await applyLook();

	} catch ( e ) {

		alert( `Could not open ${file.name} as a config: ${e.message}` );

	}

}

async function openFiles( files ) {

	files = [ ...files ];
	for ( const f of files.filter( ( f ) => /\.json$/i.test( f.name ) ) ) await openConfig( f );
	const added = files.filter( ( f ) => /\.(glb|gltf)$/i.test( f.name ) ).map( addCharacter );
	if ( added.length ) await load( added[ 0 ] );

}

// ---- file pickers and drag & drop
const pick = ( accept ) => {

	const input = Object.assign( document.createElement( 'input' ), { type: 'file', accept, multiple: true } );
	input.addEventListener( 'change', () => openFiles( input.files ) );
	input.click();

};

document.querySelectorAll( '[data-open=character]' ).forEach( ( b ) => b.addEventListener( 'click', () => pick( '.glb,.gltf' ) ) );
document.querySelectorAll( '[data-open=config]' ).forEach( ( b ) => b.addEventListener( 'click', () => pick( '.json' ) ) );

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
window.addEventListener( 'drop', ( e ) => {

	e.preventDefault();
	dragDepth = 0;
	$( 'drop' ).hidden = true;
	openFiles( e.dataTransfer.files );

} );

// ---- toolbar
document.querySelectorAll( '[data-shot]' ).forEach( ( b ) => b.addEventListener( 'click', () => {

	document.querySelectorAll( '[data-shot]' ).forEach( ( x ) => x.classList.toggle( 'active', x === b ) );
	viewer.frameShot( b.dataset.shot );

} ) );

const toggleTurntable = () => {

	viewer.turntable = ! viewer.turntable;
	$( 'btn-turntable' ).classList.toggle( 'on', viewer.turntable );

};

const screenshot = () => {

	if ( ! viewer.character.root ) return;
	const a = document.createElement( 'a' );
	a.href = viewer.screenshot( 2 );
	a.download = ( $( 'model-name' ).textContent || 'character' ).replace( /\s+/g, '_' ) + '.png';
	a.click();

};

const fullscreen = () => document.fullscreenElement ? document.exitFullscreen() : $( 'app' ).requestFullscreen();

$( 'btn-turntable' ).addEventListener( 'click', toggleTurntable );
$( 'btn-shot' ).addEventListener( 'click', screenshot );
$( 'btn-full' ).addEventListener( 'click', fullscreen );

window.addEventListener( 'keydown', ( e ) => {

	const k = e.key.toLowerCase();
	if ( k === 't' ) toggleTurntable();
	else if ( k === 'p' ) screenshot();
	else if ( k === 'f' ) fullscreen();
	else if ( k === 'o' ) pick( '.glb,.gltf' );
	else if ( k === '1' ) document.querySelector( '[data-shot=body]' ).click();
	else if ( k === '2' ) document.querySelector( '[data-shot=upper]' ).click();
	else if ( k === '3' ) document.querySelector( '[data-shot=face]' ).click();
	else if ( ( k === 'arrowright' || k === 'arrowleft' ) && models.length > 1 ) {

		const i = models.findIndex( ( m ) => m.url === viewer.currentUrl );
		load( models[ ( i + ( k === 'arrowright' ? 1 : models.length - 1 ) ) % models.length ] );

	}

} );

// ---- boot
showConfigName();
( async () => {

	try {

		await viewer.init();

	} catch ( e ) {

		fail( e );
		return;

	}

	$( 'ring' ).hidden = true;
	setProgress( 0, 'Open or drop a character file (.glb) exported from the viewer.' );
	$( 'start' ).hidden = false;

} )();
