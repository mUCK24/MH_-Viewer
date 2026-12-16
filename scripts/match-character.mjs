#!/usr/bin/env node
/**
 * Phase 1 of claude/PLAN_ALL_CHARACTERS.md: maps every character of the Unreal manifest
 * (scripts/ue_character_manifest.py) onto its MH2Web library .glb and decides, per primitive, what
 * the build does with it. Reads only the GLBs' JSON chunks; writes nothing but the match file.
 *
 *   node scripts/match-character.mjs [Settings/characters.manifest.json] [O:/Projects/MH2Web/viewer/public]
 *        [-o Settings/characters.match.json] [--only A,B] [--review <dir>]
 *
 * Per character: the library folder and file (same pick as the dev server's character library:
 * <folder>.glb, else the first non-*_Lite .glb; the *_Lite.glb when that one has no meshes), every mesh node's primitives with a role, and
 * the strip-glb.mjs arguments:
 *
 *   head        the head skin (the skin primitive of the mesh that holds the eyes / teeth): its
 *               base colour / normal / roughness images are swapped for the BP's face maps
 *               (`images`: glTF image name -> manifest role; `addTexture`: slots it lacks)
 *   body        other skin (hands, arms, legs): kept with the GLB's textures
 *   cloth       everything else that is visible: kept with the GLB's textures
 *   eyes, eyeOcclusion, hidden: kept
 *   teeth       kept as geometry; its images are listed in `dropImages` (the common teeth set replaces them)
 *   hairCard    scalp / brow / beard / moustache cards, `cardKind` says which: removed
 *   lashes      lash cards: removed
 *
 * `strip.keep` = the nodes with any kept primitive (a node of cards only is dropped whole),
 * `strip.dropMaterial` = card / lash materials inside kept nodes. A character is `status:
 * "ambiguous"` (not guessed; resolve by hand, e.g. with an entry in OVERRIDES) when its head can't
 * be told, a card would go without a visible BP groom of its kind to replace it (lashes excepted:
 * those are always removed and only reported), or a material name is shared by a kept and a dropped
 * primitive (REMOVE_WITHOUT_GROOM lists the cards the user chose to remove anyway). --review <dir> writes the base-colour image of each ambiguous primitive there.
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const OUT = opt( '-o', 'Settings/characters.match.json' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const REVIEW = opt( '--review', '' );
const [ MANIFEST = 'Settings/characters.manifest.json', LIBRARY = 'O:/Projects/MH2Web/viewer/public' ] = args;

// Unreal folder (AS_MH, MHbackup) -> MH2Web folder, where the names differ
const ALIASES = { Kioko: 'Kiko', Chinese_M_V2: 'Chinese_M2', Laborer: 'Laborer_M', Police_F: 'Police2_F', Sales_Women: 'Sales_F', Sales_Man: 'Sales_M' };

// characters whose library folder only has the *_Lite.glb (94-103 of the 242-251 face morph targets):
// the full model, from the folder the library was published from
const FULL_MODELS = {
	Pilot_F_2: 'O:/Downloads/Web_MH/Pilot_F_2/Pilot_F_2.glb',
	Sales_Man: 'O:/Downloads/Web_MH/Sales_M/Sales_M.glb',
	School_OfficerM: 'O:/Downloads/Web_MH/School_OfficerM/School_OfficerM.glb',
	// not in the library at all
	Female_Doctor: 'O:/Downloads/Web_MH/FemaleDoctor/FemaleDoctor.glb',
	Gladiator_M: 'O:/Downloads/Web_MH/Gladiator_M/Gladiator.glb', // Unreal folder GLADIATOR: rename its manifest entry
	FormalWomen1: 'Y:/MH_Build/three/models/FormalWomen1.glb', // the user's archives, 2026-12-16
	Jesse: 'Y:/MH_Build/three/models/JesseMH.glb'
};

// hand decisions for primitives the rules can't decide: { <character>: { '<node>/<material>': role } }
const OVERRIDES = {};

// cards removed although the BP has no groom of their kind (the user's decision, 2026-12-10:
// requirement 4 holds, these characters end up without that hair): { <character>: [ card kinds ] }
// MHbackup's Busdriver_F, Nurse_F, Paramedic_F and Player_F_2: the same case as Formal_F3 (an empty Hair
// component), the same decision (2026-12-12)
// Most have hair again: another character's, moved to their head (BORROWED in prepare-grooms.mjs)
const REMOVE_WITHOUT_GROOM = {
	NNP_CH2: [ 'hair' ], PNN_CH1: [ 'hair' ], Formal_F3: [ 'hair' ], Indian_F_2: [ 'hair' ],
	Busdriver_F: [ 'hair' ], Nurse_F: [ 'hair' ], Paramedic_F: [ 'hair' ], Player_F_2: [ 'hair' ]
};

// why a card has no groom in its place, when it is known (shown in the character's notes)
const ADVICE = {
	NNP_CH2: 'its hair is a card mesh on the BP\'s "Feet" skeletal mesh component (GLB node Hair.001, mesh "Feet"): the BP shows card hair, no groom',
	PNN_CH1: 'its hair is a card mesh on the BP\'s "Feet" skeletal mesh component (GLB node Hair.001, mesh "Feet"): the BP shows card hair, no groom',
	Formal_F3: 'the BP\'s Hair groom component is empty (no hair in Unreal); the library GLB has hair cards',
	Indian_F_2: 'the BP\'s Hair groom component is empty (no hair in Unreal); the library GLB has hair cards',
	...Object.fromEntries( [ 'Busdriver_F', 'Nurse_F', 'Paramedic_F', 'Player_F_2' ].map( ( c ) => [ c, 'the BP\'s Hair groom component is empty (no hair in Unreal); the library GLB has hair cards' ] ) )
};

// ---- glTF JSON chunk (and the binary, only to write review images)

function readGlb( file, withBin = false ) {

	const fd = fs.openSync( file, 'r' );
	const head = Buffer.alloc( 20 );
	fs.readSync( fd, head, 0, 20, 0 );
	if ( head.readUInt32LE( 0 ) !== 0x46546C67 ) throw new Error( `${file}: not a .glb` );
	const len = head.readUInt32LE( 12 );
	const buf = Buffer.alloc( len );
	fs.readSync( fd, buf, 0, len, 20 );
	let bin = null;
	if ( withBin ) {

		const ch = Buffer.alloc( 8 );
		fs.readSync( fd, ch, 0, 8, 20 + len );
		bin = Buffer.alloc( ch.readUInt32LE( 0 ) );
		fs.readSync( fd, bin, 0, bin.length, 28 + len );

	}

	fs.closeSync( fd );
	return { json: JSON.parse( buf.toString( 'utf8' ) ), bin };

}

// ---- library

const norm = ( s ) => s.toLowerCase().replace( /[^a-z0-9]/g, '' );

function libraryFolders() {

	const out = new Map();
	for ( const dir of fs.readdirSync( LIBRARY, { withFileTypes: true } ) ) {

		if ( ! dir.isDirectory() || dir.name === 'Animations' ) continue;
		const folder = path.join( LIBRARY, dir.name );
		const full = fs.readdirSync( folder ).filter( ( f ) => /\.glb$/i.test( f ) && ! /_lite\.glb$/i.test( f ) );
		if ( full.length === 0 ) continue;
		let file = full.find( ( f ) => f.toLowerCase() === dir.name.toLowerCase() + '.glb' ) ?? full[ 0 ];
		// a broken full model (Pilot_F_1.glb is an empty 132-byte glTF): its *_Lite.glb, the only usable one
		const lite = fs.readdirSync( folder ).find( ( f ) => /_lite\.glb$/i.test( f ) );
		if ( lite && ! ( readGlb( path.join( folder, file ) ).json.meshes?.length ) ) file = lite;
		out.set( dir.name, file );

	}

	return out;

}

function findFolder( c, folders ) {

	if ( ALIASES[ c ] && folders.has( ALIASES[ c ] ) ) return { folder: ALIASES[ c ], how: 'alias' };
	if ( folders.has( c ) ) return { folder: c, how: 'exact' };
	const loose = [ ...folders.keys() ].filter( ( f ) => norm( f ) === norm( c ) );
	if ( loose.length === 1 ) return { folder: loose[ 0 ], how: 'loose' };
	return null;

}

// ---- roles: CharacterMaterials.js classifyMaterial (ROLE_RULES + the cut-out card texture test), split further

const ROLE_RULES = [
	[ 'hidden', /(^|[^a-z])hide|invisible|proxy|collision/i ],
	[ 'eyeOcclusion', /occlusion|tearline|eye_?edge|eyeshell|eye_?shell/i ],
	[ 'hairCard', /lash|brow|hair|beard|goatee|stubble|sideburn|stach|fuzz|peach/i ],
	[ 'eye', /eye|iris|cornea|sclera/i ],
	[ 'mouth', /teeth|tooth|tongue|gum|mouth|saliva/i ],
	[ 'skin', /skin|head|face|body|torso|arm|leg|hand|feet|foot|neck/i ]
];

function cardKind( text ) {

	if ( /lash/i.test( text ) ) return 'lashes';
	if ( /stach/i.test( text ) ) return 'mustache';
	if ( /beard|goatee|stubble|sideburn/i.test( text ) ) return 'beard';
	if ( /brow/i.test( text ) ) return 'brows';
	if ( /fuzz|peach/i.test( text ) ) return 'fuzz';
	return 'hair';

}

function classify( mat, mapName ) {

	const name = mat.name || '';
	const cutOut = mat.alphaMode === 'BLEND' || mat.alphaMode === 'MASK';
	if ( cutOut && /hair|facial_|beard|goatee|stach|brow/i.test( mapName ) ) return 'hairCard';
	for ( const [ role, re ] of ROLE_RULES ) if ( re.test( name ) ) return role;
	return 'surface';

}

// ---- one character

function imageOf( json, ref ) {

	if ( ! ref ) return null;
	const tex = json.textures?.[ ref.index ];
	if ( ! tex ) return null;
	const src = tex.source ?? tex.extensions?.EXT_texture_webp?.source;
	return src === undefined ? null : { index: src, name: json.images[ src ]?.name ?? null };

}

function texturesOf( json, mat ) {

	const out = [];
	const walk = ( o, key ) => {

		if ( ! o || typeof o !== 'object' ) return;
		if ( /texture$/i.test( key ) && typeof o.index === 'number' ) {

			const img = imageOf( json, o );
			if ( img ) out.push( { slot: key, ...img } );
			return;

		}

		for ( const [ k, v ] of Object.entries( o ) ) walk( v, k );

	};

	walk( mat, '' );
	return out;

}

function matchCharacter( c, entry, folders ) {

	const r = { status: 'ok', notes: [] };
	if ( entry.error ) return { status: 'skip', skip: `manifest: ${entry.error}` };
	const full = FULL_MODELS[ c ];
	const found = full ? { folder: ALIASES[ c ] ?? c, how: ALIASES[ c ] ? 'alias' : 'exact' } : findFolder( c, folders );
	if ( ! found ) return { status: 'skip', skip: 'no library model' };
	r.library = found.folder;
	r.file = full ?? path.posix.join( found.folder, folders.get( found.folder ) );
	if ( full ) r.notes.push( 'the library folder only has the Lite model: built from the full one' );
	if ( found.how !== 'exact' ) r.notes.push( `library folder by ${found.how} match: ${found.folder}` );

	const { json } = readGlb( path.resolve( LIBRARY, r.file ) );
	const over = OVERRIDES[ c ] ?? {};
	const grooms = entry.grooms.filter( ( g ) => g.visible && ! g.hiddenInGame );
	const groomKinds = new Set( grooms.map( ( g ) => g.kind ) );

	// every primitive, with a first role
	const prims = [];
	for ( const [ ni, node ] of json.nodes.entries() ) {

		if ( node.mesh === undefined ) continue;
		const mesh = json.meshes[ node.mesh ];
		for ( const [ pi, p ] of mesh.primitives.entries() ) {

			const mat = json.materials?.[ p.material ] ?? { name: '(none)' };
			const textures = texturesOf( json, mat );
			const map = imageOf( json, mat.pbrMetallicRoughness?.baseColorTexture );
			let role = classify( mat, map?.name ?? '' );
			const key = `${node.name}/${mat.name}`;
			prims.push( { node: node.name, nodeIndex: ni, mesh: mesh.name, primitive: pi, material: mat.name, materialIndex: p.material,
				alpha: mat.alphaMode ?? 'OPAQUE', baseColor: map?.name ?? null, textures, role, key, override: over[ key ] } );

		}

	}

	// the head: the skin primitive in the mesh that also holds the eyes or the teeth
	const faceNodes = new Set( prims.filter( ( p ) => p.role === 'eye' || p.role === 'mouth' ).map( ( p ) => p.nodeIndex ) );
	const headCandidates = prims.filter( ( p ) => faceNodes.has( p.nodeIndex ) && ( p.role === 'skin' || ( p.role === 'surface' && p.alpha !== 'BLEND' ) ) );
	const skinHeads = headCandidates.filter( ( p ) => p.role === 'skin' );
	const heads = skinHeads.length ? skinHeads : headCandidates;
	const unique = new Set( heads.map( ( p ) => p.materialIndex ) );
	let head = null;
	if ( unique.size === 1 ) head = heads[ 0 ];
	else r.notes.push( `head not found (${heads.length ? 'several candidates: ' + [ ...new Set( heads.map( ( p ) => p.key ) ) ].join( ', ' ) : 'no skin primitive next to the eyes / teeth'})` );

	const ambiguous = [];
	for ( const p of prims ) {

		if ( p.override ) {

			p.role = p.override;
			continue;

		}

		if ( head && p.materialIndex === head.materialIndex ) p.role = 'head';
		else if ( p.role === 'skin' ) p.role = /cloth|lace|jewel/i.test( p.material ) ? 'cloth' : 'body';   // M_Necklace_SK_Cloth: "neck"
		else if ( p.role === 'surface' ) p.role = 'cloth';
		else if ( p.role === 'eye' ) p.role = 'eyes';
		else if ( p.role === 'mouth' ) p.role = 'teeth';
		else if ( p.role === 'hairCard' ) {

			p.cardKind = cardKind( `${p.material} ${p.baseColor ?? ''} ${p.node}` );
			if ( p.cardKind === 'lashes' ) p.role = 'lashes';
			else if ( ! groomKinds.has( p.cardKind ) && REMOVE_WITHOUT_GROOM[ c ]?.includes( p.cardKind ) ) {

				p.removedWithoutGroom = true;

			} else if ( ! groomKinds.has( p.cardKind ) ) {

				// removing it would leave nothing in its place: maybe it isn't a card at all (NNP_CH2's "Hair.001" is mesh "Feet")
				p.ambiguous = `${p.cardKind} card without a visible ${p.cardKind} groom in the BP (mesh ${p.mesh}, ${p.alpha}, ${p.baseColor ?? 'no texture'})`;
				ambiguous.push( p );

			}

		}

	}

	// an untextured part of a hair-card mesh goes with the cards (PNN_CH1's "M_Lines": strands hanging from the hairline)
	for ( const p of prims ) {

		if ( p.override || p.role !== 'cloth' || p.baseColor ) continue;
		const card = prims.find( ( q ) => q.nodeIndex === p.nodeIndex && q.role === 'hairCard' );
		if ( ! card ) continue;
		Object.assign( p, { role: 'hairCard', cardKind: card.cardKind, partOf: card.material } );
		if ( card.removedWithoutGroom ) p.removedWithoutGroom = true;
		if ( card.ambiguous ) ambiguous.push( p );

	}

	if ( ! head ) r.status = 'ambiguous';
	if ( ambiguous.length ) r.status = 'ambiguous';
	const bare = prims.filter( ( p ) => p.removedWithoutGroom );
	if ( ( ambiguous.length || bare.length ) && ADVICE[ c ] ) r.notes.push( ADVICE[ c ] );
	if ( bare.length ) r.notes.push( `removed without a groom in their place (decided): ${[ ...new Set( bare.map( ( p ) => `${p.cardKind} cards ${p.key}` ) ) ].join( ', ' )}` );

	const DROP = new Set( [ 'hairCard', 'lashes' ] );
	const kept = ( p ) => ! DROP.has( p.role );
	const keepNodes = [ ...new Set( prims.filter( kept ).map( ( p ) => p.node ) ) ];
	const keptNodeSet = new Set( keepNodes );
	const dropMaterial = [ ...new Set( prims.filter( ( p ) => ! kept( p ) && keptNodeSet.has( p.node ) ).map( ( p ) => p.material ) ) ];
	const droppedNodes = [ ...new Set( prims.filter( ( p ) => ! keptNodeSet.has( p.node ) ).map( ( p ) => p.node ) ) ];

	// strip-glb matches nodes and materials by name: a name used twice must mean the same thing
	const nodeNames = json.nodes.filter( ( n ) => n.mesh !== undefined ).map( ( n ) => n.name.toLowerCase() );
	const dupNodes = keepNodes.filter( ( n ) => nodeNames.filter( ( x ) => x === n.toLowerCase() ).length > 1 );
	if ( dupNodes.length ) {

		r.status = 'ambiguous';
		r.notes.push( `mesh node name used twice: ${dupNodes.join( ', ' )}` );

	}

	const clash = dropMaterial.filter( ( m ) => prims.some( ( p ) => kept( p ) && p.material.toLowerCase() === m.toLowerCase() ) );
	if ( clash.length ) {

		r.status = 'ambiguous';
		r.notes.push( `material name both kept and dropped: ${clash.join( ', ' )}` );

	}

	// head images -> the manifest's face maps
	const images = {}, addTexture = [];
	if ( head ) {

		const mat = json.materials[ head.materialIndex ];
		const fm = entry.faceMaps ?? {};
		const slots = [
			[ 'baseColor', imageOf( json, mat.pbrMetallicRoughness?.baseColorTexture ), fm.baseColor ],
			[ 'normal', imageOf( json, mat.normalTexture ), fm.normal ],
			[ fm.srmf ? 'srmf' : 'roughness', imageOf( json, mat.pbrMetallicRoughness?.metallicRoughnessTexture ), fm.srmf ?? fm.roughness ]
		];
		for ( const [ role, img, ue ] of slots ) {

			if ( ! ue ) {

				r.notes.push( `no ${role} map in the BP's face material: the GLB's ${img?.name ?? '(none)'} stays` );
				continue;

			}

			if ( ! img ) {

				addTexture.push( { slot: role, ue } );
				continue;

			}

			// another material sampling the same image would get the face map too
			const others = prims.filter( ( p ) => p.materialIndex !== head.materialIndex && p.textures.some( ( t ) => t.index === img.index ) );
			if ( others.length ) {

				r.status = 'ambiguous';
				r.notes.push( `head image ${img.name} is also used by ${[ ...new Set( others.map( ( p ) => p.key ) ) ].join( ', ' )}` );

			}

			if ( ! img.name ) {

				r.status = 'ambiguous';
				r.notes.push( `head ${role} image #${img.index} has no name (strip-glb --image needs one)` );

			}

			images[ img.name ?? '#' + img.index ] = { role, ue };

		}

		if ( ! /^head(\.\d+)?$/i.test( head.material ) ) r.notes.push( `head material ${head.material}: groom2hair --fit looks for a material named Head / Head.NNN` );

	}

	const dropImages = [ ...new Set( prims.filter( ( p ) => p.role === 'teeth' ).flatMap( ( p ) => p.textures.map( ( t ) => t.name ?? '#' + t.index ) ) ) ];

	// grooms vs cards
	const cards = prims.filter( ( p ) => p.role === 'hairCard' || p.role === 'lashes' );
	const cardKinds = new Set( cards.map( ( p ) => p.cardKind ?? 'lashes' ) );
	if ( ! groomKinds.has( 'lashes' ) ) r.notes.push( 'no visible lash groom in the BP: lash cards still removed' );
	if ( ! cards.some( ( p ) => p.role === 'lashes' ) ) r.notes.push( 'no lash cards in the GLB' );
	for ( const k of [ 'hair', 'brows', 'beard', 'mustache' ] ) {

		if ( groomKinds.has( k ) && ! cardKinds.has( k ) && k !== 'brows' ) r.notes.push( `BP has a ${k} groom, the GLB no ${k} cards (painted or absent in the export)` );

	}

	r.head = head ? { node: head.node, material: head.material } : null;
	r.primitives = prims.map( ( p ) => ( { node: p.node, mesh: p.mesh, material: p.material, alpha: p.alpha, baseColor: p.baseColor,
		role: p.role, ...( p.cardKind ? { cardKind: p.cardKind } : {} ), ...( p.ambiguous ? { ambiguous: p.ambiguous } : {} ), ...( p.removedWithoutGroom ? { removedWithoutGroom: true } : {} ), ...( p.partOf ? { partOf: p.partOf } : {} ), ...( p.override ? { override: true } : {} ) } ) );
	r.strip = { keep: keepNodes, dropMaterial, images, addTexture, dropImages };
	r.removed = { nodes: droppedNodes, materials: dropMaterial };
	r.grooms = grooms.map( ( g ) => ( { asset: g.asset, kind: g.kind, points: g.points } ) );

	if ( REVIEW && ambiguous.length ) writeReview( c, r.file, ambiguous );
	return r;

}

function writeReview( c, file, prims ) {

	const { json, bin } = readGlb( path.resolve( LIBRARY, file ), true );
	const dir = path.join( REVIEW, c );
	fs.mkdirSync( dir, { recursive: true } );
	for ( const p of prims ) {

		const t = p.textures.find( ( x ) => x.slot === 'baseColorTexture' );
		const img = t && json.images[ t.index ];
		if ( ! img || img.bufferView === undefined ) continue;
		const v = json.bufferViews[ img.bufferView ];
		const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/ktx2': 'ktx2' }[ img.mimeType ] ?? 'bin';
		const out = path.join( dir, `${p.node}__${p.material}.${ext}`.replace( /[\\/:*?"<>|]/g, '_' ) );
		fs.writeFileSync( out, bin.subarray( v.byteOffset ?? 0, ( v.byteOffset ?? 0 ) + v.byteLength ) );

	}

}

// ---- all

const manifest = JSON.parse( fs.readFileSync( MANIFEST, 'utf8' ) );
const folders = libraryFolders();
const previous = fs.existsSync( OUT ) ? JSON.parse( fs.readFileSync( OUT, 'utf8' ) ) : {};
const result = ONLY.length ? previous : {};
for ( const c of Object.keys( manifest ).sort() ) {

	if ( ONLY.length && ! ONLY.includes( c ) ) continue;
	try {

		result[ c ] = matchCharacter( c, manifest[ c ], folders );

	} catch ( e ) {

		result[ c ] = { status: 'error', error: e.message };
		if ( process.env.DEBUG ) console.error( e );

	}

}

fs.writeFileSync( OUT, JSON.stringify( Object.fromEntries( Object.entries( result ).sort() ), null, 1 ) + '\n' );

const by = ( s ) => Object.entries( result ).filter( ( [ , r ] ) => r.status === s );
for ( const [ c, r ] of Object.entries( result ) ) {

	if ( r.status === 'skip' || r.status === 'error' ) continue;
	console.log( `${r.status === 'ok' ? '  ' : '??'} ${c.padEnd( 17 )} ${r.file.padEnd( 34 )} keep ${r.strip.keep.join( ',' )}` +
		`${r.removed.nodes.length ? ' | drop nodes ' + r.removed.nodes.join( ',' ) : ''}${r.strip.dropMaterial.length ? ' | drop mats ' + r.strip.dropMaterial.join( ',' ) : ''}` );

}

console.log( `\n${by( 'ok' ).length} ok, ${by( 'ambiguous' ).length} ambiguous, ${by( 'skip' ).length} skipped, ${by( 'error' ).length} errors -> ${OUT}` );
for ( const [ c, r ] of [ ...by( 'skip' ), ...by( 'error' ) ] ) console.log( `  ${c}: ${r.skip ?? r.error}` );
