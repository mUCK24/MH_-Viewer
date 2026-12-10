/**
 * KTX2 (Basis Universal) encoding of one image with KTX-Software's `ktx`, shared by
 * scripts/ktx2-textures.mjs (a character's textures) and the dev server's /__ktx2 endpoint
 * (vite.config.js: face maps swapped in at runtime, compressed by Export character file).
 *
 * Kinds of map and their encoding, measured on Kioko's head maps (PSNR against the source image):
 * colour as ETC1S, about the size of the JPEG it came from (41.7 dB); normals as UASTC with light RDO
 * (44.4 dB, 17.2 MB PNG -> 8 MB); the roughness / SRM map is mostly pore noise, which only UASTC keeps
 * (4096²: λ1 36.5 dB at 11 MB, λ3 31.7 dB at 8.7 MB, ETC1S 26 dB). Sizes without mipmaps, which add a
 * third. The roughness default is 2048² at λ1 (~4.2 MB with mipmaps): an averaged close-up render of
 * the face can't be told from the source's 4096² map, and the file drops ~10 MB.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import sharp from 'sharp';

export const KIND_OF = { map: 'color', normalMap: 'normal', roughnessMap: 'data' }; // HeadMaps kinds

const UASTC = ( lambda ) => [ '--encode', 'uastc', '--uastc-quality', '2', '--uastc-rdo', '--uastc-rdo-l', String( lambda ), '--zstd', '18' ];
export const encodeArgs = ( kind, { roughRdo = 1 } = {} ) => ( {
	color: [ '--encode', 'basis-lz', '--qlevel', '255', '--clevel', '4' ],
	normal: UASTC( 0.5 ),
	data: UASTC( roughRdo )
} )[ kind ];

/** The `ktx` executable: the given path, an install location, else `ktx` on the PATH. */
export function findKtx( given = null ) {

	return given ?? [ 'C:/Program Files/KTX-Software/bin/ktx.exe', '/usr/local/bin/ktx', '/usr/bin/ktx' ].find( ( p ) => fs.existsSync( p ) ) ?? 'ktx';

}

/**
 * Encodes an image (png / jpg / webp bytes) as KTX2 with mipmaps. `kind`: 'color' (sRGB), 'normal' or
 * 'data' (linear). `maxSize` scales it down to that many texels on a side (0 keeps the size).
 * Returns { data: Buffer, width, height, sourceWidth, sourceHeight }.
 */
export async function encodeKtx2( source, { kind, srgb = kind === 'color', maxSize = 0, roughRdo = 1, ktx = findKtx() } ) {

	const args = encodeArgs( kind, { roughRdo } );
	if ( ! args ) throw new Error( `unknown kind of map "${kind}"` );
	const { width: sw, height: sh } = await sharp( source ).metadata();
	const { isOpaque } = await sharp( source ).stats();

	const scale = maxSize > 0 ? Math.min( 1, maxSize / Math.max( sw, sh ) ) : 1;
	const width = Math.round( sw * scale ), height = Math.round( sh * scale );
	let image = isOpaque ? sharp( source ).removeAlpha() : sharp( source ).ensureAlpha();
	if ( scale < 1 ) image = image.resize( width, height, { kernel: 'lanczos3' } );

	const tmp = fs.mkdtempSync( path.join( os.tmpdir(), 'ktx2-' ) );
	try {

		const png = path.join( tmp, 'in.png' ), out = path.join( tmp, 'out.ktx2' );
		await image.png( { compressionLevel: 1 } ).toFile( png );
		const format = ( isOpaque ? 'R8G8B8' : 'R8G8B8A8' ) + ( srgb ? '_SRGB' : '_UNORM' );
		await promisify( execFile )( ktx, [ 'create', '--format', format, '--assign-tf', srgb ? 'srgb' : 'linear', ...args, '--generate-mipmap', png, out ] );
		return { data: fs.readFileSync( out ), width, height, sourceWidth: sw, sourceHeight: sh };

	} finally {

		fs.rmSync( tmp, { recursive: true, force: true } );

	}

}
