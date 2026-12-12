import * as THREE from 'three/webgpu';
import { loadMapTexture, ktx2Last } from './HeadMaps.js';

/**
 * Unreal's baked eye maps per character, from Models/Eyes:
 *
 *   <Character>_Iris_BC.jpg    iris colour, the iris alone filling the map (T_EyeIrisL_BC)
 *   <Character>_Iris_N.jpg     iris normal, DirectX (T_EyeIrisL_N)
 *   <Character>_Sclera_BC.jpg  sclera colour over the eye uv (T_EyeScleraL_BC)
 *   <Character>_Sclera_N.jpg   sclera normal, DirectX (T_EyeScleraL_N)
 *
 * exported from the MetaHuman's Face/Baked folder (claude/README.md, Eye maps). A set applies to every
 * model whose file name starts with <Character> ("Realestate" -> Realestate, Realestate_Groom); the
 * longest match wins. The glTF exports only carry one 512² eye texture, the baked iris map is 2k.
 *
 * Each map may also be there as <name>.ktx2 (scripts/ktx2-maps.mjs), which wins over the image. Builds
 * ship only the .ktx2 (vite.config.js leaves the image glob out).
 */
const found = {
	...import.meta.glob( '../../Models/Eyes/*.{png,jpg,jpeg,webp}', { query: '?url', import: 'default', eager: true } ),
	...import.meta.glob( '../../Models/Eyes/*.ktx2', { query: '?url', import: 'default', eager: true } )
};
const KEYS = { iris_bc: 'iris', iris_n: 'irisNormal', sclera_bc: 'sclera', sclera_n: 'scleraNormal' };
const norm = ( s ) => s.toLowerCase().replace( /[^a-z0-9]/g, '' );

// character -> { iris, irisNormal, sclera, scleraNormal } urls (or Files)
function collect( entries ) {

	const sets = new Map();
	for ( const [ file, source ] of ktx2Last( entries ) ) {

		const m = file.match( /^(.+)_(iris|sclera)_(bc|n)\.\w+$/i );
		if ( ! m ) continue;
		if ( ! sets.has( m[ 1 ] ) ) sets.set( m[ 1 ], {} );
		sets.get( m[ 1 ] )[ KEYS[ ( m[ 2 ] + '_' + m[ 3 ] ).toLowerCase() ] ] = source;

	}

	return sets;

}

const sets = collect( Object.entries( found ).map( ( [ path, url ] ) => [ path.split( '/' ).pop(), url ] ) );

/**
 * The eye map set for a model (file or display name), or null. `files` ([ name, File ] pairs, a
 * character pack's Eyes/) are the model's own: their set applies whatever the model is called.
 */
export function eyeMapSet( modelName, files = null ) {

	const n = norm( modelName );
	const complete = [ ...( files ? collect( files ) : sets ) ].filter( ( [ , urls ] ) => urls.iris && urls.sclera );
	let best = null;
	for ( const [ name, urls ] of complete ) {

		if ( n.startsWith( norm( name ) ) && ( ! best || name.length > best.name.length ) ) best = { name, urls };

	}

	if ( ! best && files && complete.length ) best = { name: complete[ 0 ][ 0 ], urls: complete[ 0 ][ 1 ] };
	return best;

}

/**
 * Loads the model's eye map set onto its eye materials. Returns the set name, or null when the model
 * has none (the materials keep the glTF eye texture).
 */
export async function applyEyeMaps( root, modelName, { anisotropy = 8, files = null } = {} ) {

	const materials = new Set();
	root.traverse( ( o ) => o.material?.isEyeMaterial && materials.add( o.material ) );
	const set = eyeMapSet( modelName, files );
	if ( ! set || ! materials.size ) return null;

	const load = async ( key, kind ) => {

		const url = set.urls[ key ];
		if ( ! url ) return null;
		const tex = await loadMapTexture( url, kind, { anisotropy } );
		// the iris map is sampled past its edge (the soft cornea mask): clamp, don't repeat
		tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
		return tex;

	};

	const [ iris, irisNormal, sclera, scleraNormal ] = await Promise.all( [
		load( 'iris', 'map' ), load( 'irisNormal', 'normalMap' ), load( 'sclera', 'map' ), load( 'scleraNormal', 'normalMap' )
	] );
	for ( const m of materials ) {

		m.setEyeMaps( { iris, irisNormal, sclera, scleraNormal } );
		m.addEventListener( 'dispose', () => [ iris, irisNormal, sclera, scleraNormal ].forEach( ( t ) => t?.dispose() ) );

	}

	return set.name;

}
