"""
Blender (4.x) helper for scripts/groom2hair.mjs: imports an Alembic groom and writes its curves as
JSON ({ units, up, handed, strands, widths }). Also accepts a .blend file (exports every hair
curves / curve object in it).

  blender -b --factory-startup --python scripts/blender_curves_to_json.py -- in.abc out.json
"""

import json
import sys

import bpy

argv = sys.argv[ sys.argv.index( '--' ) + 1: ]
src, dst = argv[ 0 ], argv[ 1 ]

if src.lower().endswith( '.blend' ):
	bpy.ops.wm.open_mainfile( filepath=src )
else:
	bpy.ops.wm.read_factory_settings( use_empty=True )
	bpy.ops.wm.alembic_import( filepath=src, as_background_job=False )

depsgraph = bpy.context.evaluated_depsgraph_get()
strands, widths = [], []

for obj in bpy.context.scene.objects:
	ev = obj.evaluated_get( depsgraph )
	m = ev.matrix_world
	if obj.type == 'CURVES':
		# new hair curves: flat point positions + per-curve offsets
		curves = ev.data
		pos = curves.attributes[ 'position' ].data
		radius = curves.attributes.get( 'radius' )
		for c in curves.curves:
			pts = []
			for i in range( c.first_point_index, c.first_point_index + c.points_length ):
				p = m @ pos[ i ].vector
				pts += [ p.x, p.y, p.z ]
			strands.append( pts )
			r = radius.data[ c.first_point_index ].value if radius else None
			widths.append( r * 2 * m.to_scale()[ 0 ] if r else None )
	elif obj.type == 'CURVE':
		for spline in ev.data.splines:
			src_pts = spline.bezier_points if spline.type == 'BEZIER' else spline.points
			pts = []
			for p in src_pts:
				co = m @ ( p.co.xyz if hasattr( p.co, 'xyz' ) else p.co )
				pts += [ co.x, co.y, co.z ]
			if len( pts ) >= 6:
				strands.append( pts )
				r = src_pts[ 0 ].radius if len( src_pts ) else None
				# legacy curves store a radius multiplier; the absolute width comes from bevel_depth
				widths.append( r * 2 * ev.data.bevel_depth if r and ev.data.bevel_depth > 0 else None )

if not any( w for w in widths ):
	widths = None

with open( dst, 'w' ) as f:
	json.dump( { 'units': 'auto', 'up': 'z', 'handed': 'right', 'strands': strands, 'widths': widths }, f )

print( f'[blender_curves_to_json] {len( strands )} curves -> {dst}' )
