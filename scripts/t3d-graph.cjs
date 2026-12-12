// node scripts/t3d-graph.cjs <file.t3d> [rootName|substring] [depth]: expression trees of an Unreal
// material / material function exported as T3D (scripts/ue_export_t3d.py), from its outputs or from
// the expressions whose name or properties contain the given text
const fs = require( 'fs' );
const text = fs.readFileSync( process.argv[ 2 ], 'utf8' ).split( /\r?\n/ );
const nodes = new Map();
const stack = [];
for ( const raw of text ) {

	const line = raw.trim();
	let m;
	if ( ( m = line.match( /^Begin Object Class=\/Script\/\w+\.(\w+) Name="([^"]+)"/ ) ) || ( m = line.match( /^Begin Object Name="([^"]+)"/ ) ) ) {

		const [ cls, name ] = m.length === 3 ? [ m[ 1 ], m[ 2 ] ] : [ null, m[ 1 ] ];
		if ( ! nodes.has( name ) ) nodes.set( name, { name, cls, props: {} } );
		if ( cls ) nodes.get( name ).cls = cls;
		stack.push( name );
		continue;

	}

	if ( line.startsWith( 'End Object' ) ) {

		stack.pop();
		continue;

	}

	const cur = stack[ stack.length - 1 ];
	if ( ! cur || stack.length < 2 ) continue;
	const eq = line.indexOf( '=' );
	if ( eq < 0 ) continue;
	nodes.get( cur ).props[ line.slice( 0, eq ) ] = line.slice( eq + 1 );

}

const refName = ( s ) => {

	const m = s.match( /Expression="[^']*'[^:']*:([^']+)'"/ );
	return m ? m[ 1 ] : null;

};

const short = ( c ) => ( c || '?' ).replace( 'MaterialExpression', '' );
const SKIP = /^(MaterialExpressionEditorX|MaterialExpressionEditorY|MaterialExpressionGuid|Desc|bCollapsed|Outputs|ExpressionGUID|bRealtimePreview|bShowOutputNameOnPin|OutlineColor|SortPriority|bHidePreviewWindow|bCommentBubbleVisible|CommentColor|FunctionOutputs|bIsParameterExpression|ParameterName|ExpressionOutputId|Id|bUsePreviewValueAsDefault|Material|Function|NodeColor|bShowOutputs|SizeX|SizeY|Text|FontSize|bColorCommentBubble|bGroupMode|bExpanded|ExpressionInputId|Name|Declaration|VariableGuid|DeclarationGuid|ScalarParameterValues|bUseCustomPrimitiveData|PrimitiveDataIndex|ParameterNames|MaterialFunction|Coordinate|InputType)\b/;
function label( n ) {

	const p = n.props;
	const bits = [];
	if ( p.ParameterName ) bits.push( p.ParameterName );
	if ( p.InputName ) bits.push( 'in:' + p.InputName );
	if ( p.OutputName ) bits.push( 'out:' + p.OutputName );
	if ( p.Name && /NamedReroute/.test( n.cls ) ) bits.push( '@' + p.Name );
	if ( p.MaterialFunction ) bits.push( p.MaterialFunction.split( '.' ).pop().replace( /'"?$/, '' ) );
	if ( p.Texture ) bits.push( p.Texture.split( '.' ).pop().replace( /'"?$/, '' ) );
	for ( const [ k, v ] of Object.entries( p ) ) {

		if ( SKIP.test( k ) || v.includes( 'Expression=' ) || k.startsWith( 'FunctionInputs' ) ) continue;
		if ( /^(R|G|B|A|Constant|DefaultValue|ConstA|ConstB|ConstAlpha|Exponent|ConstExponent|ConstBase|Period|SpeedX|SpeedY|CenterX|CenterY|UTiling|VTiling|CoordinateIndex|MaskR|MaskG|MaskB|MaskA|R |Code|Min|Max|ConstMin|ConstMax|TransformSourceType|TransformType|SamplerType|Preview|OutputIndex|ConstantPreview|PreviewValue|Speed|ClampMode|NormalIndex|BaseReflectFractionIn|ExponentIn|Const|ConstB)$/.test( k ) ) bits.push( k + '=' + v );

	}

	return `${n.name.replace( 'MaterialExpression', '' )} ${short( n.cls )}${bits.length ? ' (' + bits.join( ', ' ) + ')' : ''}`;

}

function inputsOf( n ) {

	const ins = [];
	for ( const [ k, v ] of Object.entries( n.props ) ) {

		if ( k.startsWith( 'FunctionInputs' ) ) {

			const r = refName( v );
			const nm = ( v.match( /InputName="([^"]+)"/ ) || [] )[ 1 ];
			const oi = ( v.match( /OutputIndex=(\d+)/ ) || [] )[ 1 ];
			if ( r ) ins.push( [ nm, r, oi ] );
			continue;

		}

		if ( k === 'Preview' ) continue;
		const r = refName( v );
		if ( r ) ins.push( [ k, r, ( v.match( /OutputIndex=(\d+)/ ) || [] )[ 1 ], ( v.match( /Mask=1,(.*)\)/ ) || [] )[ 1 ] ] );

	}

	if ( /NamedRerouteUsage/.test( n.cls ) && n.props.Declaration ) {

		const r = n.props.Declaration.match( /:([^']+)'"?$/ );
		if ( r ) ins.push( [ 'decl', r[ 1 ] ] );

	}

	return ins;

}

const seen = new Set();
function tree( name, depth, indent, via ) {

	const n = nodes.get( name );
	if ( ! n ) return console.log( indent + via + ': ?' + name );
	const ins = inputsOf( n );
	// collapse reroutes
	if ( /^Reroute$/.test( short( n.cls ) ) && ins.length === 1 ) return tree( ins[ 0 ][ 1 ], depth, indent, via );
	const line = indent + ( via ? via + ': ' : '' ) + label( n );
	if ( seen.has( name ) && ins.length ) return console.log( line + '  (see above)' );
	seen.add( name );
	console.log( line );
	if ( depth <= 0 ) return;
	for ( const [ k, r, oi, mask ] of ins ) tree( r, depth - 1, indent + '  ', k + ( oi ? '[out' + oi + ']' : '' ) + ( mask ? '{' + mask.replace( /Mask/g, '' ) + '}' : '' ) );

}

const arg = process.argv[ 3 ];
const depth = + ( process.argv[ 4 ] ?? 60 );
const all = [ ...nodes.values() ].filter( ( n ) => n.cls && n.cls.startsWith( 'MaterialExpression' ) );
const roots = arg ? all.filter( ( n ) => n.name.includes( arg ) || JSON.stringify( n.props ).includes( arg ) ) : all.filter( ( n ) => /FunctionOutput|SetMaterialAttributes|CustomOutput|TangentOutput/.test( n.cls ) );
for ( const r of roots ) {

	tree( r.name, depth, '', '' );
	console.log( '' );

}
