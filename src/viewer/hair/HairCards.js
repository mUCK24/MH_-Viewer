import * as THREE from 'three/webgpu';
import {
	texture, uv, uniform, vec3, vec4, float, mix, cross, dFdx, dFdy, luminance, select,
	positionView, normalView, cameraViewMatrix
} from 'three/tsl';
import { HairLightingModel, melaninColor } from './HairStrands.js';

/**
 * Hair cards (MetaHuman-style exports): every card groom ships twice on the same geometry, an
 * alpha-clip copy ("Blind_Clip" / "Clip" / "hair_clip") and an alpha-blend copy ("Blind" /
 * "Blend" / "hair_blend"), sharing one colour texture (coverage in alpha, T_Hair_C) and one
 * roughness texture (G, T_Hair_R). Rendered like Unreal's two-pass card setup:
 *
 * - clip layer: opaque, alpha tested, writes depth / normals / velocity (pre-pass, GTAO, TRAA) and
 *   casts the shadow; it's the solid core of the haircut.
 * - blend layer: transparent on top of it (depth test, no depth write), drawing only the soft
 *   strand ends the clip layer cut away (coverage below the clip threshold). The exporters boost
 *   its alpha (x2 .. x5.6), so drawn everywhere it would turn the cards into smooth sheets with one
 *   broad highlight over the clip layer's strands. Blend-only cards (facial hair) get a clip copy.
 * - shading: the strand lighting model (HairStrands.js: Kajiya-Kay diffuse, shifted R / TRT
 *   lobes, TT back-lit glow), with the strand direction taken from the card UVs (strands run
 *   along V in the atlas, roots at the top of each tile) and a "volume" normal out from the head,
 *   so the cards shade like a lit mass of hair rather than flat planes.
 */

/** Look controls of one card set (scalp, facial), shared with the UI and the saved settings. */
function cardParams( { shine } ) {

	return {
		colorSource: uniform( 0 ), // 0 = the texture's colour, 1 = melanin colour (keeps the texture's light / dark detail)
		melaninColor: uniform( new THREE.Color() ),
		tint: uniform( new THREE.Color( 1, 1, 1 ) ),
		brightness: uniform( 1 ),
		shine: uniform( shine ),
		specular: uniform( 0.08 ), // highlight strength (1 = the strand groom's)
		jitter: uniform( 0.4 ), // per-strand tilt of the tangent: breaks the highlight band into strands
		clip: uniform( 0.5 ), // clip layer: coverage below this is cut away
		clipOn: uniform( 1 ), // the clip layer is drawn (then the blend layer only adds what it cut away)
		coverage: uniform( 1 ), // blend layer: opacity multiplier
		volume: uniform( 0.6 ), // 0 = card normals, 1 = normals out from the head
		centre: uniform( new THREE.Vector3() ) // world space, follows the head bone
	};

}

export const cardHairParams = cardParams( { shine: 0.55 } );
export const cardFacialParams = cardParams( { shine: 0.3 } );

const FACIAL = /beard|goatee|stubble|sideburn|mustache|moustache|facial|brow/i;

/** Which card set a source material belongs to ('hair' | 'facial'). */
export function cardKind( src ) {

	return FACIAL.test( `${src.name} ${src.map?.name ?? ''}` ) ? 'facial' : 'hair';

}

/** Alpha-weighted mean luminance (linear) of a colour texture, the pivot for melanin colouring. */
function coverageMeanLuminance( tex ) {

	try {

		const S = 128;
		const c = new OffscreenCanvas( S, S );
		const g = c.getContext( '2d' );
		g.drawImage( tex.image, 0, 0, S, S );
		const d = g.getImageData( 0, 0, S, S ).data;
		const lin = ( v ) => ( v /= 255 ) <= 0.04045 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 );
		let sum = 0, w = 0;
		for ( let i = 0; i < d.length; i += 4 ) {

			const a = d[ i + 3 ] / 255;
			sum += a * ( 0.2126 * lin( d[ i ] ) + 0.7152 * lin( d[ i + 1 ] ) + 0.0722 * lin( d[ i + 2 ] ) );
			w += a;

		}

		return w > 1 ? Math.max( sum / w, 1e-3 ) : 0.05;

	} catch {

		return 0.05;

	}

}

export class HairCardMaterial extends THREE.MeshStandardNodeMaterial {

	static get type() {

		return 'HairCardMaterial';

	}

	/**
	 * @param {THREE.Material} src the glTF material
	 * @param {object} params cardParams() uniforms
	 * @param {boolean} blend the transparent layer (else the alpha-clip layer)
	 */
	constructor( src, params, blend ) {

		super( { side: THREE.DoubleSide, roughness: 0.5, metalness: 0 } );
		this.isHairCardMaterial = true;
		this.name = src.name + ( blend || src.alphaTest > 0 ? '' : ' (clip)' );
		this.source = src;
		this.params = params;
		this.blend = blend;
		this.kind = params === cardFacialParams ? 'facial' : 'hair';
		this.fileCutoff = src.alphaTest > 0 ? src.alphaTest : null;
		this.map = src.map;

		// glTF alpha factors above 1 are the exporter's coverage boost
		const tex = texture( src.map );
		const alpha = tex.a.mul( Math.max( src.opacity ?? 1, 0 ) ).clamp( 0, 1 );
		if ( blend ) {

			this.transparent = true;
			this.depthWrite = false;
			// what the clip layer keeps, with its own alpha boost (set by addClipLayers)
			this.clipScale = uniform( Math.max( src.opacity ?? 1, 0 ) );
			const clipAlpha = tex.a.mul( this.clipScale ).clamp( 0, 1 );
			const cut = clipAlpha.greaterThanEqual( params.clip ).select( params.clipOn, float( 0 ) );
			this.colorNodeAlpha = alpha.mul( params.coverage ).mul( cut.oneMinus() ).clamp( 0, 1 );

		} else {

			this.transparent = false;
			this.alphaTestNode = params.clip;
			this.colorNodeAlpha = alpha;
			this.maskShadowNode = alpha.greaterThan( params.clip );

		}

		// ---- colour: the texture's, or a melanin colour carrying the texture's luminance detail
		const texColor = tex.rgb.mul( vec3( src.color.r, src.color.g, src.color.b ) );
		const factorLum = 0.2126 * src.color.r + 0.7152 * src.color.g + 0.0722 * src.color.b;
		const meanLum = Math.max( coverageMeanLuminance( src.map ) * factorLum, 1e-3 );
		const detail = luminance( texColor ).div( meanLum ).clamp( 0, 3 );
		const base = mix( texColor, params.melaninColor.mul( detail ), params.colorSource );
		this.colorNode = vec4( base.mul( params.tint ).mul( params.brightness ).clamp( 0, 1 ), this.colorNodeAlpha );

		// ---- strand frame: dP/dv from screen-space derivatives (follows skinning and morphs for free)
		const q0 = dFdx( positionView ), q1 = dFdy( positionView );
		const st0 = dFdx( uv() ), st1 = dFdy( uv() );
		const n = normalView;
		const dPdv = cross( q1, n ).mul( st0.y ).add( cross( n, q0 ).mul( st1.y ) );
		const tangent = dPdv.sub( n.mul( n.dot( dPdv ) ) );
		const T0 = tangent.div( tangent.length().max( 1e-8 ) );

		// volume normal: out from the head; the card normal is turned to the same side first
		const centreView = cameraViewMatrix.mul( vec4( params.centre, 1 ) ).xyz;
		const volume = positionView.sub( centreView ).normalize();
		const card = select( n.dot( volume ).lessThan( 0 ), n.negate(), n );
		const N = mix( card, volume, params.volume ).normalize();
		this.normalNode = N;

		// the roughness map (G) varies the highlights from strand to strand: tilts each strand's
		// tangent a little (so a flat card catches the light strand by strand) and its sharpness
		const rough = src.roughnessMap ? texture( src.roughnessMap ).g : float( 0.5 );
		const T = T0.add( N.mul( rough.sub( 0.5 ).mul( params.jitter ).mul( 2 ) ) ).normalize();
		this.strand = { T, N, rand: rough.oneMinus() };
		this.lightingParams = { shine: params.shine.mul( mix( 1.3, 0.7, rough ) ).clamp( 0, 1 ), specular: params.specular };

	}

	setupLightingModel() {

		return new HairLightingModel( this.strand, this.lightingParams );

	}

}

/** A card material for a glTF source material; null if it isn't a hair card (lashes, peach fuzz). */
export function buildHairCardMaterial( src ) {

	if ( /lash|fuzz|peach/i.test( `${src.name} ${src.map?.name ?? ''}` ) || ! src.map ) return null;
	const params = cardKind( src ) === 'facial' ? cardFacialParams : cardHairParams;
	return new HairCardMaterial( src, params, src.alphaTest > 0 ? false : src.transparent );

}

/**
 * Blend-only card meshes (no clip partner sharing the texture) get a clip copy, so every card
 * set has a depth-writing core. The copy shares geometry, skeleton and blendshape weights.
 */
export function addClipLayers( root ) {

	const cards = [];
	root.traverse( ( o ) => o.isMesh && o.material?.isHairCardMaterial && cards.push( o ) );
	const keyOf = ( m ) => m.map?.source ?? m.map;
	const clips = new Map( cards.filter( ( o ) => ! o.material.blend ).map( ( o ) => [ keyOf( o.material ), o.material ] ) );
	for ( const o of cards ) {

		if ( ! o.material.blend ) continue;
		let clip = clips.get( keyOf( o.material ) );
		if ( ! clip ) {

			const copy = o.clone();
			copy.name = o.name + '_Clip';
			copy.material = clip = new HairCardMaterial( o.material.source, o.material.params, false );
			clip.userData.role = 'hairCard';
			copy.userData.role = 'hairCard';
			if ( o.morphTargetInfluences ) copy.morphTargetInfluences = o.morphTargetInfluences;
			o.parent.add( copy );
			clips.set( keyOf( o.material ), clip );

		}

		o.material.clipScale.value = Math.max( clip.source.opacity ?? 1, 0 );

	}

}

/** Per-character card state: which meshes / materials exist, the head-following volume centre. */
export class HairCards {

	constructor() {

		this.sets = {
			hair: { params: cardHairParams, melanin: 0.8, redness: 0, clipLayer: true, blendLayer: true, materials: [], meshes: [] },
			facial: { params: cardFacialParams, melanin: 0.85, redness: 0, clipLayer: true, blendLayer: true, materials: [], meshes: [] }
		};
		for ( const set of Object.values( this.sets ) ) this.setMelanin( set, set.melanin, set.redness );
		this._head = null;

	}

	bindCharacter( character ) {

		const root = character.root;
		root.updateMatrixWorld( true );
		const head = character.bones?.head ?? null;
		for ( const [ kind, set ] of Object.entries( this.sets ) ) {

			set.materials = [];
			set.meshes = [];
			root.traverse( ( o ) => {

				if ( ! o.isMesh || ! o.material?.isHairCardMaterial || o.material.kind !== kind ) return;
				set.meshes.push( o );
				if ( ! set.materials.includes( o.material ) ) set.materials.push( o.material );

			} );

			// the file's clip threshold (the exporters' cut-offs differ: 0.26 .. 0.5)
			const cutoff = set.materials.find( ( m ) => m.fileCutoff !== null )?.fileCutoff;
			set.params.clip.value = cutoff ?? 0.5;
			set.params.coverage.value = 1;
			this.setLayer( set, 'clip', set.clipLayer );
			this.setLayer( set, 'blend', set.blendLayer );

			// volume centre in head-bone space: scalp cards' centre a little lower (towards the
			// skull centre), facial cards' centre behind them in the head
			const box = new THREE.Box3();
			for ( const o of set.meshes ) {

				if ( ! o.geometry.boundingBox ) o.geometry.computeBoundingBox();
				box.union( o.geometry.boundingBox.clone().applyMatrix4( o.matrixWorld ) );

			}

			const centre = box.isEmpty() ? new THREE.Vector3() : box.getCenter( new THREE.Vector3() );
			const height = box.isEmpty() ? 0 : box.max.y - box.min.y;
			if ( kind === 'hair' ) centre.y -= Math.min( 0.04, height * 0.15 );
			else if ( head ) centre.lerp( head.getWorldPosition( new THREE.Vector3() ), 0.5 );
			set.params.centre.value.copy( centre );
			set.localCentre = head ? head.worldToLocal( centre.clone() ) : null;

		}

		this._head = head;

	}

	get any() {

		return this.sets.hair.meshes.length + this.sets.facial.meshes.length > 0;

	}

	setMelanin( set, melanin, redness ) {

		set.melanin = melanin;
		set.redness = redness;
		melaninColor( melanin, redness, set.params.melaninColor.value );

	}

	/** Shows / hides one layer of a set ('clip' | 'blend'). */
	setLayer( set, layer, visible ) {

		set[ layer + 'Layer' ] = visible;
		if ( layer === 'clip' ) set.params.clipOn.value = visible ? 1 : 0;
		for ( const m of set.materials ) if ( m.blend === ( layer === 'blend' ) ) m.visible = visible;

	}

	update() {

		if ( ! this._head ) return;
		for ( const set of Object.values( this.sets ) ) {

			if ( set.localCentre ) set.params.centre.value.copy( set.localCentre ).applyMatrix4( this._head.matrixWorld );

		}

	}

}
