import * as THREE from 'three/webgpu';
import { LightingModel } from 'three/webgpu';
import {
	attribute, vertexIndex, uniform, varying, vec3, vec4, float, cross, mix, max, smoothstep, hash,
	modelWorldMatrix, modelWorldMatrixInverse, cameraViewMatrix, cameraPosition, positionViewDirection,
	diffuseColor, screenCoordinate, interleavedGradientNoise, BRDF_Lambert, mx_noise_float, textureLoad, ivec2,
	storage, positionPrevious, unpackUnorm2x16, unpackSnorm4x8, select, uint, instanceIndex, frameId, mrt
} from 'three/tsl';
import { HairGuides } from './HairGuides.js';
import { HairSim, SIM_DEFAULTS } from './HairSim.js';
import { fitColliders, colliderUniforms, colliderLines, MAX_COLLIDERS } from './HairColliders.js';

/**
 * Strand-based hair (prototype). Grooms come from offline-converted `.hair` files
 * (scripts/groom2hair.mjs, format in scripts/lib/hairfile.mjs).
 *
 * - Every strand point becomes two vertices; the vertex shader expands each segment into a
 *   camera-facing ribbon of the strand's width. Below a minimum on-screen width the ribbon is
 *   kept at that width and its coverage is lowered instead, and alphaHash turns coverage into
 *   stochastic discards that the TRAA pass integrates (like Unreal's strand "coverage").
 * - Shading: Marschner-style lobes in their real-time Kajiya-Kay form, driven by the strand
 *   tangent: R (white, shifted towards the tip), TRT (tinted, shifted towards the root, broader,
 *   with per-strand sparkle) and TT (forward scattering when back-lit).
 * - Shadows: the ribbon positionNode is reused by the shadow pass (ribbons then face the light);
 *   a hashed mask gives the shadow map fractional, deep-opacity-like density.
 * - The groom is parented to the `head` bone with the bind-pose offset, so strands follow the
 *   idle animation rigidly.
 * - LOD: strands are stored shuffled, so drawing the first N strands is a uniform decimation;
 *   N follows the strands' width on screen, and widths grow to keep the overall coverage.
 * - Facial grooms (eyebrows): every root is bound to the nearest head-mesh triangle and follows
 *   its blendshape deformation (translation + the triangle's rotation), evaluated on the CPU for
 *   the bound vertices only and fed to the vertex shader through a small float texture. They are
 *   alpha blended rather than hashed (stable under camera and face motion), with a dithered
 *   depth-only stand-in in the pre-pass so screen-space AO and contact shadows still see them.
 */

// per-frame, from the main camera; shared by every groom
const frameParams = {
	pixelSize: uniform( 0.001 ), // world size of one pixel at 1 m
	eye: uniform( new THREE.Vector3() )
};

/** Look controls of one groom (each groom layer has its own set, shared with the UI). */
function groomParams( { color, tipColor, tipBlend, variation, shine, minPixels = 0.9 } ) {

	return {
		color: uniform( new THREE.Color( color ) ), // root colour
		tipColor: uniform( new THREE.Color( tipColor ) ),
		tipBlend: uniform( tipBlend ), // where along the strand (0 root .. 1 tip) the root colour starts turning into the tip colour
		variation: uniform( variation ), // 0 = uniform colour
		widthScale: uniform( 1 ),
		shine: uniform( shine ),
		lodWidth: uniform( 1 ),
		// LOD: strands drawn (fractional); the last lodFade strands before it fade out instead of popping
		lodCount: uniform( 1e9 ),
		lodFade: uniform( 1 ),
		// minimum ribbon width on screen (pixels); thinner strands are drawn this wide with less coverage
		minPixels: uniform( minPixels ),
		...frameParams
	};

}

// scalp hair: melanin 0.8 (root) with slightly sun-bleached ends
export const hairParams = groomParams( { color: '#2c1d13', tipColor: '#47301f', tipBlend: 0.45, variation: 0.6, shine: 0.5 } );
// Facial hair (no distance LOD, alpha-blended coverage, see HairMaterial) is drawn at least
// 1.2 px wide: narrower ribbons alias (no MSAA), wider ones look soft.
// eyebrows: darker than the hair, nearly uniform along their short length, less shiny
export const browParams = groomParams( { color: '#1b120c', tipColor: '#24180f', tipBlend: 0.6, variation: 0.4, shine: 0.3, minPixels: 1.2 } );
// beards and moustaches: like the brows, a little lighter towards the tips
export const beardParams = groomParams( { color: '#221710', tipColor: '#2f2015', tipBlend: 0.5, variation: 0.5, shine: 0.35, minPixels: 1.2 } );
export const mustacheParams = groomParams( { color: '#221710', tipColor: '#2f2015', tipBlend: 0.5, variation: 0.5, shine: 0.35, minPixels: 1.2 } );
// eyelashes: near black, uniform along their length, a little glossy
export const lashStrandParams = groomParams( { color: '#0f0a07', tipColor: '#140d09', tipBlend: 0.6, variation: 0.3, shine: 0.4, minPixels: 1.2 } );

// Natural hair colours by melanin (eumelanin: platinum -> black) and redness (pheomelanin:
// the same lightness shifted to strawberry / copper / auburn). sRGB stops, interpolated in linear.
const MELANIN_RAMP = [ '#e6d3b3', '#c9a46a', '#8a6239', '#5a3d25', '#2c1d13', '#0d0907' ];
const RED_RAMP = [ '#f0c8a0', '#d98a4e', '#a0502a', '#6e3420', '#3a1a10', '#120806' ];
const rampColor = ( ramp, t, out ) => {

	const x = Math.min( 1, Math.max( 0, t ) ) * ( ramp.length - 1 );
	const i = Math.min( ramp.length - 2, Math.floor( x ) );
	return out.set( ramp[ i ] ).lerp( _c.set( ramp[ i + 1 ] ), x - i );

};

/** Hair albedo (linear working colour) for melanin 0..1 and redness 0..1. */
export function melaninColor( melanin, redness, out = new THREE.Color() ) {

	rampColor( MELANIN_RAMP, melanin, out );
	return out.lerp( rampColor( RED_RAMP, melanin, _c2 ), Math.min( 1, Math.max( 0, redness ) ) );

}

const _c = new THREE.Color(), _c2 = new THREE.Color();

// the 'clay' analysis view's grey (Viewer.js makeDebugMaterial), in the linear working space
const CLAY = new THREE.Color( 0xb9b4ae );

const MAGIC = 0x52494148; // 'HAIR'

/** Parses a .hair file (ArrayBuffer). */
export function parseHair( buffer ) {

	const dv = new DataView( buffer );
	if ( dv.getUint32( 0, true ) !== MAGIC ) throw new Error( 'Not a .hair file' );
	const version = dv.getUint32( 4, true );
	if ( version !== 1 ) throw new Error( `Unsupported .hair version ${version}` );
	const count = dv.getUint32( 8, true );
	const points = dv.getUint32( 12, true );
	const min = [ 0, 1, 2 ].map( ( c ) => dv.getFloat32( 16 + c * 4, true ) );
	const max = [ 0, 1, 2 ].map( ( c ) => dv.getFloat32( 28 + c * 4, true ) );
	const maxWidth = dv.getFloat32( 40, true );
	const flags = dv.getUint32( 44, true );
	const nameBytes = dv.getUint32( 48, true );
	const target = new TextDecoder().decode( new Uint8Array( buffer, 52, nameBytes ) );
	const align4 = ( n ) => ( n + 3 ) & ~ 3;
	let o = 52 + align4( nameBytes );
	const positions = new Uint16Array( buffer, o, count * points * 3 );
	o += align4( count * points * 6 );
	let rootUV = null;
	if ( flags & 1 ) {

		rootUV = new Uint16Array( buffer, o, count * 2 );
		o += align4( count * 4 );

	}

	const widths = new Uint16Array( buffer, o, count );
	o += align4( count * 2 );

	// simulation guides (scripts/lib/hairguides.mjs): guide polylines in the same quantised bbox,
	// the 3 guides each strand follows and their weights (the third is 255 - w0 - w1)
	let guides = null;
	if ( flags & 2 ) {

		const guideCount = dv.getUint32( o, true ), guidePoints = dv.getUint32( o + 4, true );
		o += 8;
		const guidePositions = new Uint16Array( buffer, o, guideCount * guidePoints * 3 );
		o += align4( guideCount * guidePoints * 6 );
		const strandGuides = new Uint16Array( buffer, o, count * 3 );
		o += align4( count * 6 );
		const strandWeights = new Uint8Array( buffer, o, count * 2 );
		guides = { count: guideCount, points: guidePoints, positions: guidePositions, strandGuides, strandWeights };

	}

	return { count, points, min, max, maxWidth, target, positions, rootUV, widths, guides };

}

/**
 * The parsed guide sections as kept after load (the file buffer is released): guide points in
 * file meters, and copies of the per-strand guide indices and weights. Null without guides.
 */
function decodeGuides( hair, size ) {

	const g = hair.guides;
	if ( ! g ) return null;
	const positions = new Float32Array( g.positions.length );
	for ( let i = 0; i < positions.length; i ++ ) positions[ i ] = hair.min[ i % 3 ] + g.positions[ i ] / 65535 * size[ i % 3 ];
	return { count: g.count, points: g.points, positions, strandGuides: g.strandGuides.slice(), strandWeights: g.strandWeights.slice() };

}

/** Header only (target model, counts); `buffer` may be just the first few hundred bytes. */
export function readHairHeader( buffer ) {

	const dv = new DataView( buffer );
	if ( dv.byteLength < 52 || dv.getUint32( 0, true ) !== MAGIC ) throw new Error( 'Not a .hair file' );
	const nameBytes = Math.min( dv.getUint32( 48, true ), dv.byteLength - 52 );
	return {
		count: dv.getUint32( 8, true ),
		points: dv.getUint32( 12, true ),
		maxWidth: dv.getFloat32( 40, true ),
		target: new TextDecoder().decode( new Uint8Array( buffer, 52, nameBytes ) )
	};

}

// Headers of every groom in /Hair, shared by all layers. Only the first bytes of each file are
// read (to know which model a groom belongs to); whole files are fetched only when loaded.
const headerCache = new Map();

function fetchHeader( entry ) {

	if ( ! headerCache.has( entry.url ) ) {

		headerCache.set( entry.url, ( async () => {

			const res = await fetch( entry.url, { headers: { Range: 'bytes=0-511' } } );
			if ( ! res.ok ) throw new Error( `${entry.fileName}: HTTP ${res.status}` );
			// read at most 512 bytes even if the server ignores the Range header
			const reader = res.body.getReader();
			const chunks = [];
			let n = 0;
			while ( n < 512 ) {

				const { done, value } = await reader.read();
				if ( done ) break;
				chunks.push( value );
				n += value.length;

			}

			reader.cancel().catch( () => {} );
			const head = new Uint8Array( n );
			let o = 0;
			for ( const c of chunks ) {

				head.set( c, o );
				o += c.length;

			}

			return readHairHeader( head.buffer );

		} )() );

	}

	return headerCache.get( entry.url );

}

/**
 * Strand data for the GPU.
 *
 * WebGPU: instanced, one instance per strand, no vertex attributes. Two read-only storage buffers
 * hold one entry per strand *point* (12 bytes): [x | y << 16, z | t << 16] (unorm16, t = strand
 * parameter) and the tangent + width as snorm8x4. A single strand's ribbon (2 vertices per point)
 * is the shared, tiny index buffer, so the GPU still reuses each vertex for both triangles; the
 * shader reads point = vertexIndex / 2 of strand instanceIndex. About 4x less memory than per-vertex
 * attributes + a full index buffer, and LOD is just the instance count.
 *
 * WebGL 2 fallback (no storage buffers in vertex shaders): two vertices per point as attributes
 * (`position` = uint16x4, `hairTan` = snorm8x4) and an index buffer.
 */
function buildGeometry( hair, useStorage ) {

	const { count, points: P, min, max, positions, widths } = hair;
	const size = max.map( ( v, c ) => v - min[ c ] );
	const nPoints = count * P;
	const segments = count * ( P - 1 );

	// per point: quantised position, strand parameter, snorm8 tangent, width (1..127)
	const p = ( s, i, c ) => min[ c ] + positions[ ( s * P + i ) * 3 + c ] / 65535 * size[ c ];
	const point = ( s, i, out ) => {

		const a = Math.max( 0, i - 1 ), b = Math.min( P - 1, i + 1 );
		let tx = p( s, b, 0 ) - p( s, a, 0 ), ty = p( s, b, 1 ) - p( s, a, 1 ), tz = p( s, b, 2 ) - p( s, a, 2 );
		const l = Math.hypot( tx, ty, tz ) || 1;
		out.t = Math.round( i / ( P - 1 ) * 65535 );
		out.tx = Math.round( tx / l * 127 ); out.ty = Math.round( ty / l * 127 ); out.tz = Math.round( tz / l * 127 );
		out.w = Math.max( 1, Math.round( widths[ s ] / 65535 * 127 ) );
		return out;

	};

	const g = useStorage ? new THREE.InstancedBufferGeometry() : new THREE.BufferGeometry();
	const q = {};
	let buffers = null;

	if ( useStorage ) {

		const pos = new Uint32Array( nPoints * 2 );
		const tan = new Uint32Array( nPoints );
		for ( let s = 0; s < count; s ++ ) for ( let i = 0; i < P; i ++ ) {

			const k = s * P + i;
			point( s, i, q );
			pos[ k * 2 ] = ( positions[ k * 3 ] | ( positions[ k * 3 + 1 ] << 16 ) ) >>> 0;
			pos[ k * 2 + 1 ] = ( positions[ k * 3 + 2 ] | ( q.t << 16 ) ) >>> 0;
			tan[ k ] = ( ( q.tx & 255 ) | ( ( q.ty & 255 ) << 8 ) | ( ( q.tz & 255 ) << 16 ) | ( ( q.w & 255 ) << 24 ) ) >>> 0;

		}

		buffers = {
			pos: new THREE.StorageBufferAttribute( pos, 2 ),
			tan: new THREE.StorageBufferAttribute( tan, 1 )
		};
		// one strand's ribbon: vertex v = point * 2 + side
		const strip = new ( 2 * P > 65535 ? Uint32Array : Uint16Array )( ( P - 1 ) * 6 );
		for ( let i = 0; i < P - 1; i ++ ) strip.set( [ i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2 ], i * 6 );
		g.setIndex( new THREE.BufferAttribute( strip, 1 ) );
		g.instanceCount = count;

	} else {

		const pos = new Uint16Array( nPoints * 2 * 4 );
		const tan = new Int8Array( nPoints * 2 * 4 );
		const index = new Uint32Array( segments * 6 );
		let ii = 0;
		for ( let s = 0; s < count; s ++ ) for ( let i = 0; i < P; i ++ ) {

			const k = s * P + i;
			point( s, i, q );
			for ( let side = 0; side < 2; side ++ ) {

				const v = k * 2 + side;
				pos.set( [ positions[ k * 3 ], positions[ k * 3 + 1 ], positions[ k * 3 + 2 ], q.t ], v * 4 );
				tan.set( [ q.tx, q.ty, q.tz, side ? q.w : - q.w ], v * 4 ); // sign = ribbon side

			}

			if ( i < P - 1 ) {

				const v0 = k * 2;
				index.set( [ v0, v0 + 1, v0 + 2, v0 + 1, v0 + 3, v0 + 2 ], ii );
				ii += 6;

			}

		}

		// 'position' is the quantised strand point (0..1 in the groom bbox, w = strand parameter);
		// the mesh matrix dequantises it. Keeping it as the real position attribute means the
		// velocity pass (positionPrevious) tracks the strand centreline for TRAA.
		g.setAttribute( 'position', new THREE.BufferAttribute( pos, 4, true ) );
		g.setAttribute( 'hairTan', new THREE.BufferAttribute( tan, 4, true ) );
		g.setIndex( new THREE.BufferAttribute( index, 1 ) );

	}

	g.setDrawRange( 0, useStorage ? ( P - 1 ) * 6 : segments * 6 );
	const margin = 0.01 / Math.min( ...size );
	g.boundingBox = new THREE.Box3( new THREE.Vector3( 0, 0, 0 ), new THREE.Vector3( 1, 1, 1 ) ).expandByScalar( margin );
	g.boundingSphere = g.boundingBox.getBoundingSphere( new THREE.Sphere() );
	return { geometry: g, buffers };

}

// ---- shading -----------------------------------------------------------------------------

export class HairLightingModel extends LightingModel {

	constructor( strand, params ) {

		super();
		this.strand = strand;
		this.params = params;

	}

	direct( { lightDirection, lightColor, reflectedLight } ) {

		const { T, N, rand } = this.strand;
		const L = lightDirection, V = positionViewDirection;
		const albedo = diffuseColor.rgb;
		const shine = this.params.shine;

		// diffuse: Kajiya-Kay sin(T,L), softened by a wrapped term on the groom's volume normal so
		// the far side of the head falls off like a lit volume instead of a flat card
		const TL = T.dot( L );
		const sinTL = TL.mul( TL ).oneMinus().max( 0 ).sqrt();
		const wrap = N.dot( L ).mul( 0.5 ).add( 0.5 ).clamp();
		const diffuse = sinTL.mul( wrap ).mul( wrap );
		reflectedLight.directDiffuse.addAssign( lightColor.mul( BRDF_Lambert( { diffuseColor: albedo } ) ).mul( diffuse ) );

		// specular lobes (Scheuermann-style shifted tangents)
		const H = L.add( V ).normalize();
		const lobe = ( shift, exponent ) => {

			const t = T.add( N.mul( shift ) ).normalize();
			const th = t.dot( H );
			const sinTH = th.mul( th ).oneMinus().max( 0 ).sqrt();
			return smoothstep( - 1, 0, th ).mul( sinTH.pow( exponent ) ).mul( exponent.add( 2 ).div( 2 * Math.PI ) );

		};

		const expR = mix( 60, 500, shine );
		const expTRT = expR.mul( 0.35 );
		const R = lobe( float( - 0.08 ), expR ).mul( 0.01 );
		const sparkle = mix( 0.4, 1.6, rand );
		const TRT = lobe( float( 0.12 ), expTRT ).mul( 0.02 ).mul( sparkle );
		const visibility = N.dot( L ).add( 0.35 ).clamp();
		// params.specular (optional): overall highlight strength (hair cards are planar, so a whole
		// card lights up at once where strands would only catch a few highlights)
		const strength = this.params.specular ?? float( 1 );
		// Shine scales the highlight from nothing (0 = matte) as well as tightening it. (It used to keep
		// a 0.2 floor at shine 0 with the broadest lobe, a grey sheen the slider couldn't remove, and
		// twice the strength over lobes half as tight: dark hair went silver from shine ~0.25 up.)
		const amount = shine.mul( 0.6 ).add( smoothstep( 0, 0.5, shine ).mul( 0.1 ) );
		const spec = vec3( R ).add( albedo.sqrt().mul( TRT ) ).mul( amount ).mul( strength );
		reflectedLight.directSpecular.addAssign( lightColor.mul( spec ).mul( visibility ) );

		// TT: light passing through the strand towards the eye (back-lit rim glow)
		const back = V.dot( L ).negate().clamp().pow( 8 ).mul( sinTL );
		reflectedLight.directDiffuse.addAssign( lightColor.mul( albedo.sqrt() ).mul( back ).mul( 0.6 ) );

	}

	indirect( builder ) {

		const { irradiance, radiance, ambientOcclusion, reflectedLight } = builder.context;
		const albedo = diffuseColor.rgb;
		reflectedLight.indirectDiffuse.addAssign( irradiance.mul( BRDF_Lambert( { diffuseColor: albedo } ) ) );
		const shine = this.params.shine;
		reflectedLight.indirectSpecular.addAssign( radiance.mul( albedo.sqrt() ).mul( shine.mul( 0.05 ).add( smoothstep( 0, 0.5, shine ).mul( 0.01 ) ) ).mul( this.params.specular ?? float( 1 ) ) );
		if ( ambientOcclusion ) {

			reflectedLight.indirectDiffuse.mulAssign( ambientOcclusion );
			reflectedLight.indirectSpecular.mulAssign( ambientOcclusion );

		}

	}

}

class HairMaterial extends THREE.MeshStandardNodeMaterial {

	static get type() {

		return 'HairStrandMaterial';

	}

	/**
	 * @param {object} hair parsed .hair data (+ centre)
	 * @param {object} params groomParams() uniforms
	 * @param {THREE.DataTexture|null} deform per-strand root deformation (3 texels per strand:
	 *   offset, rotation quaternion, rest root; file meters), or null for a rigid groom
	 * @param {'hash'|'blend'|'prepass'} coverageMode how sub-pixel coverage is drawn:
	 *   'hash' alphaHash discards resolved by TRAA (scalp hair); 'blend' alpha blending (facial
	 *   hair); 'prepass' the facial hair's depth-only stand-in in the pre-pass (see below)
	 * @param {HairGuides|null} guides simulation guides the strands follow (scalp hair, WebGPU), or
	 *   null for a groom rigid to the head bone
	 */
	constructor( hair, params, deform = null, buffers = null, coverageMode = 'hash', guides = null ) {

		super( { side: THREE.DoubleSide, roughness: 0.45, metalness: 0 } );
		this.isHairMaterial = true;
		this.params = params;
		this.coverageMode = coverageMode;
		// coverage -> dithered discards, resolved by TRAA (PostFX); the other modes further down
		this.alphaHash = coverageMode === 'hash';
		this.transparent = coverageMode === 'blend';
		this.depthWrite = coverageMode !== 'blend';

		const P = hair.points;
		const size = hair.max.map( ( v, c ) => v - hair.min[ c ] );
		const invSize = vec3( ...size.map( ( v ) => 1 / v ) );
		const centre = vec3( ...hair.centre.map( ( v, c ) => ( v - hair.min[ c ] ) / size[ c ] ) );

		let hp, ht, side, strandId, previousP = null;
		if ( buffers ) {

			// instance = strand, vertex = point * 2 + side (from the shared strip index)
			strandId = instanceIndex;
			const pointIndex = strandId.mul( P ).add( vertexIndex.div( 2 ) );
			// simulated hair (HairGuides compute route): last frame's points, for the motion vectors
			if ( buffers.previous ) {

				const before = storage( buffers.previous, 'uvec2', buffers.previous.count ).setName( 'strandPointsPrevious' ).toReadOnly().element( pointIndex );
				previousP = vec3( unpackUnorm2x16( before.x ), unpackUnorm2x16( before.y ).x );

			}

			const words = storage( buffers.pos, 'uvec2', buffers.pos.count ).setName( 'strandPoints' ).toReadOnly().element( pointIndex );
			hp = vec4( unpackUnorm2x16( words.x ), unpackUnorm2x16( words.y ) );
			ht = unpackSnorm4x8( storage( buffers.tan, 'uint', buffers.tan.count ).setName( 'strandTangents' ).toReadOnly().element( pointIndex ) );
			side = select( vertexIndex.mod( 2 ).equal( uint( 1 ) ), float( 1 ), float( - 1 ) );

		} else {

			hp = attribute( 'position', 'vec4' );
			ht = attribute( 'hairTan', 'vec4' );
			side = ht.w.sign();
			strandId = vertexIndex.div( 2 * P );

		}

		let p = hp.xyz; // local = quantised bbox space; modelWorldMatrix includes the dequantisation
		let tangentM = ht.xyz; // meters
		const t = hp.w;

		if ( deform ) {

			// root follows the skin: p' = root + q (p - root) q* + offset, in file meters
			const W = deform.image.width;
			const texel = ( j ) => {

				const i = strandId.mul( 3 ).add( j );
				return textureLoad( deform, ivec2( i.mod( W ), i.div( W ) ) );

			};

			const offset = texel( 0 ).xyz, q = texel( 1 ), rootRest = texel( 2 ).xyz;
			const rotate = ( v ) => v.add( cross( q.xyz, cross( q.xyz, v ).add( v.mul( q.w ) ) ).mul( 2 ) );
			const origin = vec3( ...hair.min ), sizeM = vec3( ...size );
			const pm = p.mul( sizeM ).add( origin );
			p = rootRest.add( rotate( pm.sub( rootRest ) ) ).add( offset ).sub( origin ).mul( invSize );
			tangentM = rotate( tangentM );

		}

		// albedo noise stays on the groomed shape (it would slide through moving hair otherwise)
		const pNoise = p;

		if ( guides && buffers ) {

			// follow the 3 simulation guides (HairGuides.deform), in file meters; the displacement is
			// added in quantised space so the rest pose stays bit-identical
			const pm = p.mul( vec3( ...size ) ).add( vec3( ...hair.min ) );
			const { delta, dTangent } = guides.deform( strandId, t, pm, tangentM );
			p = p.add( delta.mul( invSize ) );
			tangentM = tangentM.add( dTangent );

		}

		// world-space strand frame (tangents are stored in meters, local space is scaled per axis)
		const toWorld = ( v ) => modelWorldMatrix.mul( vec4( v, 0 ) ).xyz;
		const worldP = modelWorldMatrix.mul( vec4( p, 1 ) ).xyz;
		const tangent = toWorld( tangentM.mul( invSize ) ).normalize();

		// camera-facing ribbon (cameraPosition is the light's in the shadow pass)
		const view = cameraPosition.sub( worldP ).normalize();
		const bitangent = cross( tangent, view );
		const B = bitangent.div( max( bitangent.length(), 1e-4 ) );

		const dist = params.eye.sub( worldP ).length();
		const taper = float( 1 ).sub( t.mul( t ).mul( 0.8 ) );
		const width = ht.w.abs().mul( hair.maxWidth ).mul( params.widthScale ).mul( taper ).mul( params.lodWidth );
		const minWidth = dist.mul( params.pixelSize ).mul( params.minPixels );
		const drawWidth = max( width, minWidth );
		const offset = B.mul( side ).mul( drawWidth.mul( 0.5 ) );
		this.positionNode = p.add( modelWorldMatrixInverse.mul( vec4( offset, 0 ) ).xyz );

		// LOD fade: strands are stored shuffled and drawn as a prefix; the ones just below the cut-off
		// fade out by coverage, so a moving strand count (zoom, idle sway) never pops strands on / off
		const lodFade = params.lodCount.sub( strandId.toFloat() ).div( params.lodFade ).clamp( 0, 1 );
		const coverage = varying( width.div( drawWidth ).clamp( 0, 1 ).mul( lodFade ), 'vHairCoverage' );
		const rand = varying( hash( strandId ), 'vHairRand' );
		const tv = varying( t, 'vHairT' );

		// view-space tangent and a "volume" normal (out from the groom centre), for shading and
		// for the pre-pass normals (GTAO / SSGI see the hair as a soft volume)
		const toView = ( v ) => cameraViewMatrix.mul( vec4( v, 0 ) ).xyz;
		const T = varying( toView( tangent ), 'vHairTangent' ).normalize();
		const centreWorld = modelWorldMatrix.mul( vec4( centre, 1 ) ).xyz;
		const volume = toView( worldP.sub( centreWorld ).normalize() );
		const ribbonN = toView( cross( B, tangent ) );
		const N = varying( mix( ribbonN, volume, 0.75 ), 'vHairNormal' ).normalize();
		this.normalNode = N;
		this.strand = { T, N, rand };
		// motion vectors: the strand centreline (the storage path has no 'position' attribute)
		this.previousPositionNode = buffers ? ( previousP ?? p ) : null;

		// ---- albedo: two-tone (root -> tip along the strand) with natural variation
		const H = params;
		const v = H.variation;
		const rand2 = varying( hash( strandId.add( 7919 ) ), 'vHairRand2' );
		const rand3 = varying( hash( strandId.mul( 3 ).add( 17 ) ), 'vHairRand3' );
		// clump-scale patches (~2 cm) and slow changes along each strand, both from 3D noise
		const clump = varying( mx_noise_float( pNoise.mul( 9 ) ), 'vHairClump' );
		const along = varying( mx_noise_float( vec3( t.mul( 6 ), rand.mul( 50 ), 0 ) ), 'vHairAlong' );

		// root -> tip gradient; each strand starts its transition at a slightly different point
		const blendStart = H.tipBlend.add( rand2.sub( 0.5 ).mul( 0.25 ).mul( v ) );
		const tipMix = smoothstep( blendStart, blendStart.add( 0.45 ), tv );
		let base = mix( H.color, H.tipColor, tipMix );
		// a few stray strands much lighter than the rest (grey / sun-bleached)
		const stray = rand3.greaterThan( float( 1 ).sub( v.mul( 0.03 ) ) ).select( float( 0.55 ), float( 0 ) );
		base = mix( base, H.tipColor.mul( 1.6 ).add( 0.04 ), stray );
		// brightness: per strand, per clump, along the strand
		const brightness = float( 1 ).add( v.mul( rand.sub( 0.5 ).mul( 0.6 ).add( clump.mul( 0.3 ) ).add( along.mul( 0.1 ) ) ) );
		// hue: some strands a little warmer (redder), some cooler (ashier)
		const warm = rand2.sub( 0.5 ).mul( 0.2 ).mul( v );
		const hue = vec3( float( 1 ).add( warm ), float( 1 ).add( warm.mul( 0.3 ) ), float( 1 ).sub( warm.mul( 0.6 ) ) );
		const root = mix( 0.7, 1, smoothstep( 0, 0.3, tv ) ); // roots sit in the groom's shadow
		this.colorNode = vec4( base.mul( brightness ).mul( hue ).mul( root ).clamp( 0, 1 ), coverage );
		this.litColorNode = this.colorNode;
		this.coverage = coverage;
		this.view = 'lit';

		// shadow map: same coverage, hashed in shadow-map space
		this.maskShadowNode = coverage.greaterThan( interleavedGradientNoise( screenCoordinate.xy ) );

		// Facial hair has no distance LOD, so its strands stay sub-pixel with very low coverage (a few
		// %). Drawn as stochastic discards (alphaHash, or a per-frame dither) each frame holds only a
		// sparse sample of the beard and the image exists only in the TRAA history, which falls
		// apart under motion: camera moves raise the current frame's weight and clip the history
		// against the sparse current neighbourhood, and blendshape motion has no motion vectors, so
		// brows / beards turned into grainy smears whenever the camera or the face moved.
		// So it is alpha blended: every frame is complete and nothing depends on the history.
		if ( coverageMode === 'blend' ) {

			// skin scatter (PostFX) finds skin pixels by a negative alpha in the `sss` target and
			// everything else writes alpha 1; blending with the coverage instead keeps the scatter
			// of the skin showing through the hair, in proportion
			this.mrtNode = mrt( { sss: vec4( 0, 0, 0, coverage ) } );

		}

		// Blended hair is not in the pre-pass, so GTAO / SSGI / contact shadows would not see it,
		// and the self-shadowing of a dense beard (most of its darkness) would be lost. A stand-in
		// with the same strands, dithered per pixel and per frame (golden-ratio steps over
		// interleaved gradient noise), gives the pre-pass the beard's depth, normals and motion
		// vectors; the blended colour then samples that occlusion. Elsewhere it draws nothing.
		if ( coverageMode === 'prepass' ) {

			// frame id mod 192: the sequence repeats every 192 frames, so a recording (Recorder.js, which
			// starts each take on a multiple of 192) gets the same dither in every take
			const threshold = interleavedGradientNoise( screenCoordinate.xy ).add( frameId.mod( 192 ).toFloat().mul( 0.6180339887 ) ).fract();
			this.maskNode = coverage.greaterThan( threshold );
			this.ribbonPositionNode = this.positionNode;

		}

	}

	setup( builder ) {

		if ( this.coverageMode === 'prepass' ) {

			// the pre-pass is the pass whose MRT has motion vectors (PostFX); every pass builds its
			// own program (the render context is part of the material cache key). Elsewhere the
			// ribbons collapse to a point, so nothing is rasterised.
			const prePass = builder.renderer.getMRT()?.has( 'velocity' ) === true;
			this.positionNode = prePass ? this.ribbonPositionNode : vec3( 0 );

		}

		return super.setup( builder );

	}

	/**
	 * The viewer's analysis views (Viewer.setRenderMode) on the strands, which have no glTF material
	 * to swap: 'normals' the shading normal (view space, as the other meshes show it), 'albedo' the
	 * unlit strand colour, 'clay' the lit strands in the clay grey; anything else draws them as usual.
	 * Coverage (alpha hash / blend) is kept, so the groom keeps its density in every view.
	 */
	setView( mode ) {

		if ( mode !== 'normals' && mode !== 'albedo' && mode !== 'clay' ) mode = 'lit';
		if ( mode === this.view || this.coverageMode === 'prepass' ) return;
		this.view = mode;
		this.colorNode = mode === 'clay' ? vec4( vec3( CLAY.r, CLAY.g, CLAY.b ), this.coverage ) : this.litColorNode;
		if ( mode === 'normals' ) this.outputNode = vec4( this.strand.N.mul( 0.5 ).add( 0.5 ), diffuseColor.a );
		else if ( mode === 'albedo' ) this.outputNode = diffuseColor;
		else this.outputNode = null;
		this.needsUpdate = true;

	}

	setupPosition( builder ) {

		const position = super.setupPosition( builder );
		if ( this.previousPositionNode && builder.needsPreviousData() ) positionPrevious.assign( this.previousPositionNode );
		return position;

	}

	setupLightingModel() {

		return new HairLightingModel( this.strand, this.params );

	}

}

// ---- groom manager -----------------------------------------------------------------------

const norm = ( s ) => String( s ?? '' ).toLowerCase().replace( /[^a-z0-9]/g, '' );

// which layer a groom file belongs to, by name
const MUSTACHE = /mustache|moustache/i;
const BEARD = /beard|goatee|stubble|sideburn/i;
const LASHES = /lash/i;
const BROWS = /brow/i;
const kindOf = ( name ) => MUSTACHE.test( name ) ? 'mustache' : BEARD.test( name ) ? 'beard' : LASHES.test( name ) ? 'lashes' : BROWS.test( name ) ? 'brows' : 'hair';

const LAYER_DEFAULTS = {
	hair: { melanin: 0.8, tipLighten: 0.12, name: 'HairStrands' },
	brows: { melanin: 0.9, tipLighten: 0.04, name: 'BrowStrands' },
	lashes: { melanin: 0.97, tipLighten: 0.02, name: 'LashStrands' },
	beard: { melanin: 0.85, tipLighten: 0.08, name: 'BeardStrands' },
	mustache: { melanin: 0.85, tipLighten: 0.08, name: 'MustacheStrands' }
};

/**
 * One groom layer on the current character. The default instance is the scalp hair; it owns the
 * facial layers `brows`, `lashes`, `beard` and `mustache`, whose roots follow the face's blendshapes.
 */
export class HairStrands {

	constructor( viewer, { kind = 'hair', params = hairParams } = {} ) {

		this.viewer = viewer;
		this.kind = kind;
		this.params = params;
		this.catalog = []; // { url, name, fileName, header? }
		this.packGrooms = []; // the current character file's own grooms (setPackGrooms)
		this.enabled = true;
		this.renderHidden = false; // render-mode override (the 'standard' comparison): cards, no strands
		this.density = 1;
		const facial = kind !== 'hair';
		const defaults = LAYER_DEFAULTS[ kind ];
		this.melanin = defaults.melanin; // the default colours sit at these melanin values, redness 0
		this.redness = 0;
		this.tipLighten = defaults.tipLighten;
		this.followMorphs = facial; // roots follow the head mesh blendshapes
		// Coverage-preserving LOD (see update). Scalp hair: lodBias 1.5 keeps each drawn strand at
		// ~2/3 coverage. Facial hair is finer and sparser: lodBias 8 only starts thinning it once a
		// strand would cover less than ~1/8 of a pixel (beard: all strands up close, ~90 % at 1 m in a
		// 768 px tall view), where it would otherwise drop to a few % of a pixel and sparkle when
		// zoomed out (TRAA can't settle such rare samples).
		this.lod = true;
		this.lodFloor = facial ? 0.15 : 0.08; // never fewer than this fraction of the strands
		this.lodBias = facial ? 8 : 1.5; // > 1 keeps more (finer) strands than the pure coverage match
		this.current = null; // catalog entry
		this.mesh = null;
		this.hair = null;
		this.drawn = 0;
		this._bind = null;
		this._face = null;
		this._deform = null;
		// simulation guides debug view (scripts/lib/hairguides.mjs), drawn over the finished frame
		this.showGuides = false;
		this._guideView = null;
		// strands follow their simulation guides (HairGuides; scalp grooms with guides, WebGPU).
		// Off: the groom is rigid to the head bone and the shader reads no guides.
		this.simulation = false;
		this._guides = null;
		// where the strands are moved: 'compute' (a pass writes deformed points once per pose) or
		// 'vertex' (every pass deforms in its vertex shader); see HairGuides
		this.guideRoute = 'compute';
		// the guides move on their own (HairSim; needs `simulation` and the compute route)
		this.simulate = false;
		this.simParams = facial ? null : { ...SIM_DEFAULTS }; // scalp hair only
		this._sim = null;
		this.brows = facial ? null : new HairStrands( viewer, { kind: 'brows', params: browParams } );
		this.lashes = facial ? null : new HairStrands( viewer, { kind: 'lashes', params: lashStrandParams } );
		this.beard = facial ? null : new HairStrands( viewer, { kind: 'beard', params: beardParams } );
		this.mustache = facial ? null : new HairStrands( viewer, { kind: 'mustache', params: mustacheParams } );
		this.facialLayers = facial ? [] : [ this.brows, this.lashes, this.beard, this.mustache ];
		if ( facial ) this.setMelanin( this.melanin, this.redness );

	}

	setCatalog( entries ) {

		this.catalog = entries;
		for ( const layer of this.facialLayers ) layer.setCatalog( entries );

	}

	/**
	 * The grooms a character file carries (CharacterPack.js, its Hair/ files as { name, file }), or
	 * none: the character wears them whatever their target, ahead of the /Hair catalog's.
	 */
	async setPackGrooms( files ) {

		this.packGrooms = await Promise.all( ( files ?? [] ).map( async ( { name, file } ) => ( {
			url: `pack:${name}`, // the key the panel and the settings pick by
			fileName: name,
			name: name.replace( /\.hair$/i, '' ).replace( /[_-]+/g, ' ' ),
			file,
			header: readHairHeader( await file.slice( 0, 512 ).arrayBuffer() )
		} ) ) );
		for ( const layer of this.facialLayers ) layer.packGrooms = this.packGrooms;

	}

	/** Whole file, not kept (reloading the same groom is served from the HTTP cache). */
	async _fetch( entry ) {

		if ( entry.file ) return entry.file.arrayBuffer();
		const r = await fetch( entry.url );
		if ( ! r.ok ) throw new Error( `${entry.fileName}: HTTP ${r.status}` );
		return r.arrayBuffer();

	}

	async _fetchHeaders() {

		await Promise.all( this.catalog.map( async ( e ) => {

			try {

				e.header ??= await fetchHeader( e );

			} catch ( err ) {

				console.warn( err );

			}

		} ) );

	}

	/**
	 * Grooms of this layer's kind usable on the current model (matching target, or no target), the
	 * character file's own first. A "<target> Head" model (a head-only cut, scripts/strip-glb.mjs)
	 * wears its target's grooms.
	 */
	available() {

		const model = norm( this.modelName );
		const fits = ( target ) => norm( target ) === model || norm( target ) + 'head' === model;
		const own = this.packGrooms.filter( ( e ) => kindOf( e.name ) === this.kind );
		const library = this.catalog.filter( ( e ) => e.header && kindOf( e.name ) === this.kind && ( ! e.header.target || fits( e.header.target ) ) );
		return [ ...own, ...library.filter( ( e ) => ! own.some( ( o ) => o.fileName === e.fileName ) ) ];

	}

	/**
	 * Called right after a character finished loading, while it is still in its bind pose:
	 * records the head bone's (and for facial grooms the head mesh's) bind transform, then loads
	 * the best matching groom.
	 */
	async bindCharacter( character, modelName ) {

		const facialReady = Promise.all( this.facialLayers.map( ( layer ) => layer.bindCharacter( character, modelName ) ) );
		this.detach();
		this.modelName = modelName;
		// the character's own card version of this groom (e.g. MetaHuman "HairBlind" / "HairClip"
		// card meshes): hidden while the strands replace it
		this.cards = [];
		character.root.traverse( ( o ) => {

			if ( ! o.isMesh ) return;
			const names = `${o.name} ${o.parent?.name ?? ''} ${o.material?.name ?? ''}`;
			if ( this.kind === 'brows' ) {

				if ( /brow/i.test( names ) ) this.cards.push( o );
				return;

			}

			if ( this.kind === 'lashes' ) {

				if ( /lash/i.test( names ) ) this.cards.push( o );
				return;

			}

			if ( this.kind === 'beard' || this.kind === 'mustache' ) {

				if ( ( this.kind === 'beard' ? BEARD : MUSTACHE ).test( names ) ) this.cards.push( o );
				return;

			}

			if ( /lash|brow|fuzz|peach/i.test( names ) || BEARD.test( names ) || MUSTACHE.test( names ) ) return;
			if ( /(^|[^a-z])hair/i.test( `${o.name} ${o.parent?.name ?? ''}` ) || o.userData.role === 'hairCard' ) this.cards.push( o );

		} );

		this._bind = null;
		this._face = null;
		const head = character.bones.head;
		if ( head ) {

			const root = character.root;
			root.updateMatrixWorld( true );
			// file meters -> model units -> world (bind) -> head bone local
			const fileToRoot = new THREE.Matrix4().makeScale( 1 / character.unitScale, 1 / character.unitScale, 1 / character.unitScale );
			const offset = head.matrixWorld.clone().invert().multiply( root.matrixWorld ).multiply( fileToRoot );
			this._bind = { head, offset, root, fileToRoot };

			// facial grooms: the morphing head mesh and its bind transform into file space
			if ( this.kind !== 'hair' ) {

				let face = null;
				character.root.traverse( ( o ) => {

					if ( o.isMesh && o.userData.role === 'skin' && o.geometry.morphAttributes.position?.length && o.morphTargetInfluences ) {

						if ( ! face || o.geometry.attributes.position.count > face.geometry.attributes.position.count ) face = o;

					}

				} );
				if ( face ) {

					const fileFromMesh = fileToRoot.clone().invert().multiply( root.matrixWorld.clone().invert() ).multiply( face.matrixWorld );
					this._face = { mesh: face, fileFromMesh };

				}

			}

			await this._fetchHeaders();
			const list = this.available();
			// prefer an authored groom over the procedural test groom
			const pick = list.find( ( e ) => e.url === this.current?.url ) ?? list.find( ( e ) => ! /procedural/i.test( e.name ) ) ?? list[ 0 ];
			if ( pick ) await this.load( pick );

		}

		await facialReady;

	}

	async load( entry ) {

		const buf = await this._fetch( entry );
		const hair = parseHair( buf );
		const qs = hair.max.map( ( v, k ) => v - hair.min[ k ] );
		const rootOf = ( s, k ) => hair.min[ k ] + hair.positions[ s * hair.points * 3 + k ] / 65535 * qs[ k ];
		// groom centre for the volume normal: the roots' centroid, moved towards the skull centre
		// (down for scalp hair, back into the head for facial hair)
		const c = [ 0, 0, 0 ];
		for ( let s = 0; s < hair.count; s ++ ) for ( let k = 0; k < 3; k ++ ) c[ k ] += rootOf( s, k ) / hair.count;
		if ( this.kind !== 'hair' ) c[ 2 ] -= 0.06;
		else c[ 1 ] -= 0.04;
		hair.centre = c;

		this.detach();
		const deform = this.followMorphs && this._face ? this._bindToFace( hair, rootOf ) : null;
		const useStorage = this.viewer.renderer?.backend?.isWebGPUBackend === true;
		const { geometry, buffers } = buildGeometry( hair, useStorage );
		const facial = this.kind !== 'hair';
		const guideData = decodeGuides( hair, qs );
		const guides = ! facial && this.simulation && guideData && buffers ? new HairGuides( guideData ) : null;
		// compute route: the passes draw the deformed copies, dequantised in a grown bbox
		let drawHair = hair, drawBuffers = buffers, vertexGuides = guides;
		if ( guides && this.guideRoute === 'compute' ) {

			const { min, max } = guides.buildDeformPass( buffers, hair );
			drawHair = { ...hair, min, max };
			drawBuffers = guides.deformed;
			vertexGuides = null;

		}

		const drawSize = drawHair.max.map( ( v, k ) => v - drawHair.min[ k ] );
		// body capsules + head field for the solver, fitted from this character and groom
		const simulate = guides && this.simulate && drawBuffers !== buffers;
		const colliders = simulate && this._bind ? fitColliders( this.viewer.character, this._bind, guideData ) : null;
		const sim = simulate ? new HairSim( guides, colliders ) : null;
		if ( sim ) sim.params = this.simParams;
		const material = new HairMaterial( drawHair, this.params, deform?.texture ?? null, drawBuffers, facial ? 'blend' : 'hash', vertexGuides );
		material.setView( this.renderMode );
		const mesh = new THREE.Mesh( geometry, material );
		if ( facial ) {

			// the pre-pass stand-in (see HairMaterial): a child, so it shares the transform,
			// visibility and geometry (LOD draw range)
			const prePass = new THREE.Mesh( geometry, new HairMaterial( hair, this.params, deform?.texture ?? null, buffers, 'prepass' ) );
			prePass.name = LAYER_DEFAULTS[ this.kind ].name + 'PrePass';
			prePass.frustumCulled = true;
			mesh.add( prePass );

		}

		if ( buffers ) freeAfterUpload( mesh, drawBuffers === buffers ? [ buffers.pos, buffers.tan ] : [ buffers.pos, buffers.tan, drawBuffers.pos, drawBuffers.tan ] );
		this._buffers = buffers;
		mesh.name = LAYER_DEFAULTS[ this.kind ].name;
		mesh.castShadow = true;
		mesh.receiveShadow = true;
		mesh.frustumCulled = true;
		mesh.matrixAutoUpdate = false;
		const dequantise = new THREE.Matrix4().makeScale( ...drawSize ).setPosition( ...drawHair.min );
		mesh.matrix.copy( this._bind ? this._bind.offset : new THREE.Matrix4() ).multiply( dequantise );
		if ( this._bind ) {

			this._bind.head.add( mesh );

		}

		mesh.visible = this.enabled && ! this.renderHidden;
		mesh.updateMatrixWorld( true );
		this.mesh = mesh;
		// keep only what LOD / stats / deformation / simulation need: the file payload is released
		this.hair = { count: hair.count, points: hair.points, min: hair.min, max: hair.max, maxWidth: hair.maxWidth, target: hair.target, centre: hair.centre, guides: guideData };
		this._deform = deform;
		this._guides = guides;
		this._sim = sim;
		this._colliders = colliders?.capsules ?? null;
		this._headField = colliders?.sdf ?? null;
		this._colliderEnds = Array.from( { length: MAX_COLLIDERS * 2 }, () => new THREE.Vector4() );
		if ( this.showGuides ) this._buildGuideView();
		this._syncCards();
		this.current = entry;
		this.drawn = hair.count;
		this.viewer.emit?.( 'hair', this.stats );

	}

	/**
	 * Binds every strand root to the closest head-mesh triangle (barycentric) and creates the
	 * deformation texture the material reads (3 RGBA32F texels per strand: offset, rotation,
	 * rest root, all in file meters).
	 */
	_bindToFace( hair, rootOf ) {

		const { mesh, fileFromMesh } = this._face;
		const g = mesh.geometry;
		const pos = g.attributes.position;
		const index = g.index;
		const n = pos.count;

		// rest vertices in file meters
		const rest = new Float32Array( n * 3 );
		const v = new THREE.Vector3();
		for ( let i = 0; i < n; i ++ ) v.fromBufferAttribute( pos, i ).applyMatrix4( fileFromMesh ).toArray( rest, i * 3 );

		// candidate triangles: the ones near the groom's roots
		const box = new THREE.Box3();
		for ( let s = 0; s < hair.count; s ++ ) box.expandByPoint( v.set( rootOf( s, 0 ), rootOf( s, 1 ), rootOf( s, 2 ) ) );
		box.expandByScalar( 0.01 );
		const triCount = index ? index.count / 3 : n / 3;
		const vi = ( t, k ) => index ? index.getX( t * 3 + k ) : t * 3 + k;
		const tri = new THREE.Triangle();
		const setTri = ( t ) => {

			tri.a.fromArray( rest, vi( t, 0 ) * 3 );
			tri.b.fromArray( rest, vi( t, 1 ) * 3 );
			tri.c.fromArray( rest, vi( t, 2 ) * 3 );

		};

		// spatial grid (5 mm cells) of the candidate triangles, by their bounds
		const CELL = 0.005;
		const cell = ( x ) => Math.floor( x / CELL );
		const grid = new Map();
		const triBox = new THREE.Box3();
		for ( let t = 0; t < triCount; t ++ ) {

			setTri( t );
			if ( ! box.containsPoint( tri.a ) && ! box.containsPoint( tri.b ) && ! box.containsPoint( tri.c ) ) continue;
			triBox.setFromPoints( [ tri.a, tri.b, tri.c ] );
			for ( let x = cell( triBox.min.x ); x <= cell( triBox.max.x ); x ++ )
				for ( let y = cell( triBox.min.y ); y <= cell( triBox.max.y ); y ++ )
					for ( let z = cell( triBox.min.z ); z <= cell( triBox.max.z ); z ++ ) {

						const key = `${x},${y},${z}`;
						if ( ! grid.has( key ) ) grid.set( key, [] );
						grid.get( key ).push( t );

					}

		}

		// triangles in the cells within `rings` of a point (deduplicated)
		const seen = new Set();
		const nearby = ( p, rings ) => {

			seen.clear();
			const cx = cell( p.x ), cy = cell( p.y ), cz = cell( p.z );
			for ( let x = cx - rings; x <= cx + rings; x ++ ) for ( let y = cy - rings; y <= cy + rings; y ++ ) for ( let z = cz - rings; z <= cz + rings; z ++ ) {

				for ( const t of grid.get( `${x},${y},${z}` ) ?? [] ) seen.add( t );

			}

			return seen;

		};

		const allTris = [ ...new Set( [ ...grid.values() ].flat() ) ];
		const closest = new THREE.Vector3(), bary = new THREE.Vector3(), r = new THREE.Vector3();
		const binding = new Int32Array( hair.count * 3 );
		const weights = new Float32Array( hair.count * 3 );
		let distSum = 0;
		for ( let s = 0; s < hair.count; s ++ ) {

			r.set( rootOf( s, 0 ), rootOf( s, 1 ), rootOf( s, 2 ) );
			let best = - 1, bestD = Infinity;
			const test = ( candidates ) => {

				for ( const t of candidates ) {

					setTri( t );
					const d = tri.closestPointToPoint( r, closest ).distanceToSquared( r );
					if ( d < bestD ) {

						bestD = d;
						best = t;

					}

				}

			};

			// a hit within one cell is exact for any triangle overlapping the 3x3x3 block
			test( nearby( r, 1 ) );
			if ( best < 0 || Math.sqrt( bestD ) > CELL ) test( allTris );

			setTri( best );
			tri.getBarycoord( tri.closestPointToPoint( r, closest ), bary );
			for ( let k = 0; k < 3; k ++ ) binding[ s * 3 + k ] = vi( best, k );
			bary.toArray( weights, s * 3 );
			distSum += Math.sqrt( bestD );

		}

		const W = 1024;
		const H = Math.ceil( hair.count * 3 / W );
		const data = new Float32Array( W * H * 4 );
		for ( let s = 0; s < hair.count; s ++ ) {

			data[ ( s * 3 + 1 ) * 4 + 3 ] = 1; // identity rotation
			data.set( [ rootOf( s, 0 ), rootOf( s, 1 ), rootOf( s, 2 ), 0 ], ( s * 3 + 2 ) * 4 );

		}

		const texture = new THREE.DataTexture( data, W, H, THREE.RGBAFormat, THREE.FloatType );
		texture.needsUpdate = true;
		const vertices = [ ...new Set( binding ) ];
		console.info( `[hair] ${hair.count} ${this.kind} roots bound to ${vertices.length} head vertices (mean root distance ${( distSum / hair.count * 1000 ).toFixed( 2 )} mm)` );
		return { texture, data, binding, weights, rest, vertices, deformed: new Float32Array( n * 3 ), lastInfluences: null, meanDistance: distSum / hair.count };

	}

	/** Re-evaluates the bound vertices' blendshape deformation when the morph weights change. */
	_updateDeform() {

		const d = this._deform;
		const face = this._face?.mesh;
		if ( ! d || ! face ) return;
		const infl = face.morphTargetInfluences;
		if ( d.lastInfluences && d.lastInfluences.every( ( w, i ) => w === infl[ i ] ) ) return;
		d.lastInfluences = Float32Array.from( infl );

		const g = face.geometry;
		const targets = g.morphAttributes.position;
		const relative = g.morphTargetsRelative;
		const base = g.attributes.position;
		const active = [];
		for ( let k = 0; k < infl.length; k ++ ) if ( Math.abs( infl[ k ] ) > 1e-4 ) active.push( k );
		const m = this._face.fileFromMesh.elements;
		for ( const vtx of d.vertices ) {

			let x = 0, y = 0, z = 0;
			for ( const k of active ) {

				const w = infl[ k ], tg = targets[ k ];
				// glTF targets are relative; absolute ones are weighted against the base shape
				x += w * ( tg.getX( vtx ) - ( relative ? 0 : base.getX( vtx ) ) );
				y += w * ( tg.getY( vtx ) - ( relative ? 0 : base.getY( vtx ) ) );
				z += w * ( tg.getZ( vtx ) - ( relative ? 0 : base.getZ( vtx ) ) );

			}

			// mesh-space delta -> file space (linear part of fileFromMesh)
			const o = vtx * 3;
			d.deformed[ o ] = d.rest[ o ] + m[ 0 ] * x + m[ 4 ] * y + m[ 8 ] * z;
			d.deformed[ o + 1 ] = d.rest[ o + 1 ] + m[ 1 ] * x + m[ 5 ] * y + m[ 9 ] * z;
			d.deformed[ o + 2 ] = d.rest[ o + 2 ] + m[ 2 ] * x + m[ 6 ] * y + m[ 10 ] * z;

		}

		// per strand: offset of the bound surface point + rotation of its triangle's frame
		const count = this.hair.count;
		for ( let s = 0; s < count; s ++ ) {

			let ox = 0, oy = 0, oz = 0;
			for ( let k = 0; k < 3; k ++ ) {

				const vtx = d.binding[ s * 3 + k ], w = d.weights[ s * 3 + k ];
				_p0[ k ].fromArray( d.rest, vtx * 3 );
				_p1[ k ].fromArray( d.deformed, vtx * 3 );
				ox += w * ( _p1[ k ].x - _p0[ k ].x );
				oy += w * ( _p1[ k ].y - _p0[ k ].y );
				oz += w * ( _p1[ k ].z - _p0[ k ].z );

			}

			triangleFrame( _p0, _f0 );
			triangleFrame( _p1, _f1 );
			_q.setFromRotationMatrix( _f1.multiply( _f0.transpose() ) );
			const o = s * 3 * 4;
			d.data[ o ] = ox; d.data[ o + 1 ] = oy; d.data[ o + 2 ] = oz;
			d.data[ o + 4 ] = _q.x; d.data[ o + 5 ] = _q.y; d.data[ o + 6 ] = _q.z; d.data[ o + 7 ] = _q.w;

		}

		d.texture.needsUpdate = true;

	}

	detach() {

		if ( ! this.mesh ) return;
		this.mesh.removeFromParent();
		this.mesh.geometry.dispose();
		this.mesh.material.dispose();
		for ( const child of this.mesh.children ) child.material.dispose(); // pre-pass stand-in
		// the storage buffers belong to no geometry, so geometry.dispose() doesn't free them: every
		// groom switch kept its GPU copy (15–30 MB each) for the rest of the session
		const attributes = this.viewer.renderer?._attributes;
		if ( this._buffers && attributes ) for ( const a of Object.values( this._buffers ) ) attributes.delete( a );
		this._buffers = null;
		this._deform?.texture.dispose();
		this._deform = null;
		this._sim?.dispose( this.viewer.renderer );
		this._sim = null;
		this._guides?.dispose( this.viewer.renderer );
		this._guides = null;
		this._disposeGuideView();
		this.mesh = null;
		this.hair = null;
		this._syncCards();

	}

	/**
	 * One solver step: the head's transform from the groom's file space into the character's
	 * space (meters, the turntable / root motion taken out), refreshed now (the render would only
	 * update the bones after this), and world down in that space.
	 */
	_stepSim( renderer, dt ) {

		const { head, offset, root, fileToRoot } = this._bind;
		head.updateWorldMatrix( true, false );
		_simSpace.multiplyMatrices( root.matrixWorld, fileToRoot );
		_simSpaceInv.copy( _simSpace ).invert();
		_headT.multiplyMatrices( _simSpaceInv, head.matrixWorld ).multiply( offset );
		_down.set( 0, - 1, 0 ).transformDirection( _simSpaceInv );
		// world down in the groom's file space at the bind pose (file space = sim space there)
		if ( ! this._bind.groomDown ) this._bind.groomDown = _down.clone();
		const P = this._sim.params;
		colliderUniforms( this._colliders ?? [], _simSpaceInv, P.thickness, P.collision, this._colliderEnds );
		if ( this._sim.step( renderer, dt, _headT, _down, this._bind.groomDown, this._colliderEnds ) ) this._guides.markSimulated();

	}

	/** The guides move on their own: gravity, head motion (rebuilds the groom; implies following them). */
	async setSimulate( v ) {

		this.simulate = v;
		if ( v ) this.simulation = true;
		if ( this.current ) await this.load( this.current );

	}

	/** Restarts the solver from the groomed shape. */
	resetSim() {

		this._sim?.reset();

	}

	/** Strands follow their simulation guides (rebuilds the groom). */
	async setSimulation( v ) {

		this.simulation = v;
		if ( ! v ) this.simulate = false;
		if ( this.current ) await this.load( this.current );

	}

	/**
	 * Debug pose for the guide-following test: bends the guides rigidly about their roots
	 * (HairGuides.bend); 0 = the groomed shape. Needs simulation on.
	 */
	bendGuides( degrees, options ) {

		if ( ! this._guides || this._sim ) return; // the solver owns the pose
		if ( degrees === 0 && ! options ) this._guides.reset();
		else this._guides.bend( degrees, options );

	}

	/** Shows the simulation guides as coloured lines over the frame (grooms that have guides). */
	setShowGuides( v ) {

		this.showGuides = v;
		if ( v && this.hair?.guides && ! this._guideView ) this._buildGuideView();
		if ( ! v ) this._disposeGuideView();

	}

	_buildGuideView() {

		const g = this.hair?.guides;
		if ( ! g || ! this._bind ) return;
		const { count: G, points: GP } = g;
		const segs = G * ( GP - 1 );
		const pos = new Float32Array( segs * 6 ), col = new Float32Array( segs * 6 );
		const c = new THREE.Color();
		let o = 0;
		for ( let k = 0; k < G; k ++ ) {

			// distinct, bright colour per guide (golden-angle hues), darker at the root
			const hue = ( k * 0.618034 ) % 1;
			for ( let i = 0; i < GP - 1; i ++ ) for ( let e = 0; e < 2; e ++, o += 3 ) {

				c.setHSL( hue, 0.9, 0.35 + 0.3 * ( i + e ) / ( GP - 1 ) );
				col.set( [ c.r, c.g, c.b ], o );

			}

		}

		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		geometry.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) );
		const lines = new THREE.LineSegments( geometry, new THREE.LineBasicMaterial( { vertexColors: true, toneMapped: false, depthTest: false, transparent: true, opacity: 0.9 } ) );
		lines.name = 'HairGuides';
		lines.matrixAutoUpdate = false;
		lines.matrixWorldAutoUpdate = false;
		lines.frustumCulled = false;
		// solver capsules (HairColliders.js), in the solver's space
		const colliderGeometry = new THREE.BufferGeometry();
		colliderGeometry.setAttribute( 'position', new THREE.BufferAttribute( new Float32Array( MAX_COLLIDERS * 296 * 3 ), 3 ).setUsage( THREE.DynamicDrawUsage ) );
		const colliders = new THREE.LineSegments( colliderGeometry, new THREE.LineBasicMaterial( { color: 0x40e0ff, toneMapped: false, depthTest: false, transparent: true, opacity: 0.5 } ) );
		colliders.name = 'HairColliders';
		colliders.matrixAutoUpdate = false;
		colliders.matrixWorldAutoUpdate = false;
		colliders.frustumCulled = false;
		const scene = new THREE.Scene();
		scene.add( lines, colliders );
		this._guideView = { scene, lines, colliders, version: - 1 };
		this._syncGuideView();

	}

	/**
	 * Guide view positions: the current (simulated / bent) pose, else the rest pose. The solver's
	 * pose lives on the GPU: read back, one read at a time (a frame or two behind; debug only).
	 */
	_syncGuideView( renderer ) {

		const view = this._guideView, g = this.hair?.guides;
		if ( ! view || ! g ) return;
		const version = this._guides?.version ?? 0;
		if ( view.version === version ) return;
		if ( this._sim && renderer ) {

			if ( view.reading ) return;
			view.reading = true;
			const guides = this._guides;
			renderer.getArrayBufferAsync( guides.current ).then( ( buffer ) => {

				view.reading = false;
				if ( this._guideView !== view || this._guides !== guides ) return;
				view.version = version;
				this._writeGuideView( new Float32Array( buffer ), 4 );

			} );
			return;

		}

		view.version = version;
		this._writeGuideView( this._guides ? this._guides.current.array : g.positions, this._guides ? 4 : 3 );

	}

	_writeGuideView( src, stride ) {

		const view = this._guideView, GP = this.hair.guides.points;
		const attr = view.lines.geometry.attributes.position;
		const pos = attr.array;
		let o = 0;
		for ( let k = 0; k < this.hair.guides.count; k ++ ) for ( let i = 0; i < GP - 1; i ++ ) for ( let e = 0; e < 2; e ++, o += 3 ) {

			const p = ( k * GP + i + e ) * stride;
			pos[ o ] = src[ p ]; pos[ o + 1 ] = src[ p + 1 ]; pos[ o + 2 ] = src[ p + 2 ];

		}

		attr.needsUpdate = true;

	}

	_disposeGuideView() {

		if ( ! this._guideView ) return;
		this._guideView.lines.geometry.dispose();
		this._guideView.lines.material.dispose();
		this._guideView.colliders.geometry.dispose();
		this._guideView.colliders.material.dispose();
		this._guideView = null;

	}

	/**
	 * Draws the guide view straight onto the finished frame (after post-processing, like the light
	 * gizmo), following the head bone.
	 */
	renderOverlay( camera, renderer ) {

		const view = this._guideView;
		if ( ! view || ! this.mesh?.visible ) return;
		this._syncGuideView( renderer );
		view.lines.matrixWorld.multiplyMatrices( this._bind.head.matrixWorld, this._bind.offset );
		// capsules as the solver last saw them
		const showColliders = !! this._sim && this._sim.params.collision && this._colliders?.length;
		view.colliders.visible = showColliders;
		if ( showColliders ) {

			const lines = colliderLines( this._colliderEnds, MAX_COLLIDERS ), attr = view.colliders.geometry.attributes.position;
			attr.array.set( lines.subarray( 0, attr.array.length ) );
			attr.needsUpdate = true;
			view.colliders.geometry.setDrawRange( 0, Math.min( lines.length, attr.array.length ) / 3 );
			view.colliders.matrixWorld.multiplyMatrices( this._bind.root.matrixWorld, this._bind.fileToRoot );

		}

		const { autoClear, toneMapping, outputColorSpace } = renderer;
		renderer.autoClear = false;
		renderer.toneMapping = THREE.NoToneMapping;
		renderer.outputColorSpace = THREE.ColorManagement.workingColorSpace;
		renderer.render( view.scene, camera );
		Object.assign( renderer, { autoClear, toneMapping, outputColorSpace } );

	}

	/** Card version of the groom is visible exactly when no strand groom is shown. */
	_syncCards() {

		const strands = !! this.mesh && this.enabled && ! this.renderHidden;
		for ( const o of this.cards ?? [] ) o.visible = ! strands;

	}

	setEnabled( v ) {

		this.enabled = v;
		if ( this.mesh ) this.mesh.visible = v && ! this.renderHidden;
		this._syncCards();

	}

	/**
	 * Hides the strands (this layer and the facial ones) and shows the model's own cards, without
	 * touching `enabled` (saved with the settings). Used by the 'standard' render mode.
	 */
	setRenderHidden( v ) {

		this.renderHidden = v;
		if ( this.mesh ) this.mesh.visible = this.enabled && ! v;
		this._syncCards();
		for ( const layer of this.facialLayers ) layer.setRenderHidden( v );

	}

	/** The viewer's render mode: the analysis views (normals, albedo, clay) apply to the strands too. */
	setRenderMode( mode ) {

		this.renderMode = mode;
		this.mesh?.material.setView( mode );
		for ( const layer of this.facialLayers ) layer.setRenderMode( mode );

	}

	/** Facial grooms: follow the blendshapes (rebuilds the groom). */
	async setFollowMorphs( v ) {

		this.followMorphs = v;
		if ( this.current ) await this.load( this.current );

	}

	/**
	 * Sets root and tip colour from melanin / redness (tips a little lighter: less melanin,
	 * like sun-bleached ends). `tipLighten` is in melanin units.
	 */
	setMelanin( melanin, redness, tipLighten = this.tipLighten ) {

		this.melanin = melanin;
		this.redness = redness;
		melaninColor( melanin, redness, this.params.color.value );
		melaninColor( melanin - tipLighten, redness, this.params.tipColor.value );

	}

	setTipColor( hex ) {

		this.params.tipColor.value.set( hex );

	}

	setColor( hex ) {

		this.params.color.value.set( hex );

	}

	get stats() {

		const h = this.hair;
		return h ? { name: this.current?.name, strands: h.count, points: h.points, drawn: this.drawn, segments: this.drawn * ( h.points - 1 ), guides: h.guides?.count ?? 0 } : null;

	}

	/** Per-frame: main-camera uniforms, strand LOD, facial deformation, simulation and guide frames. */
	update( camera, renderer, frameDt = 0 ) {

		for ( const layer of this.facialLayers ) layer.update( camera, renderer );
		const h = renderer.getDrawingBufferSize( _size ).y || 1;
		const pixelSize = 2 * Math.tan( camera.fov * Math.PI / 360 ) / h; // world size of a pixel at 1 m
		frameParams.pixelSize.value = pixelSize;
		camera.getWorldPosition( frameParams.eye.value );
		if ( ! this.mesh || ! this.mesh.visible ) return;
		this._updateDeform();

		// Coverage-preserving LOD: a strand thinner than the minimum ribbon width is drawn at that
		// width with partial coverage, so its fragment cost is fixed. Drawing fewer strands, each
		// proportionally wider, keeps the total coverage (N * width) while cutting overdraw, until
		// the widened strands reach the minimum width. Farther away = thinner on screen = fewer strands.
		let fraction = 1;
		if ( this.lod ) {

			const dist = this.mesh.getWorldPosition( _v ).distanceTo( frameParams.eye.value );
			const strandPixels = this.hair.maxWidth * 0.6 * this.params.widthScale.value / ( Math.max( dist, 0.05 ) * pixelSize );
			fraction = Math.min( 1, Math.max( this.lodFloor, this.lodBias * strandPixels / this.params.minPixels.value ) );

		}

		// ease the LOD (idle sway / zoom would otherwise move the cut-off every frame)
		const now = this.viewer.now?.() ?? performance.now(); // a recording's own clock
		const dt = this._lodTime ? Math.min( 0.25, ( now - this._lodTime ) / 1000 ) : 1;
		this._lodTime = now;
		if ( ! Number.isFinite( fraction ) ) fraction = 1; // e.g. a camera with no valid position yet
		if ( ! Number.isFinite( this._lodFraction ) ) this._lodFraction = fraction;
		this._lodFraction += ( fraction - this._lodFraction ) * ( 1 - Math.exp( - dt * 4 ) );
		fraction = this._lodFraction;

		const hair = this.hair;
		const count = hair.count * Math.min( 1, fraction * this.density );
		const fade = count < hair.count ? Math.max( 1, count * 0.08 ) : 1;
		this.drawn = Math.min( hair.count, Math.max( 1, Math.ceil( count ) ) );
		this.params.lodCount.value = count < hair.count ? count : 1e9;
		this.params.lodFade.value = fade;
		const g = this.mesh.geometry;
		if ( g.isInstancedBufferGeometry ) g.instanceCount = this.drawn;
		else g.setDrawRange( 0, this.drawn * ( hair.points - 1 ) * 6 );
		// fewer strands: wider strands keep the same total coverage (only LOD, not the density control);
		// the fade band only counts half
		const effective = count < hair.count ? Math.max( 1, count - fade / 2 ) / ( hair.count * this.density ) : fraction;
		this.params.lodWidth.value = 1 / Math.max( effective, this.lodFloor * 0.5 );

		if ( this._sim ) this._stepSim( renderer, frameDt );
		// guide frames, and on the compute route the drawn strands' deformed points
		this._guides?.update( renderer, this.drawn );

	}

}

/**
 * Drops the CPU copies of storage buffers once the GPU has them (WebGPU doesn't call
 * BufferAttribute.onUploadCallback). Waits a few renders so every pass has bound them; the
 * attribute keeps its type and count (pipelines created later only need those).
 */
function freeAfterUpload( mesh, attributes ) {

	let renders = 0;
	mesh.onAfterRender = () => {

		if ( ++ renders < 4 ) return;
		mesh.onAfterRender = () => {};
		for ( const a of attributes ) a.array = new a.array.constructor( 0 );

	};

}

/** Orthonormal frame of a triangle (edge a->b, normal) as a rotation matrix. */
function triangleFrame( p, out ) {

	const x = _t0.subVectors( p[ 1 ], p[ 0 ] ).normalize();
	const z = _t1.subVectors( p[ 2 ], p[ 0 ] ).cross( x ).normalize();
	const y = _t2.crossVectors( z, x );
	return out.makeBasis( x, y, z );

}

const _t0 = new THREE.Vector3(), _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3();
const _p0 = [ new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3() ];
const _p1 = [ new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3() ];
const _f0 = new THREE.Matrix4(), _f1 = new THREE.Matrix4(), _q = new THREE.Quaternion();

const _size = new THREE.Vector2();
const _simSpace = new THREE.Matrix4(), _simSpaceInv = new THREE.Matrix4(), _headT = new THREE.Matrix4(), _down = new THREE.Vector3();
const _v = new THREE.Vector3();
