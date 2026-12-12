import { loadMapTexture, ktx2Last } from './HeadMaps.js';
import { TeethMaterial } from './materials/TeethMaterial.js';

/**
 * Unreal's baked teeth maps, one set for every character (Models/Teeth):
 *
 *   Common_Teeth_BC.jpg   colour, mouth occlusion baked in (T_Teeth_BC)
 *   Common_Teeth_N.jpg    normal, DirectX (T_Teeth_N)
 *   Common_Teeth_SRM.jpg  R specular, G roughness (T_Teeth_SRM), B the teeth mask (T_Teeth_Masks_001.R)
 *
 * exported from a MetaHuman's Face/Baked folder (claude/README.md, Teeth maps; Pia's set). Every
 * character whose mouth is a TeethMaterial gets it. The three textures load once and stay for the
 * session (`userData.shared`: Character.dispose leaves them), so a character switch uploads nothing.
 *
 * A character pack (CharacterPack.js) made before the common set may still carry its own
 * Teeth/<name>_Teeth_{BC,N,SRM} set: that one applies to it, and is freed with it.
 *
 * A <name>.ktx2 of a map (scripts/ktx2-maps.mjs) wins over the image; builds ship only the .ktx2.
 */
const found = {
	...import.meta.glob( '../../Models/Teeth/Common_Teeth_*.{png,jpg,jpeg,webp}', { query: '?url', import: 'default', eager: true } ),
	...import.meta.glob( '../../Models/Teeth/Common_Teeth_*.ktx2', { query: '?url', import: 'default', eager: true } )
};
const KEYS = { bc: 'color', n: 'normal', srm: 'srm' };

// name -> { color, normal, srm } urls (or Files)
function collect( entries ) {

	const sets = new Map();
	for ( const [ file, source ] of ktx2Last( entries ) ) {

		const m = file.match( /^(.+)_teeth_(bc|n|srm)\.\w+$/i );
		if ( ! m ) continue;
		if ( ! sets.has( m[ 1 ] ) ) sets.set( m[ 1 ], {} );
		sets.get( m[ 1 ] )[ KEYS[ m[ 2 ].toLowerCase() ] ] = source;

	}

	return sets;

}

const complete = ( urls ) => urls && urls.color && urls.normal && urls.srm;
const COMMON = collect( Object.entries( found ).map( ( [ path, url ] ) => [ path.split( '/' ).pop(), url ] ) ).get( 'Common' );

/**
 * The teeth map set a model uses: its pack's own (`files`, [ name, File ] pairs of an old pack's
 * Teeth/), else the common one; null when there is none.
 */
export function teethMapSet( files = null ) {

	if ( files ) {

		const own = [ ...collect( files ) ].find( ( [ , urls ] ) => complete( urls ) );
		if ( own ) return { name: own[ 0 ], urls: own[ 1 ], shared: false };

	}

	return complete( COMMON ) ? { name: 'Common', urls: COMMON, shared: true } : null;

}

let common = null; // the common set's textures (a promise: two loads at once share it)

function loadSet( urls, anisotropy ) {

	return Promise.all( [
		loadMapTexture( urls.color, 'map', { anisotropy } ),
		loadMapTexture( urls.normal, 'normalMap', { anisotropy } ),
		loadMapTexture( urls.srm, 'roughnessMap', { anisotropy } )
	] ).then( ( [ color, normal, srm ] ) => ( { color, normal, srm } ) );

}

function commonTextures( anisotropy ) {

	if ( ! common ) {

		common = loadSet( COMMON, anisotropy ).then( ( maps ) => {

			for ( const t of Object.values( maps ) ) t.userData.shared = true;
			return maps;

		} );
		common.catch( () => common = null ); // a failed load is tried again next time

	}

	return common;

}

/**
 * Replaces the model's teeth material with Unreal's baked teeth shading (TeethMaterial with maps).
 * Returns the set name ('Common', or an old pack's own set), or null when there is none.
 */
export async function applyTeethMaps( root, { anisotropy = 8, files = null } = {} ) {

	const meshes = [];
	root.traverse( ( o ) => o.isMesh && o.material?.isTeethMaterial && meshes.push( o ) );
	const set = teethMapSet( files );
	if ( ! set || ! meshes.length ) return null;

	const maps = set.shared ? await commonTextures( anisotropy ) : await loadSet( set.urls, anisotropy );
	for ( const mesh of meshes ) {

		const old = mesh.material;
		const m = new TeethMaterial( old.sourceParams, mesh.geometry, maps );
		m.name = old.name;
		m.side = old.side;
		mesh.material = m;
		// the glTF's own teeth images are replaced (never uploaded: the character isn't drawn yet)
		const used = new Set( Object.values( m ).filter( ( v ) => v?.isTexture ) );
		for ( const k in old ) if ( old[ k ]?.isTexture && ! used.has( old[ k ] ) && ! old[ k ].userData.shared ) old[ k ].dispose();
		old.dispose();
		// an old pack's own set goes with the character (the SRM map is only in the shader nodes)
		if ( ! set.shared ) m.addEventListener( 'dispose', () => Object.values( maps ).forEach( ( t ) => t.dispose() ) );

	}

	return set.name;

}
