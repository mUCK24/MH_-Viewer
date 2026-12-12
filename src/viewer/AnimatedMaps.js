import { loadMapTexture, headSkinMaterials, ktx2Last } from './HeadMaps.js';

/**
 * Unreal's animated face maps, the blink part (Models/Face):
 *
 *   <Character>_Blink_CM1.jpg  the MetaHuman's T_Face_Basecolor_Animated_CM1 (a colour delta, 0.5 = none)
 *   Blink_Mask.jpg             T_head_wm1_msk_01 (shared): R = left lid, G = right lid
 *
 * A closed lid shows skin the open lid folds away, painted with the fold's shadow; Unreal lightens it
 * with the animated map while the blink curve is on (SkinMaterial.setBlinkMaps). A set applies to
 * every model whose file name starts with <Character> ("Pia" -> Pia, Pia_Head); the longest match wins.
 * A <name>.ktx2 of a map (scripts/ktx2-maps.mjs) wins over the image; builds ship only the .ktx2.
 */
const found = {
	...import.meta.glob( '../../Models/Face/*.{png,jpg,jpeg,webp}', { query: '?url', import: 'default', eager: true } ),
	...import.meta.glob( '../../Models/Face/*.ktx2', { query: '?url', import: 'default', eager: true } )
};
const norm = ( s ) => s.toLowerCase().replace( /[^a-z0-9]/g, '' );

// { mask: url, sets: character -> cm1 url } (or Files)
function collect( entries ) {

	const found = { mask: null, sets: new Map() };
	for ( const [ file, source ] of ktx2Last( entries ) ) {

		if ( /^blink_mask\.\w+$/i.test( file ) ) found.mask = source;
		const m = file.match( /^(.+)_blink_cm1\.\w+$/i );
		if ( m ) found.sets.set( m[ 1 ], source );

	}

	return found;

}

const library = collect( Object.entries( found ).map( ( [ path, url ] ) => [ path.split( '/' ).pop(), url ] ) );

/**
 * The blink map set for a model (file or display name), or null: { name, url, mask }. `files`
 * ([ name, File ] pairs, a character pack's Face/) are the model's own: they apply whatever the model
 * is called.
 */
export function blinkMapSet( modelName, files = null ) {

	const { mask, sets } = files ? collect( files ) : library;
	const n = norm( modelName );
	let best = null;
	for ( const [ name, url ] of sets ) {

		if ( n.startsWith( norm( name ) ) && ( ! best || name.length > best.name.length ) ) best = { name, url, mask };

	}

	if ( ! best && files && sets.size ) best = { name: [ ...sets.keys() ][ 0 ], url: [ ...sets.values() ][ 0 ], mask };
	return mask ? best : null;

}

/** Loads the model's blink maps onto its head skin. Returns the set name, or null when it has none. */
export async function applyBlinkMaps( root, modelName, { anisotropy = 8, files = null } = {} ) {

	const set = blinkMapSet( modelName, files );
	const materials = headSkinMaterials( root ).filter( ( m ) => m.setBlinkMaps );
	if ( ! set || ! materials.length ) return null;

	const [ delta, mask ] = await Promise.all( [
		loadMapTexture( set.url, 'normalMap', { anisotropy } ), // linear data
		loadMapTexture( set.mask, 'normalMap', { anisotropy } )
	] );
	for ( const m of materials ) {

		m.setBlinkMaps( delta, mask );
		m.addEventListener( 'dispose', () => [ delta, mask ].forEach( ( t ) => t.dispose() ) );

	}

	return set.name;

}
