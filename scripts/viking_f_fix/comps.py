import sys; import os; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glb import *
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
def comps(j,b,p):
	P = acc(j,b,p['attributes']['POSITION']); I = acc(j,b,p['indices']).reshape(-1,3).astype(np.int64)
	UV = acc(j,b,p['attributes']['TEXCOORD_0'])
	key = np.round(P*2000).astype(np.int64); _,inv = np.unique(key,axis=0,return_inverse=True); inv=inv.ravel()
	t = inv[I]; n=inv.max()+1
	r = np.concatenate([t[:,0],t[:,1],t[:,2]]); c = np.concatenate([t[:,1],t[:,2],t[:,0]])
	k, lab = connected_components(coo_matrix((np.ones(len(r)),(r,c)),shape=(n,n)), directed=False)
	return P,I,UV,lab[t[:,0]]
