#!/usr/bin/env node
/**
 * Bare body skin to the skin shader (claude/PLAN_ALL_CHARACTERS.md, "Neck seam: shading"). The library's
 * outfit atlases (`Cloth1`, …) hold the body too, so the viewer drew shoulders and arms as cloth, next to a
 * head drawn as skin: with equal textures the neck still showed a line (highlights, reflections and
 * scattering differ, most visible on dark skin).
 *
 *   node scripts/split-body-skin.mjs --only A,B [--build Y:/MH_Build] [--match Settings/characters.match.json]
 *
 * On <build>/Source/<C>_Groom.glb (in place), after match-body-skin.mjs and before prepare-pack.mjs ktx2:
 *
 * - the body (the outfit component that shares the head's neck seam) gets its skin-coloured triangles
 *   moved to a new primitive with the material `BodySkin`, which the viewer's name rules make skin. Same
 *   vertices and textures; triangles painted with fabric stay with the outfit.
 * - the colour: tint and brightness come from the body's own, averaged over SMOOTH cm of surface (the
 *   library's lossy atlases hold flat patches with hard edges, and the gain of match-body-skin.mjs amplifies
 *   them), plus the texel's brightness detail beyond CORE (creases, nails). Both meet the head's at the seam,
 *   fading over FADE cm. Dithered: a dark skin's blue is 10-20 of 255, where rounding alone shows as bands.
 * - roughness and specular (R of the map, as in the head's SRM map) in the head's scale, meeting the head's at
 *   the seam the same way; the vertex normals along the seam: one for both sides.
 * - extras: `skinMeans` of the roughness map, the head's (the skin shader divides by them); `fine` on the colour map: ktx2-textures.mjs encodes it as
 *   UASTC, because ETC1S's 5-bit colours turn dark skin into red and brown blocks.
 *
 * A character done before is skipped (it has a BodySkin material).
 */
import fs from 'fs';
import path from 'path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import sharp from 'sharp';

const args = process.argv.slice( 2 );
const opt = ( name, def ) => args.includes( name ) ? args[ args.indexOf( name ) + 1 ] : def;
const BUILD = opt( '--build', 'Y:/MH_Build' );
const ONLY = opt( '--only', '' ).split( ',' ).filter( Boolean );
const match = JSON.parse( fs.readFileSync( opt( '--match', 'Settings/characters.match.json' ), 'utf8' ) );
const SEAM = 20; // shared vertices that make a component the body
const SMOOTH = 6, SMOOTH_HAND = 1, SMOOTH_SEAM = 2; // cm
const CORE = 0.1; // brightness steps under 10 % are the atlas's compression, not detail
const FADE = 14; // cm
const HAND = /^(hand|thumb|index|middle|ring|pinky)_/i;

if ( ! ONLY.length ) {

	console.error( 'usage: node scripts/split-body-skin.mjs --only A,B [--build Y:/MH_Build]' );
	process.exit( 1 );

}

const io = new NodeIO().registerExtensions( ALL_EXTENSIONS );
const toLinear = new Float32Array( 256 ).map( ( _, v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 ) );
const toSrgb = ( v ) => Math.max( 0, Math.min( 255, 255 * ( v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow( v, 1 / 2.4 ) - 0.055 ) ) );
const luma = ( c ) => 0.2126 * c[ 0 ] + 0.7152 * c[ 1 ] + 0.0722 * c[ 2 ];
const smooth = ( a, b, x ) => { const t = Math.min( 1, Math.max( 0, ( x - a ) / ( b - a ) ) ); return t * t * ( 3 - 2 * t ); };
const median = ( a ) => a.slice().sort( ( x, y ) => x - y )[ a.length >> 1 ];

async function decode( tex ) {

	const { data, info } = await sharp( Buffer.from( tex.getImage() ) ).raw().toBuffer( { resolveWithObject: true } );
	return { px: data, w: info.width, h: info.height, n: info.channels };

}

// a texel as [ log red/green, log green/blue, log luminance ]
const tone = ( im, i ) => {

	const c = [ 0, 1, 2 ].map( ( k ) => Math.max( toLinear[ im.px[ i * im.n + k ] ], 3e-4 ) );
	return [ Math.log( c[ 0 ] / c[ 1 ] ), Math.log( c[ 1 ] / c[ 2 ] ), Math.log( luma( c ) ) ];

};

function eachTexel( uv, t, w, h, fn ) {

	const [ a, b, c ] = [ 0, 1, 2 ].map( ( k ) => [ uv[ t[ k ] * 2 ] * w, uv[ t[ k ] * 2 + 1 ] * h ] );
	const d = ( b[ 0 ] - a[ 0 ] ) * ( c[ 1 ] - a[ 1 ] ) - ( c[ 0 ] - a[ 0 ] ) * ( b[ 1 ] - a[ 1 ] );
	if ( ! d ) return;
	const range = ( k, size ) => [ Math.max( 0, Math.floor( Math.min( a[ k ], b[ k ], c[ k ] ) ) ), Math.min( size - 1, Math.ceil( Math.max( a[ k ], b[ k ], c[ k ] ) ) ) ];
	const [ x0, x1 ] = range( 0, w ), [ y0, y1 ] = range( 1, h );
	for ( let y = y0; y <= y1; y ++ ) for ( let x = x0; x <= x1; x ++ ) {

		const px = x + 0.5, py = y + 0.5;
		const u = ( ( b[ 0 ] - px ) * ( c[ 1 ] - py ) - ( c[ 0 ] - px ) * ( b[ 1 ] - py ) ) / d;
		const v = ( ( c[ 0 ] - px ) * ( a[ 1 ] - py ) - ( a[ 0 ] - px ) * ( c[ 1 ] - py ) ) / d;
		if ( u >= - 1e-6 && v >= - 1e-6 && u + v <= 1 + 1e-6 ) fn( y * w + x, u, v, 1 - u - v );

	}

}

const triangles = ( idx ) => Array.from( { length: idx.length / 3 }, ( _, t ) => [ idx[ t * 3 ], idx[ t * 3 + 1 ], idx[ t * 3 + 2 ] ] );

// gaussian average of `value` ( n x k, weights w ) over the points within 2.5 radii, on a grid
function smoothField( points, value, weight, k, radius ) {

	const cell = Math.max( ...radius ) * 2.5, grid = new Map(), id = ( p ) => p.map( ( v ) => Math.floor( v / cell ) );
	points.forEach( ( p, i ) => { if ( weight[ i ] ) { const q = id( p ).join(); if ( ! grid.has( q ) ) grid.set( q, [] ); grid.get( q ).push( i ); } } );
	return points.map( ( p, i ) => {

		const [ x, y, z ] = id( p ), sum = new Array( k ).fill( 0 );
		let ws = 0;
		for ( let a = - 1; a <= 1; a ++ ) for ( let b = - 1; b <= 1; b ++ ) for ( let c = - 1; c <= 1; c ++ ) for ( const j of grid.get( `${x + a},${y + b},${z + c}` ) ?? [] ) {

			const q = points[ j ], d2 = ( ( p[ 0 ] - q[ 0 ] ) ** 2 + ( p[ 1 ] - q[ 1 ] ) ** 2 + ( p[ 2 ] - q[ 2 ] ) ** 2 ) / radius[ i ] ** 2;
			if ( d2 > 6.25 ) continue;
			const g = Math.exp( - d2 ) * weight[ j ];
			ws += g;
			for ( let m = 0; m < k; m ++ ) sum[ m ] += g * value[ j ][ m ];

		}

		return ws > 0 ? sum.map( ( v ) => v / ws ) : null;

	} );

}

async function character( c ) {

	const m = match[ c ], file = path.join( BUILD, 'Source', `${c}_Groom.glb` );
	const doc = await io.read( file );
	if ( doc.getRoot().listMaterials().some( ( x ) => x.getName() === 'BodySkin' ) ) return 'already split';
	const headName = m.primitives.find( ( p ) => p.role === 'head' ).material;
	const outfit = new Set( m.primitives.filter( ( p ) => p.role === 'cloth' || p.role === 'body' ).map( ( p ) => p.material ) );
	const meshes = doc.getRoot().listMeshes(), prims = meshes.flatMap( ( x ) => x.listPrimitives() );
	const head = prims.find( ( p ) => p.getMaterial()?.getName() === headName );
	const hp = head.getAttribute( 'POSITION' ).getArray();
	let lo = Infinity, hi = - Infinity;
	for ( let i = 1; i < hp.length; i += 3 ) { lo = Math.min( lo, hp[ i ] ); hi = Math.max( hi, hp[ i ] ); }
	const unit = hi - lo > 5 ? 1 : 0.01; // a centimetre
	const key = ( a, i ) => `${Math.round( a[ i * 3 ] / unit / 0.02 )},${Math.round( a[ i * 3 + 1 ] / unit / 0.02 )},${Math.round( a[ i * 3 + 2 ] / unit / 0.02 )}`;
	const headAt = new Map();
	for ( let i = 0; i < hp.length / 3; i ++ ) { const k = key( hp, i ); if ( ! headAt.has( k ) ) headAt.set( k, [] ); headAt.get( k ).push( i ); }

	// ---- the body: the welded outfit component with the most vertices on the head's seam

	let body = null;
	for ( const prim of prims ) {

		if ( ! outfit.has( prim.getMaterial()?.getName() ) || ! prim.getMaterial().getBaseColorTexture() || ! prim.getIndices() ) continue;
		const pos = prim.getAttribute( 'POSITION' ).getArray(), idx = prim.getIndices().getArray(), n = pos.length / 3;
		const ids = new Map(), weld = new Int32Array( n );
		for ( let i = 0; i < n; i ++ ) { const k = key( pos, i ); if ( ! ids.has( k ) ) ids.set( k, i ); weld[ i ] = ids.get( k ); }
		const parent = Int32Array.from( weld ), find = ( x ) => { while ( parent[ x ] !== x ) x = parent[ x ] = parent[ parent[ x ] ]; return x; };
		for ( let t = 0; t < idx.length; t += 3 ) for ( const o of [ 1, 2 ] ) parent[ find( idx[ t + o ] ) ] = find( idx[ t ] );
		const count = new Map();
		for ( const [ k, i ] of ids ) if ( headAt.has( k ) ) count.set( find( i ), ( count.get( find( i ) ) ?? 0 ) + 1 );
		for ( const [ root, seam ] of count ) if ( seam >= SEAM && seam > ( body?.seam ?? 0 ) ) body = { prim, seam, root, find, weld, pos, idx };

	}

	if ( ! body ) return 'no bare skin at the neck: nothing to split';

	const { prim, weld, pos } = body, mat = prim.getMaterial(), tex = mat.getBaseColorTexture();
	const uv = prim.getAttribute( 'TEXCOORD_0' ).getArray(), all = triangles( body.idx );
	const isBody = all.map( ( t ) => body.find( t[ 0 ] ) === body.root ), tris = all.filter( ( _, i ) => isBody[ i ] );
	const im = await decode( tex ), him = await decode( head.getMaterial().getBaseColorTexture() );

	// ---- the head's tone at each seam vertex: the texels of the triangles round it, two rings deep

	const htris = triangles( head.getIndices().getArray() ), huv = head.getAttribute( 'TEXCOORD_0' ).getArray();
	const at = ( i ) => [ 0, 1, 2 ].map( ( k ) => pos[ i * 3 + k ] / unit );
	const seam = [ ...new Set( tris.flat().map( ( i ) => weld[ i ] ) ) ].filter( ( i ) => headAt.has( key( pos, i ) ) ).map( ( i ) => ( { i, p: at( i ) } ) );
	const hpAt = ( i ) => [ 0, 1, 2 ].map( ( k ) => hp[ i * 3 + k ] / unit );
	const dist = ( a, b ) => Math.hypot( a[ 0 ] - b[ 0 ], a[ 1 ] - b[ 1 ], a[ 2 ] - b[ 2 ] );
	const nearHead = htris.filter( ( t ) => { const p = hpAt( t[ 0 ] ); return seam.some( ( s ) => dist( s.p, p ) < 1.5 ); } );
	const headTone = nearHead.map( ( t ) => {

		const s = [];
		eachTexel( huv, t, him.w, him.h, ( i ) => s.push( tone( him, i ) ) );
		return { p: hpAt( t[ 0 ] ), s, v: s.length ? [ 0, 1, 2 ].map( ( k ) => median( s.map( ( x ) => x[ k ] ) ) ) : null };

	} ).filter( ( x ) => x.v );
	const headSmooth = smoothField( [ ...seam.map( ( s ) => s.p ), ...headTone.map( ( x ) => x.p ) ], [ ...seam.map( () => null ), ...headTone.map( ( x ) => x.v ) ], [ ...seam.map( () => 0 ), ...headTone.map( ( x ) => x.s.length ) ], 3, new Array( seam.length + headTone.length ).fill( SMOOTH_SEAM ) );
	seam.forEach( ( s, i ) => { s.head = headSmooth[ i ]; } );
	const pivot = [ 0, 1, 2 ].map( ( k ) => median( seam.map( ( s ) => s.head[ k ] ) ) );

	// ---- skin triangles: most texels near the neck's tone; then a vote among neighbours, so that the border
	// between skin and painted fabric isn't ragged

	const skinTone = ( v ) => 1 - smooth( 0.45, 0.7, Math.hypot( v[ 0 ] - pivot[ 0 ], v[ 1 ] - pivot[ 1 ] ) ) * 1;
	const skinLevel = ( v ) => 1 - smooth( Math.log( 4 ), Math.log( 8 ), Math.abs( v[ 2 ] - pivot[ 2 ] ) );
	const info = tris.map( ( t ) => {

		let n = 0, skin = 0;
		const sum = [ 0, 0, 0 ];
		eachTexel( uv, t, im.w, im.h, ( i ) => {

			const v = tone( im, i ), w = skinTone( v ) * skinLevel( v );
			n ++; skin += w;
			for ( let k = 0; k < 3; k ++ ) sum[ k ] += w * v[ k ];

		} );
		return { n, skin, sum };

	} );
	const around = new Map(); // welded vertex -> triangles
	tris.forEach( ( t, i ) => t.forEach( ( v ) => { const q = weld[ v ]; if ( ! around.has( q ) ) around.set( q, [] ); around.get( q ).push( i ); } ) );
	let isSkin = info.map( ( x ) => x.n ? x.skin / x.n : NaN );
	for ( let pass = 0; pass < 4; pass ++ ) isSkin = isSkin.map( ( v, i ) => {

		const near = tris[ i ].flatMap( ( q ) => around.get( weld[ q ] ) ).map( ( j ) => isSkin[ j ] ).filter( ( x ) => ! isNaN( x ) );
		return near.length ? near.reduce( ( a, b ) => a + b, 0 ) / near.length : v;

	} );
	isSkin = isSkin.map( ( v ) => v > 0.5 );

	// ---- the body's own tone per welded vertex, smoothed over the surface, meeting the head's at the seam

	const joints = prim.getAttribute( 'JOINTS_0' ), weights = prim.getAttribute( 'WEIGHTS_0' );
	const node = doc.getRoot().listNodes().find( ( x ) => x.getMesh()?.listPrimitives().includes( prim ) ), names = node.getSkin()?.listJoints().map( ( j ) => j.getName() ) ?? [];
	const verts = [ ...around.keys() ], slot = new Map( verts.map( ( v, i ) => [ v, i ] ) ), je = [], we = [];
	const value = verts.map( () => [ 0, 0, 0 ] ), weight = verts.map( () => 0 );
	tris.forEach( ( t, i ) => { if ( isSkin[ i ] && info[ i ].skin > 0 ) for ( const v of t ) { const s = slot.get( weld[ v ] ); weight[ s ] += info[ i ].skin; for ( let k = 0; k < 3; k ++ ) value[ s ][ k ] += info[ i ].sum[ k ]; } } );
	value.forEach( ( v, i ) => { if ( weight[ i ] ) for ( let k = 0; k < 3; k ++ ) v[ k ] /= weight[ i ]; } );
	const radius = verts.map( ( v ) => { joints.getElement( v, je ); weights.getElement( v, we ); return HAND.test( names[ je[ we.indexOf( Math.max( ...we ) ) ] ] ?? '' ) ? SMOOTH_HAND : SMOOTH; } );
	const points = verts.map( at ), field = smoothField( points, value, weight, 3, radius );
	// what counts as detail at the seam: against a tighter average. The wide one holds the dark skin under the
	// garment's edge, and a strip of skin between the seam and a neckline (African_F02) stayed 20 % too bright
	const local = smoothField( points, value, weight, 3, radius.map( ( v ) => Math.min( v, SMOOTH_SEAM ) ) );

	for ( const s of seam ) { const f = field[ slot.get( s.i ) ]; s.d = f ? s.head.map( ( v, k ) => v - f[ k ] ) : [ 0, 0, 0 ]; }
	const before = [ 0, 1, 2 ].map( ( k ) => Math.max( ...seam.map( ( s ) => Math.abs( s.d[ k ] ) ) ) );
	const target = field.map( ( f, i ) => {

		if ( ! f ) return null;
		let near = Infinity, ws = 0;
		const d = [ 0, 0, 0 ];
		for ( const s of seam ) near = Math.min( near, dist( s.p, points[ i ] ) );
		if ( near >= FADE ) return [ ...f, f[ 2 ] ];
		for ( const s of seam ) { const w = Math.exp( - ( ( dist( s.p, points[ i ] ) ** 2 - near ** 2 ) / ( 1 + near ) ** 2 ) ); ws += w; for ( let k = 0; k < 3; k ++ ) d[ k ] += w * s.d[ k ]; }
		const fade = 1 - smooth( 0, FADE, near );
		return [ f[ 0 ] + fade * d[ 0 ] / ws, f[ 1 ] + fade * d[ 1 ] / ws, f[ 2 ] + fade * d[ 2 ] / ws, f[ 2 ] + fade * ( ( local[ i ] ?? f )[ 2 ] - f[ 2 ] ) ];

	} );

	const noise = ( i ) => { const v = Math.sin( i * 12.9898 ) * 43758.5453; return v - Math.floor( v ); };

	// ---- the texels: the skin triangles', and the padding round their islands (texels no triangle uses)

	const T = new Float32Array( im.w * im.h * 4 ), state = new Uint8Array( im.w * im.h ); // 1 = used, 2 = skin
	const fabric = all.filter( ( _, i ) => ! isBody[ i ] ).concat( tris.filter( ( _, i ) => ! isSkin[ i ] ) );
	for ( const p of prims ) if ( p !== prim && p.getMaterial()?.getBaseColorTexture() === tex ) for ( const t of triangles( p.getIndices().getArray() ) ) eachTexel( p.getAttribute( 'TEXCOORD_0' ).getArray(), t, im.w, im.h, ( i ) => { state[ i ] = 1; } );
	for ( const t of fabric ) eachTexel( uv, t, im.w, im.h, ( i ) => { state[ i ] = 1; } );
	let queue = [];
	tris.forEach( ( t, i ) => {

		if ( ! isSkin[ i ] ) return;
		const q = t.map( ( v ) => target[ slot.get( weld[ v ] ) ] );
		if ( q.some( ( x ) => ! x ) ) return;
		eachTexel( uv, t, im.w, im.h, ( x, a, b, c ) => {

			for ( let k = 0; k < 4; k ++ ) T[ x * 4 + k ] = a * q[ 0 ][ k ] + b * q[ 1 ][ k ] + c * q[ 2 ][ k ];
			if ( state[ x ] !== 2 ) queue.push( x );
			state[ x ] = 2;

		} );

	} );
	const out = Buffer.from( im.px ), write = ( x, v, w ) => {

		// the tint at this luminance
		const g = 1, r = Math.exp( v[ 0 ] ), b = Math.exp( - v[ 1 ] ), s = Math.exp( v[ 2 ] ) / luma( [ r, g, b ] );
		[ r * s, g * s, b * s ].forEach( ( l, k ) => { const o = x * im.n + k; out[ o ] = Math.max( 0, Math.min( 255, Math.floor( im.px[ o ] * ( 1 - w ) + toSrgb( l ) * w + noise( o ) ) ) ); } );

	};

	for ( const x of queue ) {

		const v = tone( im, x ), w = skinTone( v ) * skinLevel( v );
		const detail = v[ 2 ] - T[ x * 4 + 3 ]; // against the body's own average
		write( x, [ T[ x * 4 ], T[ x * 4 + 1 ], T[ x * 4 + 2 ] + Math.sign( detail ) * Math.max( 0, Math.abs( detail ) - CORE ) ], w );

	}

	const changed = queue.length;
	for ( let step = 0; step < im.w / 64; step ++ ) { // padding: the edge texel's colour, outward

		const next = [];
		for ( const x of queue ) for ( const y of [ x % im.w ? x - 1 : - 1, ( x + 1 ) % im.w ? x + 1 : - 1, x - im.w, x + im.w ] ) {

			if ( y < 0 || y >= state.length || state[ y ] ) continue;
			state[ y ] = 3;
			for ( let k = 0; k < 3; k ++ ) out[ y * im.n + k ] = out[ x * im.n + k ];
			next.push( y );

		}

		queue = next;

	}

	const raw = sharp( out, { raw: { width: im.w, height: im.h, channels: im.n } } ), mime = tex.getMimeType();
	tex.setImage( new Uint8Array( await ( mime === 'image/webp' ? raw.webp( { lossless: true } ) : mime === 'image/png' ? raw.png() : raw.jpeg( { quality: 97, chromaSubsampling: '4:4:4' } ) ).toBuffer() ) );
	tex.setExtras( { ...tex.getExtras(), fine: true } );

	// ---- roughness and specular: what the skin shader makes of the neck's, on both sides of the seam

	const rough = mat.getMetallicRoughnessTexture(), headRough = head.getMaterial().getMetallicRoughnessTexture();
	let note = '';
	if ( rough && headRough ) {

		const { skinMeans } = await import( './lib/skin-means.mjs' );
		const rim = await decode( rough ), hrim = await decode( headRough ), K = [ 0, 1 ]; // R = specular, G = roughness
		// per triangle: the average of the two channels; smoothed over the surface on either side
		const triMean = ( image, uvs, t ) => {

			const v = [ 0, 0 ];
			let n = 0;
			eachTexel( uvs, t, image.w, image.h, ( i ) => { n ++; for ( const k of K ) v[ k ] += image.px[ i * image.n + k ]; } );
			return { n, v: v.map( ( x ) => x / Math.max( n, 1 ) ) };

		};

		const ht = nearHead.map( ( t ) => ( { p: hpAt( t[ 0 ] ), ...triMean( hrim, huv, t ) } ) ).filter( ( x ) => x.n );
		const bt = tris.filter( ( _, i ) => isSkin[ i ] ).map( ( t ) => ( { p: at( t[ 0 ] ), ...triMean( rim, uv, t ) } ) ).filter( ( x ) => x.n );
		const atSeam = ( list ) => smoothField( [ ...seam.map( ( s ) => s.p ), ...list.map( ( x ) => x.p ) ], [ ...seam.map( () => null ), ...list.map( ( x ) => x.v ) ], [ ...seam.map( () => 0 ), ...list.map( ( x ) => x.n ) ], 2, new Array( seam.length + list.length ).fill( SMOOTH_SEAM ) ).slice( 0, seam.length );
		const hs = atSeam( ht ), bs = atSeam( bt ), valid = seam.map( ( _, i ) => i ).filter( ( i ) => hs[ i ] && bs[ i ] );
		const avg = ( f ) => K.map( ( k ) => valid.reduce( ( x, i ) => x + f[ i ][ k ], 0 ) / valid.length ), ha = avg( hs ), ba = avg( bs );
		const packed = head.getMaterial().getExtras().packedSpecular === 'r';

		// the body's texels in the head's scale: its own variation round the neck's average, and at the seam the
		// head's value there. The body has no specular map: the neck's average
		const change = points.map( ( p ) => {

			let near = Infinity, ws = 0;
			const d = [ 0, 0 ];
			for ( const i of valid ) near = Math.min( near, dist( seam[ i ].p, p ) );
			if ( near >= FADE ) return d;
			for ( const i of valid ) { const w = Math.exp( - ( ( dist( seam[ i ].p, p ) ** 2 - near ** 2 ) / ( 1 + near ) ** 2 ) ); ws += w; d[ 0 ] += w * ( hs[ i ][ 0 ] - ha[ 0 ] ); d[ 1 ] += w * ( hs[ i ][ 1 ] - bs[ i ][ 1 ] * ha[ 1 ] / ba[ 1 ] ); }
			const fade = 1 - smooth( 0, FADE, near );
			return d.map( ( v ) => fade * v / ws );

		} );
		const rout = Buffer.from( rim.px ), seen = new Uint8Array( rim.w * rim.h );
		for ( const t of fabric ) eachTexel( uv, t, rim.w, rim.h, ( i ) => { seen[ i ] = 1; } );
		let edge = [];
		tris.forEach( ( t, i ) => {

			if ( ! isSkin[ i ] ) return;
			const q = t.map( ( v ) => change[ slot.get( weld[ v ] ) ] );
			eachTexel( uv, t, rim.w, rim.h, ( x, a, b, c ) => {

				const d = K.map( ( k ) => a * q[ 0 ][ k ] + b * q[ 1 ][ k ] + c * q[ 2 ][ k ] ), o = x * rim.n;
				if ( packed ) rout[ o ] = Math.max( 1, Math.min( 255, Math.round( ha[ 0 ] + d[ 0 ] ) ) );
				rout[ o + 1 ] = Math.max( 1, Math.min( 255, Math.round( rim.px[ o + 1 ] * ha[ 1 ] / ba[ 1 ] + d[ 1 ] ) ) );
				if ( seen[ x ] !== 2 ) edge.push( x );
				seen[ x ] = 2;

			} );

		} );
		for ( let step = 0; step < Math.max( 2, rim.w / 64 ); step ++ ) {

			const next = [];
			for ( const x of edge ) for ( const y of [ x % rim.w ? x - 1 : - 1, ( x + 1 ) % rim.w ? x + 1 : - 1, x - rim.w, x + rim.w ] ) {

				if ( y < 0 || y >= seen.length || seen[ y ] ) continue;
				seen[ y ] = 3;
				for ( const k of K ) rout[ y * rim.n + k ] = rout[ x * rim.n + k ];
				next.push( y );

			}

			edge = next;

		}

		rough.setImage( new Uint8Array( await sharp( rout, { raw: { width: rim.w, height: rim.h, channels: rim.n } } ).png().toBuffer() ) ).setMimeType( 'image/png' );
		const shader = await skinMeans( headRough.getImage(), head.getMaterial().getBaseColorTexture().getImage() ); // what the viewer divides the head's by
		rough.setExtras( { ...rough.getExtras(), skinMeans: shader.map( ( v ) => + v.toFixed( 5 ) ) } );
		const off = Math.max( ...valid.map( ( i ) => Math.abs( hs[ i ][ 1 ] / ( bs[ i ][ 1 ] * ha[ 1 ] / ba[ 1 ] ) - 1 ) ) );
		note = `, roughness was off by up to ${( 100 * off ).toFixed( 0 )}%`;

	}

	// ---- one normal per seam vertex, the average of both sides (they differ by up to 11 degrees)

	const bn = prim.getAttribute( 'NORMAL' ), hn = head.getAttribute( 'NORMAL' );
	if ( bn && hn ) {

		const copies = new Map();
		for ( let i = 0; i < weld.length; i ++ ) { if ( ! copies.has( weld[ i ] ) ) copies.set( weld[ i ], [] ); copies.get( weld[ i ] ).push( i ); }
		for ( const s of seam ) {

			const bi = copies.get( s.i ), hi = headAt.get( key( pos, s.i ) ), side = ( acc, list ) => { const v = [ 0, 0, 0 ], e = []; for ( const i of list ) { acc.getElement( i, e ); for ( let k = 0; k < 3; k ++ ) v[ k ] += e[ k ] / list.length; } return v; };
			const a = side( bn, bi ), b = side( hn, hi ), v = a.map( ( x, k ) => x + b[ k ] ), l = Math.hypot( ...v );
			if ( l < 1 ) continue;
			for ( const i of bi ) bn.setElement( i, v.map( ( x ) => x / l ) );
			for ( const i of hi ) hn.setElement( i, v.map( ( x ) => x / l ) );

		}

	}

	// ---- the split

	const index = ( list ) => doc.createAccessor().setType( 'SCALAR' ).setArray( new Uint32Array( list.flat() ) ).setBuffer( prim.getIndices().getBuffer() );
	const skinMat = mat.clone().setName( 'BodySkin' ), skinTris = tris.filter( ( _, i ) => isSkin[ i ] );
	if ( head.getMaterial().getExtras().packedSpecular ) skinMat.setExtras( { ...skinMat.getExtras(), packedSpecular: head.getMaterial().getExtras().packedSpecular } );
	const skinPrim = prim.clone().setMaterial( skinMat ).setIndices( index( skinTris ) );
	meshes.find( ( x ) => x.listPrimitives().includes( prim ) ).addPrimitive( skinPrim );
	if ( fabric.length ) prim.setIndices( index( fabric ) ); else prim.dispose();
	await io.write( file, doc );
	const pct = ( v ) => `${( 100 * ( Math.exp( v ) - 1 ) ).toFixed( 0 )}%`;
	return `${mat.getName()}: ${skinTris.length} skin + ${fabric.length} other triangles; seam was off by up to ${pct( before[ 2 ] )} in brightness, ${pct( Math.max( before[ 0 ], before[ 1 ] ) )} in tint; ${changed} texels${note}`;

}

for ( const c of ONLY ) console.log( `   ${c.padEnd( 18 )} ${await character( c )}` );
