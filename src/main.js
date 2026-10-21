import { Node } from 'three/webgpu';
import { Viewer } from './viewer/Viewer.js';

if ( import.meta.env.DEV && new URLSearchParams( location.search ).has( 'debug' ) ) Node.captureStackTrace = true;
import { buildPanel } from './ui/Panel.js';
import { skinParams } from './viewer/materials/SkinMaterial.js';
import { eyeParams } from './viewer/materials/EyeMaterial.js';
import { DEFAULTS } from './viewer/defaults.js';

const $ = ( id ) => document.getElementById( id );

// Every .glb/.gltf in /Models is picked up automatically.
const found = import.meta.glob( '../Models/*.{glb,gltf}', { query: '?url', import: 'default', eager: true } );
const models = Object.entries( found )
	.map( ( [ path, url ] ) => ( { url, name: path.split( '/' ).pop().replace( /\.(glb|gltf)$/i, '' ).replace( /[_-]+/g, ' ' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name ) );

// Body animations live in /Animations; DEFAULTS.idleAnimation picks the idle by file name.
const foundAnims = import.meta.glob( '../Animations/*.{fbx,glb,gltf}', { query: '?url', import: 'default', eager: true } );
const animations = Object.entries( foundAnims ).map( ( [ path, url ] ) => ( { url, fileName: path.split( '/' ).pop(), name: path.split( '/' ).pop().replace( /\.\w+$/, '' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name, undefined, { numeric: true } ) );

// Strand grooms (.hair, see scripts/groom2hair.mjs) live in /Hair; each names the model it fits.
const foundHair = import.meta.glob( '../Hair/*.hair', { query: '?url', import: 'default', eager: true } );
const grooms = Object.entries( foundHair ).map( ( [ path, url ] ) => ( { url, fileName: path.split( '/' ).pop(), name: path.split( '/' ).pop().replace( /\.hair$/i, '' ).replace( /[_-]+/g, ' ' ) } ) )
	.sort( ( a, b ) => a.name.localeCompare( b.name ) );

const viewer = new Viewer( $( 'viewport' ) );
viewer.idleAnimation = animations.find( ( a ) => a.name.toLowerCase() === DEFAULTS.idleAnimation.toLowerCase() ) ?? null;
if ( import.meta.env.DEV ) Object.assign( window, { viewer, skinParams, eyeParams } );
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

viewer.on( 'loading', ( { name, progress, text } ) => {

	loader.classList.remove( 'hide' );
	setProgress( progress, text ?? ( progress < 1 ? `Loading ${name}… ${Math.round( progress * 100 )}%` : 'Compiling shaders…' ) );

} );

viewer.on( 'loaded', ( { name, stats } ) => {

	$( 'model-name' ).textContent = name;
	const fmt = ( n ) => n >= 1000 ? ( n / 1000 ).toFixed( 1 ) + 'k' : String( n );
	$( 'stats' ).innerHTML = [
		[ fmt( stats.triangles ), 'tris' ], [ fmt( stats.vertices ), 'verts' ], [ stats.materials, 'materials' ],
		[ stats.textures, 'textures' ], [ stats.bones, 'bones' ], [ stats.morphs, 'morphs' ]
	].map( ( [ v, l ] ) => `<span><b>${v}</b> ${l}</span>` ).join( '' );
	document.querySelectorAll( '[data-shot]' ).forEach( ( b ) => b.classList.toggle( 'active', b.dataset.shot === 'body' ) );
	panel?.render();
	setTimeout( () => loader.classList.add( 'hide' ), 150 );

} );

async function loadUrl( url, name ) {

	try {

		viewer.currentUrl = url;
		await viewer.loadModel( url, name );

	} catch ( e ) {

		fail( e );

	}

}

async function loadFile( file ) {

	const url = URL.createObjectURL( file );
	await loadUrl( url, file.name.replace( /\.(glb|gltf)$/i, '' ) );

}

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

$( 'btn-turntable' ).addEventListener( 'click', toggleTurntable );
$( 'btn-panel' ).addEventListener( 'click', () => togglePanel( 'look' ) );
$( 'btn-anim' ).addEventListener( 'click', () => togglePanel( 'animation' ) );
$( 'btn-shot' ).addEventListener( 'click', screenshot );
$( 'btn-full' ).addEventListener( 'click', fullscreen );

window.addEventListener( 'keydown', ( e ) => {

	if ( e.target.closest( 'input, select, textarea' ) ) return;
	const k = e.key.toLowerCase();
	if ( k === 't' ) toggleTurntable();
	else if ( k === 's' ) togglePanel( 'look' );
	else if ( k === 'a' ) togglePanel( 'animation' );
	else if ( k === 'p' ) screenshot();
	else if ( k === 'f' ) fullscreen();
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
window.addEventListener( 'drop', ( e ) => {

	e.preventDefault();
	dragDepth = 0;
	$( 'drop' ).hidden = true;
	const file = [ ...e.dataTransfer.files ].find( ( f ) => /\.(glb|gltf)$/i.test( f.name ) );
	if ( file ) loadFile( file );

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
		onFile: loadFile
	} );
	panel.onTab = syncPanelButtons;

	const wanted = new URLSearchParams( location.search ).get( 'model' );
	const first = models.find( ( m ) => m.name === wanted ) || models[ 0 ];
	if ( first ) await loadUrl( first.url, first.name );
	else {

		setProgress( 0, 'Drop a .glb character to begin.' );

	}

} )();
