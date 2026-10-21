import * as THREE from 'three/webgpu';
import { LightingModel } from 'three/webgpu';
import {
	attribute, vertexIndex, uniform, varying, vec3, vec4, float, cross, mix, max, smoothstep, hash,
	modelWorldMatrix, modelWorldMatrixInverse, cameraViewMatrix, cameraPosition, positionViewDirection,
	diffuseColor, screenCoordinate, interleavedGradientNoise, BRDF_Lambert, mx_noise_float, textureLoad, ivec2
} from 'three/tsl';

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
 *   the bound vertices only and fed to the vertex shader through a small float texture.
 */

// per-frame, from the main camera; shared by every groom
const frameParams = {
	minPixels: uniform( 0.9 ), // minimum ribbon width on screen, in pixels
	pixelSize: uniform( 0.001 ), // world size of one pixel at 1 m
	eye: uniform( new THREE.Vector3() )
};

/** Look controls of one groom (each groom layer has its own set, shared with the UI). */
function groomParams( { color, tipColor, tipBlend, variation, shine } ) {

	return {
		color: uniform( new THREE.Color( color ) ), // root colour
		tipColor: uniform( new THREE.Color( tipColor ) ),
		tipBlend: uniform( tipBlend ), // where along the strand (0 root .. 1 tip) the root colour starts turning into the tip colour
		variation: uniform( variation ), // 0 = uniform colour
		widthScale: uniform( 1 ),
		shine: uniform( shine ),
		lodWidth: uniform( 1 ),
		...frameParams
	};

}

// scalp hair: melanin 0.8 (root) with slightly sun-bleached ends
export const hairParams = groomParams( { color: '#2c1d13', tipColor: '#47301f', tipBlend: 0.45, variation: 0.6, shine: 0.5 } );
// eyebrows: darker than the hair, nearly uniform along their short length, less shiny
export const browParams = groomParams( { color: '#1b120c', tipColor: '#24180f', tipBlend: 0.6, variation: 0.4, shine: 0.3 } );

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
	return { count, points, min, max, maxWidth, target, positions, rootUV, widths };

}

/** Header only (target model, counts) without touching the payload. */
export function peekHair( buffer ) {

	const { count, points, target, maxWidth } = parseHair( buffer );
	return { count, points, target, maxWidth };

}

function buildGeometry( hair ) {

	const { count, points: P, min, max, positions, widths } = hair;
	const size = max.map( ( v, c ) => v - min[ c ] );
	const verts = count * P * 2;
	const pos = new Uint16Array( verts * 4 );
	const tan = new Int8Array( verts * 4 );
	const index = new Uint32Array( count * ( P - 1 ) * 6 );

	const p = ( s, i, c ) => min[ c ] + positions[ ( s * P + i ) * 3 + c ] / 65535 * size[ c ];
	let ii = 0;
	for ( let s = 0; s < count; s ++ ) {

		const wq = Math.max( 1, Math.round( widths[ s ] / 65535 * 127 ) );
		for ( let i = 0; i < P; i ++ ) {

			const a = Math.max( 0, i - 1 ), b = Math.min( P - 1, i + 1 );
			let tx = p( s, b, 0 ) - p( s, a, 0 ), ty = p( s, b, 1 ) - p( s, a, 1 ), tz = p( s, b, 2 ) - p( s, a, 2 );
			const l = Math.hypot( tx, ty, tz ) || 1;
			tx /= l; ty /= l; tz /= l;
			const t = Math.round( i / ( P - 1 ) * 65535 );
			for ( let side = 0; side < 2; side ++ ) {

				const v = ( s * P + i ) * 2 + side;
				pos[ v * 4 ] = positions[ ( s * P + i ) * 3 ];
				pos[ v * 4 + 1 ] = positions[ ( s * P + i ) * 3 + 1 ];
				pos[ v * 4 + 2 ] = positions[ ( s * P + i ) * 3 + 2 ];
				pos[ v * 4 + 3 ] = t;
				tan[ v * 4 ] = Math.round( tx * 127 );
				tan[ v * 4 + 1 ] = Math.round( ty * 127 );
				tan[ v * 4 + 2 ] = Math.round( tz * 127 );
				tan[ v * 4 + 3 ] = side ? wq : - wq; // sign = ribbon side, magnitude = width

			}

			if ( i < P - 1 ) {

				const v0 = ( s * P + i ) * 2;
				index[ ii ++ ] = v0; index[ ii ++ ] = v0 + 1; index[ ii ++ ] = v0 + 2;
				index[ ii ++ ] = v0 + 1; index[ ii ++ ] = v0 + 3; index[ ii ++ ] = v0 + 2;

			}

		}

	}

	const g = new THREE.BufferGeometry();
	// 'position' is the quantised strand point (0..1 in the groom bbox, w = strand parameter);
	// the mesh matrix dequantises it. Keeping it as the real position attribute means the
	// velocity pass (positionPrevious) tracks the strand centreline for TRAA.
	g.setAttribute( 'position', new THREE.BufferAttribute( pos, 4, true ) );
	g.setAttribute( 'hairTan', new THREE.BufferAttribute( tan, 4, true ) );
	g.setIndex( new THREE.BufferAttribute( index, 1 ) );
	const margin = 0.01 / Math.min( ...size );
	g.boundingBox = new THREE.Box3( new THREE.Vector3( 0, 0, 0 ), new THREE.Vector3( 1, 1, 1 ) ).expandByScalar( margin );
	g.boundingSphere = g.boundingBox.getBoundingSphere( new THREE.Sphere() );
	return g;

}

// ---- shading -----------------------------------------------------------------------------

class HairLightingModel extends LightingModel {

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

		const expR = mix( 30, 320, shine );
		const expTRT = expR.mul( 0.35 );
		const R = lobe( float( - 0.08 ), expR ).mul( 0.025 );
		const sparkle = mix( 0.4, 1.6, rand );
		const TRT = lobe( float( 0.12 ), expTRT ).mul( 0.035 ).mul( sparkle );
		const visibility = N.dot( L ).add( 0.35 ).clamp();
		const spec = vec3( R ).add( albedo.sqrt().mul( TRT ) ).mul( shine.mul( 1.2 ).add( 0.2 ) );
		reflectedLight.directSpecular.addAssign( lightColor.mul( spec ).mul( visibility ) );

		// TT: light passing through the strand towards the eye (back-lit rim glow)
		const back = V.dot( L ).negate().clamp().pow( 8 ).mul( sinTL );
		reflectedLight.directDiffuse.addAssign( lightColor.mul( albedo.sqrt() ).mul( back ).mul( 0.6 ) );

	}

	indirect( builder ) {

		const { irradiance, radiance, ambientOcclusion, reflectedLight } = builder.context;
		const albedo = diffuseColor.rgb;
		reflectedLight.indirectDiffuse.addAssign( irradiance.mul( BRDF_Lambert( { diffuseColor: albedo } ) ) );
		reflectedLight.indirectSpecular.addAssign( radiance.mul( albedo.sqrt() ).mul( this.params.shine.mul( 0.08 ).add( 0.02 ) ) );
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
	 */
	constructor( hair, params, deform = null ) {

		super( { side: THREE.DoubleSide, roughness: 0.45, metalness: 0 } );
		this.isHairMaterial = true;
		this.params = params;
		this.alphaHash = true; // dithered coverage, resolved by TRAA (PostFX)
		this.transparent = false;

		const P = hair.points;
		const size = hair.max.map( ( v, c ) => v - hair.min[ c ] );
		const invSize = vec3( ...size.map( ( v ) => 1 / v ) );
		const centre = vec3( ...hair.centre.map( ( v, c ) => ( v - hair.min[ c ] ) / size[ c ] ) );

		const hp = attribute( 'position', 'vec4' );
		const ht = attribute( 'hairTan', 'vec4' );
		let p = hp.xyz; // local = quantised bbox space; modelWorldMatrix includes the dequantisation
		let tangentM = ht.xyz; // meters
		const side = ht.w.sign();
		const t = hp.w;
		const strandId = vertexIndex.div( 2 * P );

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

		const coverage = varying( width.div( drawWidth ).clamp( 0, 1 ), 'vHairCoverage' );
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

		// ---- albedo: two-tone (root -> tip along the strand) with natural variation
		const H = params;
		const v = H.variation;
		const rand2 = varying( hash( strandId.add( 7919 ) ), 'vHairRand2' );
		const rand3 = varying( hash( strandId.mul( 3 ).add( 17 ) ), 'vHairRand3' );
		// clump-scale patches (~2 cm) and slow changes along each strand, both from 3D noise
		const clump = varying( mx_noise_float( p.mul( 9 ) ), 'vHairClump' );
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

		// shadow map: same coverage, hashed in shadow-map space
		this.maskShadowNode = coverage.greaterThan( interleavedGradientNoise( screenCoordinate.xy ) );

	}

	setupLightingModel() {

		return new HairLightingModel( this.strand, this.params );

	}

}

// ---- groom manager -----------------------------------------------------------------------

const norm = ( s ) => String( s ?? '' ).toLowerCase().replace( /[^a-z0-9]/g, '' );

const FACIAL = /brow|lash|beard|mustache|moustache/i;

/**
 * One groom layer on the current character. The default instance is the scalp hair; it owns a
 * second layer (`brows`) for facial grooms whose roots follow the face's blendshapes.
 */
export class HairStrands {

	constructor( viewer, { kind = 'hair', params = hairParams } = {} ) {

		this.viewer = viewer;
		this.kind = kind;
		this.params = params;
		this.catalog = []; // { url, name, fileName, header? }
		this.enabled = true;
		this.density = 1;
		const brows = kind === 'brows';
		this.melanin = brows ? 0.9 : 0.8; // the default colours sit at these melanin values, redness 0
		this.redness = 0;
		this.tipLighten = brows ? 0.04 : 0.12;
		this.lod = ! brows; // tiny facial grooms look patchy when decimated
		this.followMorphs = brows; // roots follow the head mesh blendshapes
		this.lodFloor = 0.08; // never fewer than 8% of the strands
		this.lodBias = 1.5; // > 1 keeps more (finer) strands than the pure coverage match
		this.current = null; // catalog entry
		this.mesh = null;
		this.hair = null;
		this.drawn = 0;
		this._buffers = new Map();
		this._bind = null;
		this._face = null;
		this._deform = null;
		this.brows = brows ? null : new HairStrands( viewer, { kind: 'brows', params: browParams } );
		if ( brows ) this.setMelanin( this.melanin, this.redness );

	}

	setCatalog( entries ) {

		this.catalog = entries;
		this.brows?.setCatalog( entries );

	}

	async _fetch( entry ) {

		if ( ! this._buffers.has( entry.url ) ) {

			this._buffers.set( entry.url, fetch( entry.url ).then( ( r ) => {

				if ( ! r.ok ) throw new Error( `${entry.fileName}: HTTP ${r.status}` );
				return r.arrayBuffer();

			} ) );

		}

		const buf = await this._buffers.get( entry.url );
		entry.header ??= peekHair( buf );
		return buf;

	}

	/** Grooms of this layer's kind usable on the current model (matching target, or no target). */
	available() {

		const model = norm( this.modelName );
		const facial = this.kind === 'brows';
		return this.catalog.filter( ( e ) => e.header && FACIAL.test( e.name ) === facial && ( ! e.header.target || norm( e.header.target ) === model ) );

	}

	/**
	 * Called right after a character finished loading, while it is still in its bind pose:
	 * records the head bone's (and for facial grooms the head mesh's) bind transform, then loads
	 * the best matching groom.
	 */
	async bindCharacter( character, modelName ) {

		const browsReady = this.brows?.bindCharacter( character, modelName );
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

			if ( /lash|brow|beard|mustache|moustache|fuzz|peach/i.test( names ) ) return;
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
			this._bind = { head, offset };

			// facial grooms: the morphing head mesh and its bind transform into file space
			if ( this.kind === 'brows' ) {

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

			await Promise.all( this.catalog.map( ( e ) => this._fetch( e ).catch( ( err ) => console.warn( err ) ) ) );
			const list = this.available();
			// prefer an authored groom over the procedural test groom
			const pick = list.find( ( e ) => e.url === this.current?.url ) ?? list.find( ( e ) => ! /procedural/i.test( e.name ) ) ?? list[ 0 ];
			if ( pick ) await this.load( pick );

		}

		await browsReady;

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
		if ( this.kind === 'brows' ) c[ 2 ] -= 0.06;
		else c[ 1 ] -= 0.04;
		hair.centre = c;

		this.detach();
		const deform = this.followMorphs && this._face ? this._bindToFace( hair, rootOf ) : null;
		const geometry = buildGeometry( hair );
		const material = new HairMaterial( hair, this.params, deform?.texture ?? null );
		const mesh = new THREE.Mesh( geometry, material );
		mesh.name = this.kind === 'brows' ? 'BrowStrands' : 'HairStrands';
		mesh.castShadow = true;
		mesh.receiveShadow = true;
		mesh.frustumCulled = true;
		mesh.matrixAutoUpdate = false;
		const dequantise = new THREE.Matrix4().makeScale( ...qs ).setPosition( ...hair.min );
		mesh.matrix.copy( this._bind ? this._bind.offset : new THREE.Matrix4() ).multiply( dequantise );
		if ( this._bind ) {

			this._bind.head.add( mesh );

		}

		mesh.visible = this.enabled;
		mesh.updateMatrixWorld( true );
		this.mesh = mesh;
		this.hair = hair;
		this._deform = deform;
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

		const tris = [];
		for ( let t = 0; t < triCount; t ++ ) {

			setTri( t );
			if ( box.containsPoint( tri.a ) || box.containsPoint( tri.b ) || box.containsPoint( tri.c ) ) tris.push( t );

		}

		const closest = new THREE.Vector3(), bary = new THREE.Vector3(), r = new THREE.Vector3();
		const binding = new Int32Array( hair.count * 3 );
		const weights = new Float32Array( hair.count * 3 );
		let distSum = 0;
		for ( let s = 0; s < hair.count; s ++ ) {

			r.set( rootOf( s, 0 ), rootOf( s, 1 ), rootOf( s, 2 ) );
			let best = - 1, bestD = Infinity;
			for ( const t of tris ) {

				setTri( t );
				const d = tri.closestPointToPoint( r, closest ).distanceToSquared( r );
				if ( d < bestD ) {

					bestD = d;
					best = t;

				}

			}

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
		this._deform?.texture.dispose();
		this._deform = null;
		this.mesh = null;
		this.hair = null;
		this._syncCards();

	}

	/** Card version of the groom is visible exactly when no strand groom is shown. */
	_syncCards() {

		const strands = !! this.mesh && this.enabled;
		for ( const o of this.cards ?? [] ) o.visible = ! strands;

	}

	setEnabled( v ) {

		this.enabled = v;
		if ( this.mesh ) this.mesh.visible = v;
		this._syncCards();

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
		return h ? { name: this.current?.name, strands: h.count, points: h.points, drawn: this.drawn, segments: this.drawn * ( h.points - 1 ) } : null;

	}

	/** Per-frame: main-camera uniforms, strand LOD and facial deformation. */
	update( camera, renderer ) {

		this.brows?.update( camera, renderer );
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
			fraction = Math.min( 1, Math.max( this.lodFloor, this.lodBias * strandPixels / frameParams.minPixels.value ) );

		}

		const f = Math.min( 1, fraction * this.density );
		const hair = this.hair;
		this.drawn = Math.max( 1, Math.round( hair.count * f ) );
		this.mesh.geometry.setDrawRange( 0, this.drawn * ( hair.points - 1 ) * 6 );
		// fewer strands: wider strands keep the same total coverage (only LOD, not the density control)
		this.params.lodWidth.value = 1 / fraction;

	}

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
const _v = new THREE.Vector3();
