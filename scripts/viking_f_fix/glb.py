import json, struct, numpy as np
CT = {5126: np.float32, 5123: np.uint16, 5125: np.uint32, 5121: np.uint8}
NC = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}
def load(p):
	f = open(p,'rb').read()
	l = struct.unpack('<I', f[12:16])[0]
	j = json.loads(f[20:20+l])
	b = 20+l
	bl = struct.unpack('<I', f[b:b+4])[0]
	return j, bytearray(f[b+8:b+8+bl])
def acc(j, binb, i):
	a = j['accessors'][i]; bv = j['bufferViews'][a['bufferView']]
	n = NC[a['type']]; dt = CT[a['componentType']]
	off = bv.get('byteOffset',0) + a.get('byteOffset',0)
	stride = bv.get('byteStride', 0)
	isz = np.dtype(dt).itemsize*n
	if stride and stride != isz:
		raw = np.frombuffer(binb, np.uint8, a['count']*stride, off).reshape(-1, stride)[:, :isz]
		return np.ascontiguousarray(raw).view(dt).reshape(a['count'], n)
	return np.frombuffer(binb, dt, a['count']*n, off).reshape(a['count'], n) if n>1 else np.frombuffer(binb, dt, a['count'], off)
