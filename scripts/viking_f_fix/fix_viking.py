# Viking_F.glb: metal helmet (Cloth2 metalness map), fur material (Cloth1) renamed, emissive removed,
# fur off the head bones, bracer shells re-weighted to their plates.
# Usage: python fix_viking.py <original Viking_F.glb> <out .glb> <helmet albedo gain, 3.5> <helmet roughness scale, 0.75> [fur alpha blur 0.8] [fur coverage 1.2] [fur darkness 0.7]
import sys, io, json, struct
import os; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from comps import *
from PIL import Image, ImageDraw, ImageFilter
SRC, DST, ALB_GAIN, ROUGH_SCALE = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4])
FUR_SOFT = float(sys.argv[5]) if len(sys.argv) > 5 else 0.8 # alpha blur, texels
FUR_GAIN = float(sys.argv[6]) if len(sys.argv) > 6 else 1.2 # fur coverage boost
FUR_DARK = float(sys.argv[7]) if len(sys.argv) > 7 else 0.7 # fur colour multiplier (linear)
j, b = load(SRC)
def img_bytes(i):
	bv = j['bufferViews'][j['images'][i]['bufferView']]; o = bv.get('byteOffset', 0)
	return bytes(b[o:o + bv['byteLength']])
def img(i): return Image.open(io.BytesIO(img_bytes(i)))
mats = j['materials']
c2 = next(m for m in mats if m['name'] == 'Cloth2'); c1 = next(m for m in mats if m['name'] == 'Cloth1')
tex_src = lambda t: j['textures'][t]['extensions']['EXT_texture_webp']['source']
alb_i = tex_src(c2['pbrMetallicRoughness']['baseColorTexture']['index'])
mr_i = tex_src(c2['pbrMetallicRoughness']['metallicRoughnessTexture']['index'])
# helmet triangles: dome + face guard components of the Cloth2 primitive (above the neck, not horns / rope)
prim = next(p for m in j['meshes'] for p in m['primitives'] if p['material'] == mats.index(c2))
P, I, UV, tl = comps(j, b, prim)
helmet = []
for ci in np.unique(tl):
	q = P[I[tl == ci].ravel()]; lo, hi = q.min(0), q.max(0)
	if hi[1] > 145 and lo[1] > 140 and hi[0] - lo[0] > 15: helmet.append(ci) # dome (x ±10) and face guard (x ±8)
print('helmet components', helmet, [(tl == c).sum() for c in helmet])
alb = img(alb_i).convert('RGBA'); S = alb.size[0]
mask = Image.new('L', (S, S), 0); d = ImageDraw.Draw(mask)
for ci in helmet:
	for tri in UV[I[tl == ci].ravel()].reshape(-1, 3, 2): d.polygon([(u * S, v * S) for u, v in tri], fill=255)
mask = mask.filter(ImageFilter.MaxFilter(5)) # cover the island edges (texture padding)
m = np.asarray(mask).astype(np.float32) / 255
# roughness/metal map at the albedo's resolution: R 1, G roughness (helmet smoother), B metal mask
mr = np.asarray(img(mr_i).convert('RGB').resize((S, S), Image.BILINEAR)).astype(np.float32) / 255
g = mr[..., 1] * (1 - m + m * ROUGH_SCALE)
out = np.stack([np.ones_like(g), g, m], -1)
# metal base colour = specular colour: lift the helmet's dark painted albedo to iron
a = np.asarray(alb).astype(np.float32) / 255
lin = np.where(a[..., :3] <= 0.04045, a[..., :3] / 12.92, ((a[..., :3] + 0.055) / 1.055) ** 2.4)
lin = lin * (1 - m[..., None] + m[..., None] * ALB_GAIN)
srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.clip(lin, 0, 1) ** (1 / 2.4) - 0.055)
a[..., :3] = np.clip(srgb, 0, 1)
def webp(im, **kw):
	f = io.BytesIO(); im.save(f, 'WEBP', quality=92, method=4, **kw); return f.getvalue()
new = { alb_i: webp(Image.fromarray((a * 255 + 0.5).astype(np.uint8), 'RGBA')),
	mr_i: webp(Image.fromarray((out * 255 + 0.5).astype(np.uint8), 'RGB')) }
j['images'][mr_i]['name'] = 'Viking_F_Cloth2_roughness_metal'
# fur: its base colour image holds only the alpha (rgb ~0); the colour is the separate albedo image
# the export wired to emissive. Combine: rgb from the albedo, alpha from the cut-out image.
fur_base = tex_src(c1['pbrMetallicRoughness']['baseColorTexture']['index'])
fur_alb = tex_src(c1['emissiveTexture']['index'])
fa = np.asarray(img(fur_alb).convert('RGB').resize(img(fur_base).size, Image.BILINEAR))
fc = np.asarray(img(fur_base).convert('RGBA'))
# The colour behind the transparent 77 % of the atlas is black: filtering and mip levels mixed it into
# the strands (dark fur, darker with distance). Fill every texel with its nearest strand's colour.
from scipy.ndimage import distance_transform_edt, gaussian_filter
alpha = fc[..., 3].astype(np.float32) / 255
_, (iy, ix) = distance_transform_edt(alpha < 0.5, return_indices=True)
fa = fa[iy, ix]
fl = (fa.astype(np.float32) / 255) ** 2.2 * FUR_DARK
fa = (np.clip(fl, 0, 1) ** (1 / 2.2) * 255 + 0.5).astype(np.uint8)
# the alpha is binary (hard stair-stepped strand edges): soften it a little, so the hashed coverage
# fades out over a texel or two, then keep the strands' overall coverage
soft = gaussian_filter(alpha, FUR_SOFT)
soft = np.clip(soft * (alpha.mean() / max(soft.mean(), 1e-6)) * FUR_GAIN, 0, 1)
new[fur_base] = webp(Image.fromarray(np.dstack([fa, (soft * 255 + 0.5).astype(np.uint8)]), 'RGBA'))
j['images'][fur_base]['name'] = 'Viking_F_Fur_albedo_alpha'
# materials
c2['pbrMetallicRoughness']['metallicFactor'] = 1
for m_ in (c1, c2):
	m_.pop('emissiveTexture', None); m_.pop('emissiveFactor', None)
c1['name'] = 'Fur'
# fur skin weights: the head / upper neck / face bones' share moves to the chest (spine_05), so the
# collar no longer turns with the head (the lower neck and shoulder influences stay)
fur_prim = next(p for m in j['meshes'] for p in m['primitives'] if p['material'] == mats.index(c1))
node = next(n for n in j['nodes'] if 'mesh' in n and fur_prim in j['meshes'][n['mesh']]['primitives'])
names = [j['nodes'][k]['name'] for k in j['skins'][node['skin']]['joints']]
drop = [i for i, nm in enumerate(names) if nm in ('head', 'neck_02') or nm.lower().startswith('facial_')]
anchor = names.index('spine_05')
sets = sorted(k[7:] for k in fur_prim['attributes'] if k.startswith('JOINTS_'))
Js = [acc(j, b, fur_prim['attributes']['JOINTS_' + k]).copy() for k in sets]
Ws = [acc(j, b, fur_prim['attributes']['WEIGHTS_' + k]).astype(np.float32).copy() for k in sets]
J = np.concatenate(Js, 1); W = np.concatenate(Ws, 1)
moved = np.where(np.isin(J, drop), W, 0).sum(1)
W[np.isin(J, drop)] = 0
# put the moved weight on an existing spine_05 slot, else on a free (zero-weight) slot
for v in np.nonzero(moved > 0)[0]:
	slot = np.nonzero(J[v] == anchor)[0]
	if not len(slot): slot = np.nonzero(W[v] == 0)[0][:1]; J[v, slot] = anchor
	W[v, slot[0]] += moved[v]
W /= W.sum(1, keepdims=True)
print('fur verts re-weighted', int((moved > 0).sum()), 'of', len(W))
def put(ai, arr):
	a_ = j['accessors'][ai]; bv = j['bufferViews'][a_['bufferView']]
	off = bv.get('byteOffset', 0) + a_.get('byteOffset', 0); stride = bv.get('byteStride', 0) or arr.strides[0]
	for r in range(len(arr)): b[off + r * stride: off + r * stride + arr.strides[0]] = arr[r].tobytes()
for k, s_ in zip(sets, range(len(sets))):
	ja, wa = fur_prim['attributes']['JOINTS_' + k], fur_prim['attributes']['WEIGHTS_' + k]
	put(ja, np.ascontiguousarray(J[:, 4 * s_:4 * s_ + 4]).astype(Js[s_].dtype))
	put(wa, np.ascontiguousarray(W[:, 4 * s_:4 * s_ + 4]).astype(np.float32))
# bracers: each forearm has a low-poly outer plate (~20 triangles) and, within ~1 mm of it and facing
# the same way, a dark leather layer skinned more to hand / thumb: the two z-fight and a bent wrist
# pushes the leather out through the plate. The leather triangles lying on a plate are hidden under it
# anyway and are made degenerate (removed), and the vertices near a plate take its skin weights
# (blended back to their own from 1 to 2 cm away) so whatever else is around it follows it.
attrs = prim['attributes']
csets = sorted(k[7:] for k in attrs if k.startswith('JOINTS_'))
CJs = [acc(j, b, attrs['JOINTS_' + k]).copy() for k in csets]
CJ = np.concatenate(CJs, 1); CW = np.concatenate([acc(j, b, attrs['WEIGHTS_' + k]).astype(np.float32) for k in csets], 1)
N_ = acc(j, b, attrs['NORMAL']).astype(np.float32)
plates = []
for ci in np.unique(tl):
	t_ = I[tl == ci]; q = P[t_.ravel()]; lo, hi = q.min(0), q.max(0)
	if 14 <= len(t_) <= 30 and abs(lo[0] + hi[0]) / 2 > 25 and 85 < lo[1] and hi[1] < 110 and np.linalg.norm(hi - lo) > 10: plates.append(ci)
print('bracer plates', plates, [(tl == c).sum() for c in plates])
def wdict(v): return { int(a): float(w) for a, w in zip(CJ[v], CW[v]) if w > 0 }
vcomp = np.full(len(P), -1); vcomp[I.ravel()] = np.repeat(tl, 3)
def on_plate(p, A, B, C, n):
	# per point: (nearest plate triangle, signed distance, barycentrics, distance, projects inside)
	d = ((p - A) * n).sum(1)
	x = p - d[:, None] * n; v0, v1, v2 = B - A, C - A, x - A
	d00 = (v0 * v0).sum(1); d01 = (v0 * v1).sum(1); d11 = (v1 * v1).sum(1); d20 = (v2 * v0).sum(1); d21 = (v2 * v1).sum(1)
	den = d00 * d11 - d01 * d01; bv_ = (d11 * d20 - d01 * d21) / den; bw = (d00 * d21 - d01 * d20) / den; bu = 1 - bv_ - bw
	bc = np.clip(np.stack([bu, bv_, bw], 1), 0, None); bc /= bc.sum(1, keepdims=True) # ~nearest point (clamped)
	dist = np.linalg.norm(p - (bc[:, :1] * A + bc[:, 1:2] * B + bc[:, 2:] * C), axis=1)
	k = np.argmin(dist)
	return k, d[k], bc[k], dist[k], min(bu[k], bv_[k], bw[k]) > -0.05
dropped = []; rew_n = 0
for pc in plates:
	T_ = I[tl == pc]; A, B, C = P[T_[:, 0]], P[T_[:, 1]], P[T_[:, 2]]
	n = np.cross(B - A, C - A); n /= np.linalg.norm(n, axis=1, keepdims=True)
	lo, hi = P[T_.ravel()].min(0) - 2, P[T_.ravel()].max(0) + 2
	hits = { v: on_plate(P[v], A, B, C, n) for v in np.nonzero(np.all((P > lo) & (P < hi), 1) & (vcomp != pc))[0] }
	hits = { v: h for v, h in hits.items() if h[3] < 2 }
	# the leather layer: parts whose same-facing vertices near the plate lie on it (median within 1.5 mm)
	ds = {}
	for v, h in hits.items():
		if h[3] < 1 and N_[v] @ n[h[0]] > 0.7: ds.setdefault(vcomp[v], []).append(h[1])
	layer = { c for c, l in ds.items() if len(l) >= 10 and abs(np.median(l)) < 0.15 }
	for t in np.nonzero(np.isin(tl, list(layer)))[0]:
		h = on_plate(P[I[t]].mean(0), A, B, C, n)
		if h[4] and abs(h[1]) < 0.8: dropped.append(t)
	print('plate', pc, 'leather layer parts', sorted(int(c) for c in layer))
	for v, (k, dk, bc_, dist, _) in hits.items():
		f = float(np.clip(2 - dist, 0, 1)) # 1 within 1 cm of the plate, 0 at 2 cm
		mix_ = { a: w * (1 - f) for a, w in wdict(v).items() }
		for corner, bc in zip(T_[k], bc_):
			for a, w in wdict(corner).items(): mix_[a] = mix_.get(a, 0) + w * f * max(bc, 0)
		top = sorted(mix_.items(), key=lambda e: -e[1])[:CJ.shape[1]]; s_ = sum(w for _, w in top)
		CJ[v] = 0; CW[v] = 0
		for slot, (a, w) in enumerate(top): CJ[v, slot] = a; CW[v, slot] = w / s_
		rew_n += 1
print('bracer verts re-weighted', rew_n, 'leather triangles under the plates removed', len(dropped))
for s_, k in enumerate(csets):
	put(attrs['JOINTS_' + k], np.ascontiguousarray(CJ[:, 4 * s_:4 * s_ + 4]).astype(CJs[s_].dtype))
	put(attrs['WEIGHTS_' + k], np.ascontiguousarray(CW[:, 4 * s_:4 * s_ + 4]).astype(np.float32))
CI = I.copy(); CI[dropped] = CI[dropped][:, :1] # degenerate: all three corners on one vertex
put(prim['indices'], CI.ravel().astype(acc(j, b, prim['indices']).dtype)[:, None])
# repack the binary chunk
views = []
for vi, bv in enumerate(j['bufferViews']):
	o = bv.get('byteOffset', 0); views.append(bytes(b[o:o + bv['byteLength']]))
for ii, data in new.items(): views[j['images'][ii]['bufferView']] = data
blob = bytearray()
for vi, data in enumerate(views):
	while len(blob) % 4: blob.append(0)
	j['bufferViews'][vi]['byteOffset'] = len(blob); j['bufferViews'][vi]['byteLength'] = len(data); blob += data
while len(blob) % 4: blob.append(0)
j['buffers'][0]['byteLength'] = len(blob)
js = json.dumps(j, separators=(',', ':')).encode()
js += b' ' * (-len(js) % 4)
glb = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(blob)) + struct.pack('<II', len(js), 0x4E4F534A) + js + struct.pack('<II', len(blob), 0x004E4942) + blob
open(DST, 'wb').write(glb)
print('wrote', DST, len(glb))
