#!/usr/bin/env node
/**
 * Body skin to match the head (claude/PLAN_ALL_CHARACTERS.md, after Phase 2's strip). The library GLBs
 * paint the visible body skin (neck, shoulders, arms, hands) into an outfit atlas (`Cloth1`, …),
 * coloured to match the library's own head texture. Phase 2 swaps the head for the BP's `T_Head_BC`,
 * which can be several times brighter or a different hue, so the neck shows a seam.
 *
 *   node scripts/match-body-skin.mjs [--build Y:/MH_Build] [--only A,B] [--report] [--match Settings/characters.match.json]
 *
 * Per character, on <build>/Source/<C>_Groom.glb (in place):
 *
 * - the body: the 3D component (outfit vertices welded by position) that shares vertices with the
 *   head's neck seam, as a MetaHuman body does (98 of them). Garments never touch the head this way,
 *   and a character whose outfit covers the neck has no such component: see "covered neck".
 * - the gain: the head's skin at the neck (the two rings of triangles beside the seam) over the body's
 *   skin colour as a whole (linear RGB, per channel; near-black texels left out, and only the dominant
 *   colour, so fabric painted onto the body doesn't count), scaled so the body's neck comes out as
 *   bright as the head's. Balanced on the neck alone, it turned Indian_F_2's arms yellow (her neck is
 *   redder); sized on the whole body, Viking's torso came out paler than his face.
 * - the fix: the texels under the body's triangles (plus their island padding, up to 1/64 of the
 *   atlas width of texels that no other triangle uses, for filtering and the mip chain) times the
 *   gain, in full on any skin colour (red > green > blue in skin-like ratios, brightness within 6x of
 *   the neck's): anything painted onto the body that isn't skin (blue, teal, grey, black) keeps its
 *   colour, and the garments sharing the atlas don't change.
 *
 * - along the seam: the average matches, but the tone varies round the neck. Per seam point the head
 *   over the body (two rings each side), smoothed along the seam over 4 cm (median; points over 2x off,
 *   such as a strap painted on the body, dropped), and faded into the body over 12 cm.
 *
 * - covered neck (a collar: most uniforms and suits): the body is then the components of the hands (by
 *   their joints), and the gain brings their skin as a whole to the middle of two tones of the head: all its
 *   skin below the eyes, and the front of the face (Stephane's neck is yellower than his cheeks: matched to
 *   the first alone, his hands looked yellow). No seam pass. Left alone when the hands aren't skin-coloured (gloves).
 *
 * The gain is applied, the neck measured again and the gain corrected (a texel at the edge of the skin
 * colour gets only part of it) until the neck is within 2.5 %, then the seam pass. The fixed texture
 * is marked (extras.bodySkinGain) and skipped by later runs: the local pass, measured on its own
 * result, would add to it. To redo a character, strip it again (prepare-maps.mjs strip) first.
 * --report only measures (every matched character with a Source GLB, unless --only).
 */
import fs from 'fs';
import path from 'path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import sharp from 'sharp';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => {

	const i = args.indexOf( name );
	if ( i < 0 ) return def;
	const v = args[ i + 1 ];
	args.splice( i, 2 );
	return v;

};

const BUILD = opt( '--build', 'Y:/MH_Build' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const MATCH = opt( '--match', 'Settings/characters.match.json' );
const REPORT = args.includes( '--report' );
const HAND = /^(hand|thumb|index|middle|ring|pinky)_/i;
const SEAM = 20; // shared vertices that make a component the body
const TOLERANCE = 0.05; // |log gain| under this: already matches
const GUTTER = 4; // texels of gutter at least (the island padding: 1/64 of the atlas width)
const SEAM_RADIUS = 4; // cm: the seam's tone is smoothed over this
const FADE = 12; // cm: the seam's local correction fades out over this into the body

const io = new NodeIO().registerExtensions( ALL_EXTENSIONS );
const toLinear = new Float32Array( 256 ).map( ( _, v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 ) );
const toSrgb = ( v ) => Math.round( 255 * ( v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow( v, 1 / 2.4 ) - 0.055 ) );
const luma = ( r, g, b ) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// skin average (geometric mean, linear) of the listed texels: near-black ones and those under 0.2 of the
// median luminance left out (as CharacterMaterials' skinTexels)
function skinMean( px, channels, texels, min = 100 ) {

	const t = [];
	for ( const i of texels ) {

		const o = i * channels;
		if ( px[ o ] + px[ o + 1 ] + px[ o + 2 ] >= 60 ) t.push( o );

	}

	if ( t.length < min ) return null;
	const l = ( o ) => luma( toLinear[ px[ o ] ], toLinear[ px[ o + 1 ] ], toLinear[ px[ o + 2 ] ] );
	const median = t.map( l ).sort( ( a, b ) => a - b )[ t.length >> 1 ];
	const skin = t.filter( ( o ) => l( o ) > 0.2 * median );
	const sum = [ 0, 0, 0 ];
	for ( const o of skin ) for ( let k = 0; k < 3; k ++ ) sum[ k ] += Math.log( Math.max( toLinear[ px[ o + k ] ], 1e-4 ) );
	return sum.map( ( v ) => Math.exp( v / skin.length ) );

}

// the texels of the dominant colour among `texels` (hue as log red/green and green/blue): the median,
// then the texels within 0.25 of it, three times. Fabric painted onto the body can pass the skin test
// (red > green > blue: a maroon or tan garment), and the whole body holds a lot of it.
function dominant( px, channels, texels ) {

	const hue = texels.map( ( i ) => {

		const o = i * channels, r = Math.max( toLinear[ px[ o ] ], 1e-4 ), g = Math.max( toLinear[ px[ o + 1 ] ], 1e-4 ), b = Math.max( toLinear[ px[ o + 2 ] ], 1e-4 );
		return [ Math.log( r / g ), Math.log( g / b ) ];

	} );

	const median = ( a ) => a.slice().sort( ( x, y ) => x - y )[ a.length >> 1 ];
	let keep = texels.map( ( _, j ) => j );
	for ( let pass = 0; pass < 3 && keep.length; pass ++ ) {

		const c = [ median( keep.map( ( j ) => hue[ j ][ 0 ] ) ), median( keep.map( ( j ) => hue[ j ][ 1 ] ) ) ];
		keep = texels.map( ( _, j ) => j ).filter( ( j ) => Math.hypot( hue[ j ][ 0 ] - c[ 0 ], hue[ j ][ 1 ] - c[ 1 ] ) < 0.25 );

	}

	return keep.map( ( j ) => texels[ j ] );

}

// texel indices under a triangle list (UV in 0..1, image w x h)
function rasterize( uv, tris, w, h, into ) {

	for ( const t of tris ) {

		const P = [ 0, 1, 2 ].map( ( k ) => [ uv[ t[ k ] * 2 ] * w, uv[ t[ k ] * 2 + 1 ] * h ] );
		const [ a, b, c ] = P;
		const d = ( b[ 0 ] - a[ 0 ] ) * ( c[ 1 ] - a[ 1 ] ) - ( c[ 0 ] - a[ 0 ] ) * ( b[ 1 ] - a[ 1 ] );
		if ( ! d ) continue;
		const x0 = Math.max( 0, Math.floor( Math.min( a[ 0 ], b[ 0 ], c[ 0 ] ) ) ), x1 = Math.min( w - 1, Math.ceil( Math.max( a[ 0 ], b[ 0 ], c[ 0 ] ) ) );
		const y0 = Math.max( 0, Math.floor( Math.min( a[ 1 ], b[ 1 ], c[ 1 ] ) ) ), y1 = Math.min( h - 1, Math.ceil( Math.max( a[ 1 ], b[ 1 ], c[ 1 ] ) ) );
		for ( let y = y0; y <= y1; y ++ ) for ( let x = x0; x <= x1; x ++ ) {

			const px = x + 0.5, py = y + 0.5;
			const u = ( ( b[ 0 ] - px ) * ( c[ 1 ] - py ) - ( c[ 0 ] - px ) * ( b[ 1 ] - py ) ) / d;
			const v = ( ( c[ 0 ] - px ) * ( a[ 1 ] - py ) - ( a[ 0 ] - px ) * ( c[ 1 ] - py ) ) / d;
			if ( u >= - 1e-6 && v >= - 1e-6 && u + v <= 1 + 1e-6 ) into[ y * w + x ] = 1;

		}

	}

	return into;

}

// texel indices under a few triangles, without a full-size buffer
function texelList( uv, tris, w, h ) {

	const out = new Set();
	for ( const t of tris ) eachTexel( uv, t, w, h, ( i ) => out.add( i ) );
	return [ ...out ];

}

// calls fn( texel, barycentric weights of the triangle's three vertices ) for each texel under it
function eachTexel( uv, t, w, h, fn ) {

	const P = [ 0, 1, 2 ].map( ( k ) => [ uv[ t[ k ] * 2 ] * w, uv[ t[ k ] * 2 + 1 ] * h ] );
	const [ a, b, c ] = P;
	const d = ( b[ 0 ] - a[ 0 ] ) * ( c[ 1 ] - a[ 1 ] ) - ( c[ 0 ] - a[ 0 ] ) * ( b[ 1 ] - a[ 1 ] );
	if ( ! d ) return;
	const x0 = Math.max( 0, Math.floor( Math.min( a[ 0 ], b[ 0 ], c[ 0 ] ) ) ), x1 = Math.min( w - 1, Math.ceil( Math.max( a[ 0 ], b[ 0 ], c[ 0 ] ) ) );
	const y0 = Math.max( 0, Math.floor( Math.min( a[ 1 ], b[ 1 ], c[ 1 ] ) ) ), y1 = Math.min( h - 1, Math.ceil( Math.max( a[ 1 ], b[ 1 ], c[ 1 ] ) ) );
	for ( let y = y0; y <= y1; y ++ ) for ( let x = x0; x <= x1; x ++ ) {

		const px = x + 0.5, py = y + 0.5;
		const u = ( ( b[ 0 ] - px ) * ( c[ 1 ] - py ) - ( c[ 0 ] - px ) * ( b[ 1 ] - py ) ) / d;
		const v = ( ( c[ 0 ] - px ) * ( a[ 1 ] - py ) - ( a[ 0 ] - px ) * ( c[ 1 ] - py ) ) / d;
		if ( u >= - 1e-6 && v >= - 1e-6 && u + v <= 1 + 1e-6 ) fn( y * w + x, u, v, 1 - u - v );

	}

}

// the triangles of `tris` within `rings` steps of a seam vertex
function ringTris( tris, onSeam, rings ) {

	let near = new Set( onSeam );
	let out = [];
	for ( let r = 0; r < rings; r ++ ) {

		out = tris.filter( ( t ) => near.has( t[ 0 ] ) || near.has( t[ 1 ] ) || near.has( t[ 2 ] ) );
		near = new Set( out.flat() );

	}

	return out;

}

const bodyTexelCount = ( mask ) => mask.reduce( ( a, v ) => a + v, 0 );

async function decode( tex ) {

	const { data, info } = await sharp( Buffer.from( tex.getImage() ) ).raw().toBuffer( { resolveWithObject: true } );
	return { px: data, w: info.width, h: info.height, channels: info.channels };

}

async function character( c, m ) {

	const file = path.join( BUILD, 'Source', `${c}_Groom.glb` );
	if ( ! fs.existsSync( file ) ) return { skipped: 'no Source GLB' };
	const doc = await io.read( file );
	const headName = m.primitives.find( ( p ) => p.role === 'head' )?.material;
	const outfit = new Set( m.primitives.filter( ( p ) => p.role === 'cloth' || p.role === 'body' ).map( ( p ) => p.material ) );
	const prims = doc.getRoot().listMeshes().flatMap( ( mesh ) => mesh.listPrimitives() );
	const head = prims.find( ( p ) => p.getMaterial()?.getName() === headName );
	if ( ! head?.getMaterial().getBaseColorTexture() ) return { skipped: 'no head texture' };

	// the head's vertex positions, at 0.2 mm (the library models are in centimetres or metres)
	const hp = head.getAttribute( 'POSITION' ).getArray();
	let extent = 0;
	for ( let k = 0; k < 3; k ++ ) {

		let lo = Infinity, hi = - Infinity;
		for ( let i = k; i < hp.length; i += 3 ) { lo = Math.min( lo, hp[ i ] ); hi = Math.max( hi, hp[ i ] ); }
		extent = Math.max( extent, hi - lo );

	}

	const q = extent > 5 ? 0.02 : 0.0002;
	const key = ( a, i ) => `${Math.round( a[ i * 3 ] / q )},${Math.round( a[ i * 3 + 1 ] / q )},${Math.round( a[ i * 3 + 2 ] / q )}`;
	const headKeys = new Set();
	for ( let i = 0; i < hp.length / 3; i ++ ) headKeys.add( key( hp, i ) );

	// the body: the welded component of an outfit primitive with the most vertices on the head's seam
	let body = null, hands = null;
	const jointNames = new Map();
	for ( const node of doc.getRoot().listNodes() ) if ( node.getMesh() && node.getSkin() ) for ( const p of node.getMesh().listPrimitives() ) jointNames.set( p, node.getSkin().listJoints().map( ( x ) => x.getName() ) );
	for ( const prim of prims ) {

		if ( ! outfit.has( prim.getMaterial()?.getName() ) || ! prim.getMaterial().getBaseColorTexture() ) continue;
		const pos = prim.getAttribute( 'POSITION' ).getArray(), idx = prim.getIndices()?.getArray();
		if ( ! idx ) continue;
		const n = pos.length / 3, parent = new Int32Array( n ).map( ( _, i ) => i );
		const find = ( x ) => { while ( parent[ x ] !== x ) x = parent[ x ] = parent[ parent[ x ] ]; return x; };
		const join = ( a, b ) => { parent[ find( a ) ] = find( b ); };
		for ( let t = 0; t < idx.length; t += 3 ) { join( idx[ t + 1 ], idx[ t ] ); join( idx[ t + 2 ], idx[ t ] ); }
		const seen = new Map();
		for ( let i = 0; i < n; i ++ ) {

			const k = key( pos, i );
			if ( seen.has( k ) ) join( i, seen.get( k ) ); else seen.set( k, i );

		}

		const seam = new Map();
		for ( let i = 0; i < n; i ++ ) if ( headKeys.has( key( pos, i ) ) ) seam.set( find( i ), ( seam.get( find( i ) ) ?? 0 ) + 1 );
		for ( const [ root, count ] of seam ) if ( count >= SEAM && count > ( body?.seam ?? 0 ) ) body = { prim, roots: new Set( [ root ] ), seam: count, find, idx };

		// the components mostly on hand joints' side: those with over 200 vertices carried by a hand or a finger
		const J = prim.getAttribute( 'JOINTS_0' ), W = prim.getAttribute( 'WEIGHTS_0' ), names = jointNames.get( prim );
		if ( ! J || ! W || ! names ) continue;
		const onHand = new Map(), je = [], we = [];
		for ( let i = 0; i < n; i ++ ) {

			J.getElement( i, je ); W.getElement( i, we );
			if ( HAND.test( names[ je[ we.indexOf( Math.max( ...we ) ) ] ] ?? '' ) ) onHand.set( find( i ), ( onHand.get( find( i ) ) ?? 0 ) + 1 );

		}

		const roots = [ ...onHand ].filter( ( [ , count ] ) => count > 200 ), count = roots.reduce( ( a, [ , v ] ) => a + v, 0 );
		if ( count > ( hands?.count ?? 0 ) ) hands = { prim, roots: new Set( roots.map( ( [ root ] ) => root ) ), seam: 0, count, find, idx };

	}

	const covered = ! body;
	body ??= hands;
	if ( ! body ) return { skipped: 'no body skin at the neck (the outfit covers it), no hands' };

	const mat = body.prim.getMaterial(), tex = mat.getBaseColorTexture();
	if ( tex.getExtras().bodySkinGain && ! REPORT ) return { skipped: `already fixed (${tex.getName()} extras.bodySkinGain): run prepare-maps.mjs strip for it first to redo` };
	const uv = body.prim.getAttribute( 'TEXCOORD_0' ).getArray();
	const tris = [], others = [];
	for ( let t = 0; t < body.idx.length; t += 3 ) ( body.roots.has( body.find( body.idx[ t ] ) ) ? tris : others ).push( [ body.idx[ t ], body.idx[ t + 1 ], body.idx[ t + 2 ] ] );

	// the neck seam on both sides, and two rings of triangles beside it
	const bpos = body.prim.getAttribute( 'POSITION' ).getArray(), seamKeys = new Set(), bodySeam = [];
	for ( const t of tris ) for ( const i of t ) if ( headKeys.has( key( bpos, i ) ) ) { bodySeam.push( i ); seamKeys.add( key( bpos, i ) ); }
	const hidx = head.getIndices().getArray(), headTris = [], headSeam = [];
	for ( let t = 0; t < hidx.length; t += 3 ) headTris.push( [ hidx[ t ], hidx[ t + 1 ], hidx[ t + 2 ] ] );
	for ( let i = 0; i < hp.length / 3; i ++ ) if ( seamKeys.has( key( hp, i ) ) ) headSeam.push( i );

	const img = await decode( tex ), headImg = await decode( head.getMaterial().getBaseColorTexture() );
	const texelsOf = ( list, uvs, im ) => {

		const m = rasterize( uvs, list, im.w, im.h, new Uint8Array( im.w * im.h ) ), out = [];
		for ( let i = 0; i < m.length; i ++ ) if ( m[ i ] ) out.push( i );
		return out;

	};

	// covered neck: the hands against the head's skin below the eyes (over 11 cm under the crown)
	const unit = extent > 5 ? 1 : 0.01; // centimetres
	let crown = - Infinity;
	for ( let i = 1; i < hp.length; i += 3 ) crown = Math.max( crown, hp[ i ] );
	const bodyRing = texelsOf( covered ? tris : ringTris( tris, bodySeam, 2 ), uv, img );
	const headRing = texelsOf( covered ? headTris.filter( ( t ) => hp[ t[ 0 ] * 3 + 1 ] < crown - 11 * unit ) : ringTris( headTris, headSeam, 2 ), head.getAttribute( 'TEXCOORD_0' ).getArray(), headImg );
	// skin-coloured texels only (red > green > blue, any brightness): where an outfit is painted onto
	// the body over the neck (Indian_F_1), its ring is fabric, and there's no seam to fix
	const skinLike = ( im ) => ( i ) => {

		const o = i * im.channels, r = toLinear[ im.px[ o ] ], g = toLinear[ im.px[ o + 1 ] ], b = toLinear[ im.px[ o + 2 ] ];
		return r > g * 1.1 && g > b * 0.9 && r > 0.002;

	};

	const bodySkin = dominant( img.px, img.channels, bodyRing.filter( skinLike( img ) ) ), headSkin = dominant( headImg.px, headImg.channels, headRing.filter( skinLike( headImg ) ) );
	if ( bodySkin.length < Math.max( 500, bodyRing.length / 4 ) ) return { skipped: `no skin ${covered ? 'on the hands' : 'at the neck'} (${bodyRing.length ? ( 100 * bodySkin.length / bodyRing.length ).toFixed( 0 ) : 0} % of the ring: the outfit covers it)` };
	// the colour balance from the body's skin as a whole (the neck can differ: Indian_F_2's is redder
	// than her arms, and a balance taken there turned them yellow); the brightness from the neck, where
	// the eye compares them (Viking's torso is painted darker than his neck: sized on the whole body it
	// came out paler than his face). The seam pass below fits the neck's colour.
	const mask = rasterize( uv, tris, img.w, img.h, new Uint8Array( img.w * img.h ) );
	const bodyAll = [];
	for ( let i = 0; i < mask.length; i ++ ) if ( mask[ i ] ) bodyAll.push( i );
	const bodyWhole = dominant( img.px, img.channels, bodyAll.filter( skinLike( img ) ) );
	const bodyMean = skinMean( img.px, img.channels, bodyWhole );
	let headSkinMean = skinMean( headImg.px, headImg.channels, headSkin );
	const neckMean = skinMean( img.px, img.channels, bodySkin );
	if ( ! bodyMean || ! headSkinMean || ! neckMean ) return { skipped: 'too little skin at the neck to measure' };
	if ( covered ) {

		let nose = - Infinity;
		for ( let i = 2; i < hp.length; i += 3 ) nose = Math.max( nose, hp[ i ] );
		const front = headTris.filter( ( t ) => hp[ t[ 0 ] * 3 + 1 ] < crown - 11 * unit && hp[ t[ 0 ] * 3 + 1 ] > crown - 19 * unit && hp[ t[ 0 ] * 3 + 2 ] > nose - 8 * unit );
		const face = skinMean( headImg.px, headImg.channels, dominant( headImg.px, headImg.channels, texelsOf( front, head.getAttribute( 'TEXCOORD_0' ).getArray(), headImg ).filter( skinLike( headImg ) ) ) );
		if ( face ) headSkinMean = headSkinMean.map( ( v, k ) => Math.sqrt( v * face[ k ] ) );

	}

	const level = covered ? 1 : luma( ...headSkinMean ) / luma( ...neckMean.map( ( v, k ) => v * headSkinMean[ k ] / bodyMean[ k ] ) );
	const headMean = headSkinMean.map( ( v ) => v * level ); // what the body's skin as a whole should become
	const gain = headMean.map( ( v, k ) => v / bodyMean[ k ] );
	const r = { material: mat.getName(), image: tex.getName(), seam: body.seam, bodyTris: tris.length, head: headMean.map( ( v ) => + v.toFixed( 4 ) ), body: bodyMean.map( ( v ) => + v.toFixed( 4 ) ), gain: gain.map( ( v ) => + v.toFixed( 3 ) ) };
	if ( REPORT ) return r;
	const globalDone = Math.max( ...gain.map( ( v ) => Math.abs( Math.log( v ) ) ) ) < TOLERANCE;

	// gutter: texels next to the body that no triangle of this material uses (other primitives sharing
	// the image included)
	const used = new Uint8Array( img.w * img.h );
	for ( const prim of prims ) {

		if ( prim.getMaterial()?.getBaseColorTexture() !== tex || ! prim.getIndices() ) continue;
		const pi = prim.getIndices().getArray(), puv = prim.getAttribute( 'TEXCOORD_0' ).getArray(), list = [];
		for ( let t = 0; t < pi.length; t += 3 ) if ( prim !== body.prim || ! body.roots.has( body.find( pi[ t ] ) ) ) list.push( [ pi[ t ], pi[ t + 1 ], pi[ t + 2 ] ] );
		rasterize( puv, list, img.w, img.h, used );

	}

	// the library pads each UV island with 20-30 texels of its edge colour (at 2048²); left as it was,
	// filtering and the mip chain pull that old colour in as a line along every UV seam
	const reach = Math.max( GUTTER, Math.round( img.w / 64 ) );
	const edge = mask.slice(), from = new Int32Array( img.w * img.h ).fill( - 1 );
	let queue = [];
	for ( let i = 0; i < mask.length; i ++ ) if ( mask[ i ] ) { queue.push( i ); from[ i ] = i; }
	for ( let step = 1; step <= reach && queue.length; step ++ ) {

		const next = [];
		for ( const i of queue ) {

			const x = i % img.w;
			for ( const j of [ x > 0 ? i - 1 : - 1, x < img.w - 1 ? i + 1 : - 1, i - img.w, i + img.w ] ) {

				if ( j < 0 || j >= edge.length || edge[ j ] || used[ j ] ) continue;
				edge[ j ] = 1;
				from[ j ] = from[ i ];
				next.push( j );

			}

		}

		queue = next;

	}

	// how much of the gain a texel gets: 1 for any skin colour (linear red / green between 1.15 and 7,
	// green / blue between 0.8 and 5, as from pale to dark skin), fading to 0 just outside, and for a
	// texel more than 6x darker or brighter than the neck skin. Measured against the neck's own hue
	// instead, ordinary variation (a redder chest, painted shading) got part of the gain, and the UV
	// islands showed as steps (Viking's shoulder).
	const smooth = ( a, b, x ) => { const t = Math.min( 1, Math.max( 0, ( x - a ) / ( b - a ) ) ); return t * t * ( 3 - 2 * t ); };
	const band = ( x, lo, hi, fade ) => smooth( lo - fade, lo, x ) * ( 1 - smooth( hi, hi + fade, x ) );
	const neckLevel = Math.log( luma( ...bodyMean ) );
	const skinWeight = ( r, g, b ) => {

		const rg = Math.log( Math.max( r, 1e-4 ) / Math.max( g, 1e-4 ) ), gb = Math.log( Math.max( g, 1e-4 ) / Math.max( b, 1e-4 ) );
		const level = Math.abs( Math.log( Math.max( luma( r, g, b ), 1e-5 ) ) - neckLevel );
		return band( rg, Math.log( 1.15 ), Math.log( 7 ), 0.1 ) * band( gb, Math.log( 0.8 ), Math.log( 5 ), 0.15 ) * ( 1 - smooth( Math.log( 6 ), Math.log( 12 ), level ) );

	};

	// each body texel's original colour and weight; the gain is applied, the neck measured again and
	// the gain corrected (a texel at the edge of the skin colour gets only part of it), until it matches
	const px = img.px, texels = [], weights = [], originals = [];
	for ( let i = 0; i < edge.length; i ++ ) {

		if ( ! edge[ i ] ) continue;
		const o = i * img.channels;
		const lin = [ toLinear[ px[ o ] ], toLinear[ px[ o + 1 ] ], toLinear[ px[ o + 2 ] ] ];
		const w = skinWeight( ...lin );
		if ( w <= 0 ) continue;
		texels.push( o ); weights.push( w ); originals.push( lin );

	}

	const logGain = globalDone ? [ 0, 0, 0 ] : gain.map( Math.log );
	let passes = 0, residual = [ 0, 0, 0 ];
	for ( ; ! globalDone && passes < 6; passes ++ ) {

		for ( let j = 0; j < texels.length; j ++ ) for ( let k = 0; k < 3; k ++ ) px[ texels[ j ] + k ] = toSrgb( Math.min( 1, originals[ j ][ k ] * Math.exp( logGain[ k ] * weights[ j ] ) ) );
		const now = skinMean( px, img.channels, bodyWhole );
		residual = headMean.map( ( v, k ) => Math.log( v / now[ k ] ) );
		if ( Math.max( ...residual.map( Math.abs ) ) < TOLERANCE / 2 ) break;
		for ( let k = 0; k < 3; k ++ ) logGain[ k ] += residual[ k ];

	}

	const changed = texels.length, full = weights.filter( ( w ) => w > 0.99 ).length;
	r.applied = logGain.map( ( v ) => + Math.exp( v ).toFixed( 3 ) );
	r.passes = globalDone ? 0 : passes + 1;
	r.residual = residual.map( ( v ) => + ( Math.exp( v ) - 1 ).toFixed( 3 ) );

	// ---- along the seam: the average matches, but the tone varies round the neck (Viking's shoulders: the
	// head paler and pinker than the body). Per seam point, head over body on two rings of each side,
	// smoothed along the seam (median within SEAM_RADIUS, outliers dropped: a strap painted over the
	// body), faded into the body over FADE from the seam.
	const huv = head.getAttribute( 'TEXCOORD_0' ).getArray();
	const bodyAt = new Map();
	for ( const i of bodySeam ) { const k = key( bpos, i ); if ( ! bodyAt.has( k ) ) bodyAt.set( k, [] ); bodyAt.get( k ).push( i ); }
	const points = [], done = new Set();
	for ( const hi of headSeam ) {

		const k = key( hp, hi );
		if ( done.has( k ) || ! bodyAt.has( k ) ) continue;
		done.add( k );
		const hs = dominant( headImg.px, headImg.channels, texelList( huv, ringTris( headTris, [ hi ], 2 ), headImg.w, headImg.h ).filter( skinLike( headImg ) ) );
		const bs = dominant( px, img.channels, texelList( uv, ringTris( tris, bodyAt.get( k ), 2 ), img.w, img.h ).filter( skinLike( img ) ) );
		const hm = skinMean( headImg.px, headImg.channels, hs, 30 ), bm = skinMean( px, img.channels, bs, 30 );
		const ratio = hm && bm ? hm.map( ( v, ch ) => Math.log( v / bm[ ch ] ) ) : null;
		points.push( { p: [ hp[ hi * 3 ], hp[ hi * 3 + 1 ], hp[ hi * 3 + 2 ] ], ratio: ratio && ratio.every( ( v ) => Math.abs( v ) < Math.log( 2 ) ) ? ratio : null } );

	}

	const d3 = ( a, b ) => Math.hypot( a[ 0 ] - b[ 0 ], a[ 1 ] - b[ 1 ], a[ 2 ] - b[ 2 ] );
	const median = ( a ) => a.sort( ( x, y ) => x - y )[ a.length >> 1 ];
	const seam = [];
	for ( const pt of points ) {

		const near = points.filter( ( q ) => q.ratio && d3( q.p, pt.p ) < SEAM_RADIUS * unit );
		if ( near.length >= 3 ) seam.push( { p: pt.p, c: [ 0, 1, 2 ].map( ( ch ) => median( near.map( ( q ) => q.ratio[ ch ] ) ) ) } );

	}

	const localMax = seam.length ? Math.max( ...seam.flatMap( ( q ) => q.c.map( Math.abs ) ) ) : 0;
	r.seamPoints = `${seam.length} of ${points.length}`; // points with a usable ratio near them
	r.localMax = + ( Math.exp( localMax ) - 1 ).toFixed( 3 );
	const localDone = localMax < TOLERANCE;
	if ( globalDone && localDone ) return { ...r, done: 'already matches' };

	if ( ! localDone ) {

		// per body vertex: the seam's correction nearby (gaussian over the seam points), faded out by distance
		const corr = new Float32Array( bpos.length ), touched = new Uint8Array( bpos.length / 3 );
		const verts = new Set( tris.flat() );
		for ( const v of verts ) {

			const p = [ bpos[ v * 3 ], bpos[ v * 3 + 1 ], bpos[ v * 3 + 2 ] ];
			let dmin = Infinity, ws = 0;
			const c = [ 0, 0, 0 ];
			for ( const q of seam ) {

				const d = d3( p, q.p );
				dmin = Math.min( dmin, d );
				const g = Math.exp( - ( ( d / ( SEAM_RADIUS * unit ) ) ** 2 ) );
				ws += g;
				for ( let ch = 0; ch < 3; ch ++ ) c[ ch ] += g * q.c[ ch ];

			}

			if ( dmin >= FADE * unit || ws < 1e-6 ) continue;
			const fade = 1 - smooth( 0, FADE * unit, dmin );
			for ( let ch = 0; ch < 3; ch ++ ) corr[ v * 3 + ch ] = fade * c[ ch ] / ws;
			touched[ v ] = 1;

		}

		const field = new Float32Array( img.w * img.h * 3 ), hasField = new Uint8Array( img.w * img.h );
		for ( const t of tris ) {

			if ( ! touched[ t[ 0 ] ] && ! touched[ t[ 1 ] ] && ! touched[ t[ 2 ] ] ) continue;
			eachTexel( uv, t, img.w, img.h, ( i, a, b, c ) => {

				for ( let ch = 0; ch < 3; ch ++ ) field[ i * 3 + ch ] = a * corr[ t[ 0 ] * 3 + ch ] + b * corr[ t[ 1 ] * 3 + ch ] + c * corr[ t[ 2 ] * 3 + ch ];
				hasField[ i ] = 1;

			} );

		}

		let local = 0;
		for ( let j = 0; j < texels.length; j ++ ) {

			const o = texels[ j ], src = from[ o / img.channels ];
			if ( src < 0 || ! hasField[ src ] ) continue;
			for ( let ch = 0; ch < 3; ch ++ ) px[ o + ch ] = toSrgb( Math.min( 1, toLinear[ px[ o + ch ] ] * Math.exp( field[ src * 3 + ch ] * weights[ j ] ) ) );
			local ++;

		}

		r.localTexels = local;

	}

	const out = sharp( px, { raw: { width: img.w, height: img.h, channels: img.channels } } );
	// in the image's own format (the library's atlases are WebP, some with alpha): the MIME type stays right
	const mime = tex.getMimeType();
	const encoded = mime === 'image/png' ? out.png() : mime === 'image/webp' ? out.webp( { lossless: true } ) : out.jpeg( { quality: 95, chromaSubsampling: '4:4:4' } );
	tex.setImage( new Uint8Array( await encoded.toBuffer() ) );
	tex.setExtras( { ...tex.getExtras(), bodySkinGain: r.applied } );
	await io.write( file, doc );
	return { ...r, texels: changed, fullTexels: full, bodyTexels: bodyTexelCount( mask ) };

}

const match = JSON.parse( fs.readFileSync( MATCH, 'utf8' ) );
const results = {};
for ( const [ c, m ] of Object.entries( match ) ) {

	if ( m.status !== 'ok' || ( ONLY.length && ! ONLY.includes( c ) ) ) continue;
	const t0 = Date.now();
	try {

		results[ c ] = await character( c, m );

	} catch ( e ) {

		results[ c ] = { error: e.message };

	}

	const r = results[ c ];
	const pct = r.gain ? r.gain.map( ( v ) => `${v >= 1 ? '+' : ''}${( ( v - 1 ) * 100 ).toFixed( 0 )}%` ).join( ' ' ) : '';
	console.log( `   ${c.padEnd( 18 )} ${( ( Date.now() - t0 ) / 1000 ).toFixed( 1 ).padStart( 5 )} s  ${r.error ?? r.skipped ?? `${r.material}: body x ${pct}${r.done ? ` (${r.done})` : r.texels ? `, ${r.texels} texels (${r.fullTexels} in full) of ${r.bodyTexels}; ${r.passes} passes, left ${r.residual.map( ( v ) => `${( v * 100 ).toFixed( 1 )}%` ).join( ' ' )}; seam ${r.seamPoints} points, local up to ${( r.localMax * 100 ).toFixed( 0 )}%${r.localTexels ? ` on ${r.localTexels} texels` : ''}` : ''}`}` );

}

const report = path.join( BUILD, 'body-skin.report.json' );
const all = fs.existsSync( report ) ? JSON.parse( fs.readFileSync( report, 'utf8' ) ) : {};
fs.writeFileSync( report, JSON.stringify( { ...all, ...results }, null, 1 ) + '\n' );
