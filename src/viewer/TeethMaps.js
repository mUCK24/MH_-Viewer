import { loadMapTexture } from './HeadMaps.js';
import { TeethMaterial } from './materials/TeethMaterial.js';

/**
 * Unreal's baked teeth maps per character, from Models/Teeth:
 *
 *   <Character>_Teeth_BC.jpg   colour, mouth occlusion baked in (T_Teeth_BC)
 *   <Character>_Teeth_N.jpg    normal, DirectX (T_Teeth_N)
 *   <Character>_Teeth_SRM.jpg  R specular, G roughness (T_Teeth_SRM), B the teeth mask (T_Teeth_Masks_001.R)
 *
 * exported from the MetaHuman's Face/Baked folder (claude/README.md, Teeth maps). A set applies to
 * every model whose file name starts with <Character> ("Pia" -> Pia, Pia_Head); the longest match
 * wins. Characters without a set keep the painted-atlas TeethMaterial.
 */
const found = import.meta.glob( '../../Models/Teeth/*.{png,jpg,jpeg,webp}', { query: '?url', import: 'default', eager: true } );
const KEYS = { bc: 'color', n: 'normal', srm: 'srm' };
const norm = ( s ) => s.toLowerCase().replace( /[^a-z0-9]/g, '' );

// character -> { color, normal, srm } urls (or Files)
function collect( entries ) {

	const sets = new Map();
	for ( const [ file, source ] of entries ) {

		const m = file.match( /^(.+)_teeth_(bc|n|srm)\.\w+$/i );
		if ( ! m ) continue;
		if ( ! sets.has( m[ 1 ] ) ) sets.set( m[ 1 ], {} );
		sets.get( m[ 1 ] )[ KEYS[ m[ 2 ].toLowerCase() ] ] = source;

	}

	return sets;

}

const sets = collect( Object.entries( found ).map( ( [ path, url ] ) => [ path.split( '/' ).pop(), url ] ) );

/**
 * The teeth map set for a model (file or display name), or null. `files` ([ name, File ] pairs, a
 * character pack's Teeth/) are the model's own: their set applies whatever the model is called.
 */
export function teethMapSet( modelName, files = null ) {

	const n = norm( modelName );
	const complete = [ ...( files ? collect( files ) : sets ) ].filter( ( [ , urls ] ) => urls.color && urls.normal && urls.srm );
	let best = null;
	for ( const [ name, urls ] of complete ) {

		if ( n.startsWith( norm( name ) ) && ( ! best || name.length > best.name.length ) ) best = { name, urls };

	}

	if ( ! best && files && complete.length ) best = { name: complete[ 0 ][ 0 ], urls: complete[ 0 ][ 1 ] };
	return best;

}

/**
 * Replaces the model's teeth material with Unreal's baked teeth shading (TeethMaterial with maps).
 * Returns the set name, or null when the model has none.
 */
export async function applyTeethMaps( root, modelName, { anisotropy = 8, files = null } = {} ) {

	const meshes = [];
	root.traverse( ( o ) => o.isMesh && o.material?.isTeethMaterial && meshes.push( o ) );
	const set = teethMapSet( modelName, files );
	if ( ! set || ! meshes.length ) return null;

	const [ color, normal, srm ] = await Promise.all( [
		loadMapTexture( set.urls.color, 'map', { anisotropy } ),
		loadMapTexture( set.urls.normal, 'normalMap', { anisotropy } ),
		loadMapTexture( set.urls.srm, 'roughnessMap', { anisotropy } )
	] );
	for ( const mesh of meshes ) {

		const old = mesh.material;
		const m = new TeethMaterial( old.sourceParams, mesh.geometry, { color, normal, srm } );
		m.name = old.name;
		m.side = old.side;
		mesh.material = m;
		old.dispose();
		m.addEventListener( 'dispose', () => [ color, normal, srm ].forEach( ( t ) => t.dispose() ) );

	}

	return set.name;

}
