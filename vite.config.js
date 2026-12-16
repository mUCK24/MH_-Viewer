import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Dev only: POST /__settings { file, data } writes Settings/<file>.json, so per-character
 * settings saved in the panel end up in the repo (a static build falls back to browser storage).
 * GET /__settings?file=<file>.json reads it back fresh (Settings/ isn't watched, so the bundled
 * import would be stale after a save).
 */
function settingsWriter() {

	return {
		name: 'settings-writer',
		apply: 'serve',
		configureServer( server ) {

			const dir = path.resolve( server.config.root, 'Settings' );
			const fileName = ( file ) => {

				const name = path.basename( String( file ?? '' ) ).replace( /[^\w.-]+/g, '_' );
				if ( ! name.endsWith( '.json' ) ) throw new Error( 'expected a <name>.json file' );
				return name;

			};

			server.middlewares.use( '/__settings', ( req, res, next ) => {

				res.setHeader( 'Content-Type', 'application/json' );
				if ( req.method === 'GET' ) {

					try {

						const file = path.join( dir, fileName( new URL( req.url, 'http://x' ).searchParams.get( 'file' ) ) );
						// no saved settings is a normal answer, not an error
						if ( ! fs.existsSync( file ) ) return res.end( 'null' );

						return res.end( fs.readFileSync( file ) );

					} catch ( e ) {

						res.statusCode = 400;
						return res.end( JSON.stringify( { ok: false, error: String( e.message || e ) } ) );

					}

				}

				if ( req.method !== 'POST' ) return next();
				let body = '';
				req.on( 'data', ( chunk ) => body += chunk );
				req.on( 'end', () => {

					try {

						const { file, data } = JSON.parse( body );
						const name = fileName( file );
						if ( ! data || typeof data !== 'object' ) throw new Error( 'expected { file: "<name>.json", data: {...} }' );
						fs.mkdirSync( dir, { recursive: true } );
						fs.writeFileSync( path.join( dir, name ), JSON.stringify( data, null, '\t' ) + '\n' );
						res.end( JSON.stringify( { ok: true, path: `Settings/${name}` } ) );

					} catch ( e ) {

						res.statusCode = 400;
						res.end( JSON.stringify( { ok: false, error: String( e.message || e ) } ) );

					}

				} );

			} );

		}
	};

}

/**
 * Dev only: the video recorder (src/viewer/Recorder.js) streams MP4s here.
 * POST /__video?file=<name>.mp4&pos=<byte offset>[&create=1], body = the bytes to write at that offset
 * (the MP4 muxer writes its index last and patches a header). Files land in Video/Captures/.
 */
function videoWriter() {

	return {
		name: 'video-writer',
		apply: 'serve',
		configureServer( server ) {

			const dir = path.resolve( server.config.root, 'Video', 'Captures' );
			server.middlewares.use( '/__video', ( req, res, next ) => {

				if ( req.method !== 'POST' ) return next();
				const chunks = [];
				req.on( 'data', ( c ) => chunks.push( c ) );
				req.on( 'end', () => {

					res.setHeader( 'Content-Type', 'application/json' );
					try {

						const q = new URL( req.url, 'http://x' ).searchParams;
						const name = path.basename( String( q.get( 'file' ) ?? '' ) ).replace( /[^\w.-]+/g, '_' );
						if ( ! name.endsWith( '.mp4' ) ) throw new Error( 'expected file=<name>.mp4' );
						const pos = Number( q.get( 'pos' ) ?? 0 );
						if ( ! Number.isSafeInteger( pos ) || pos < 0 ) throw new Error( 'bad pos' );
						fs.mkdirSync( dir, { recursive: true } );
						const file = path.join( dir, name );
						const fd = fs.openSync( file, q.has( 'create' ) ? 'w' : 'r+' );
						try {

							const data = Buffer.concat( chunks );
							if ( data.length ) fs.writeSync( fd, data, 0, data.length, pos );

						} finally {

							fs.closeSync( fd );

						}

						res.end( JSON.stringify( { ok: true, path: `Video/Captures/${name}` } ) );

					} catch ( e ) {

						res.statusCode = 400;
						res.end( JSON.stringify( { ok: false, error: String( e.message || e ) } ) );

					}

				} );

			} );

		}
	};

}

/**
 * Dev only: POST /__ktx2?kind=map|normalMap|roughnessMap, body = an image (png / jpg / webp), answers
 * the image as KTX2, encoded like the character textures (scripts/ktx2-encode.mjs; roughness scaled
 * to 2048²). Export character file compresses the face maps swapped in at runtime with it. Needs
 * KTX-Software's `ktx`; without it the answer is 501 and the export keeps the image as it is.
 */
function ktx2Encoder() {

	return {
		name: 'ktx2-encoder',
		apply: 'serve',
		configureServer( server ) {

			server.middlewares.use( '/__ktx2', ( req, res, next ) => {

				if ( req.method !== 'POST' ) return next();
				const chunks = [];
				req.on( 'data', ( c ) => chunks.push( c ) );
				req.on( 'end', async () => {

					const fail = ( status, error ) => {

						res.statusCode = status;
						res.setHeader( 'Content-Type', 'application/json' );
						res.end( JSON.stringify( { ok: false, error } ) );

					};

					try {

						const { encodeKtx2, findKtx, KIND_OF } = await import( pathToFileURL( path.resolve( server.config.root, 'scripts/ktx2-encode.mjs' ) ).href );
						const kind = KIND_OF[ new URL( req.url, 'http://x' ).searchParams.get( 'kind' ) ];
						if ( ! kind ) return fail( 400, 'expected kind=map|normalMap|roughnessMap' );
						const out = await encodeKtx2( Buffer.concat( chunks ), { kind, maxSize: kind === 'data' ? 2048 : 0, ktx: findKtx() } );
						res.setHeader( 'Content-Type', 'image/ktx2' );
						res.setHeader( 'X-Size', `${out.width}x${out.height}` );
						res.end( out.data );

					} catch ( e ) {

						if ( e.code === 'ENOENT' ) fail( 501, 'KTX-Software (ktx) is not installed' );
						else fail( 500, String( e.message || e ) );

					}

				} );

			} );

		}
	};

}

/**
 * Dev only: an external character library, one character per folder (e.g. the MH2Web viewer's
 * public/ folder). Each folder's full .glb (not *_Lite.glb) is listed by `virtual:character-library`
 * and served from /__characters/<folder>/<file>. Folders without a full .glb, or whose
 * character.json says `hidden`, are skipped. Set CHARACTER_LIBRARY to use another folder.
 * The folder is read on every page load, so a new character only needs a refresh.
 * A static build lists nothing (the library is several GB); it uses Models/ only.
 */
const CHARACTER_LIBRARY = process.env.CHARACTER_LIBRARY || 'O:/Projects/MH2Web/viewer/public';

function characterLibrary() {

	const id = 'virtual:character-library';
	let serve = false;

	function scan() {

		if ( ! serve || ! fs.existsSync( CHARACTER_LIBRARY ) ) return [];
		const list = [];
		for ( const dir of fs.readdirSync( CHARACTER_LIBRARY, { withFileTypes: true } ) ) {

			if ( ! dir.isDirectory() || dir.name === 'Animations' ) continue;
			const folder = path.join( CHARACTER_LIBRARY, dir.name );
			const meta = path.join( folder, 'character.json' );
			if ( fs.existsSync( meta ) ) {

				try {

					if ( JSON.parse( fs.readFileSync( meta, 'utf8' ) ).hidden ) continue;

				} catch { /* unreadable metadata: just list the glb */ }

			}

			const full = fs.readdirSync( folder ).filter( ( f ) => /\.glb$/i.test( f ) && ! /_lite\.glb$/i.test( f ) );
			if ( full.length === 0 ) continue;
			// prefer <folder>.glb when a folder holds several
			const file = full.find( ( f ) => f.toLowerCase() === dir.name.toLowerCase() + '.glb' ) ?? full[ 0 ];
			list.push( { file: dir.name, url: `/__characters/${encodeURIComponent( dir.name )}/${encodeURIComponent( file )}` } );

		}

		return list;

	}

	return {
		name: 'character-library',
		configResolved( config ) {

			serve = config.command === 'serve';

		},
		resolveId( source ) {

			if ( source === id ) return '\0' + id;

		},
		load( resolved ) {

			if ( resolved === '\0' + id ) return `export default ${JSON.stringify( scan() )};`;

		},
		configureServer( server ) {

			// scan the folder again on every page load: characters added while the server runs show up
			server.middlewares.use( ( req, res, next ) => {

				if ( req.url.includes( id ) ) {

					const { moduleGraph } = server.environments.client;
					const module = moduleGraph.getModuleById( '\0' + id );
					if ( module ) moduleGraph.invalidateModule( module );

				}

				next();

			} );

			const root = path.resolve( CHARACTER_LIBRARY );
			server.middlewares.use( '/__characters', ( req, res, next ) => {

				const file = path.resolve( root, '.' + decodeURIComponent( new URL( req.url, 'http://x' ).pathname ) );
				if ( ! file.startsWith( root + path.sep ) || ! /\.glb$/i.test( file ) || ! fs.existsSync( file ) ) return next();
				res.setHeader( 'Content-Type', 'model/gltf-binary' );
				res.setHeader( 'Content-Length', fs.statSync( file ).size );
				fs.createReadStream( file ).pipe( res );

			} );

		}
	};

}

/**
 * `vite build --mode showcase` (npm run build:showcase): the view-only showcase (showcase.html,
 * src/showcase.js) with the characters in Export/, written to dist-showcase/ with the page as
 * index.html, plus a double-click launcher (scripts/showcase/) so the team needs nothing installed.
 */
/**
 * Builds ship the eye / blink / teeth maps as .ktx2 (requirement 5 of claude/PLAN_ALL_CHARACTERS.md):
 * the loaders' image globs keep only the images that have no .ktx2 beside them (dev loads both and
 * the .ktx2 wins; the image is its source). Characters left as they were (Pia) keep their images.
 * After showcaseBuild in the plugin list: the showcase drops the eye / blink globs whole first.
 */
function ktx2MapsOnly() {

	const IMAGE_GLOB = /import\.meta\.glob\(\s*'(\.\.\/\.\.\/Models\/[^']*)\{png,jpg,jpeg,webp\}'([^)]*)\)/g;
	// a glob's file part ('*.', 'Common_Teeth_*.') with the image extensions, as a RegExp
	const images = ( glob ) => new RegExp( '^' + glob.replace( /[.+^${}()|[\]\\]/g, '\\$&' ).replace( /\*/g, '.*' ) + '(png|jpg|jpeg|webp)$', 'i' );

	return {
		name: 'ktx2-maps-only',
		apply: 'build',
		enforce: 'pre',
		transform( code, id ) {

			if ( ! /[\\/]src[\\/]viewer[\\/](EyeMaps|AnimatedMaps|TeethMaps)\.js$/.test( id ) ) return null;
			return code.replace( IMAGE_GLOB, ( all, prefix, options ) => {

				// prefix: '../../Models/Eyes/*.' or '../../Models/Teeth/Common_Teeth_*.'
				const dir = path.resolve( path.dirname( id ), path.dirname( prefix + 'x' ) );
				const name = images( path.basename( prefix + 'x' ).slice( 0, - 1 ) );
				const files = fs.existsSync( dir ) ? fs.readdirSync( dir ) : [];
				const keep = files.filter( ( f ) => name.test( f ) && ! files.includes( f.replace( /\.\w+$/, '.ktx2' ) ) );
				const rel = path.dirname( prefix + 'x' );
				return keep.length ? `import.meta.glob( [ ${keep.map( ( f ) => `'${rel}/${f}'` ).join( ', ' )} ]${options})` : '{}';

			} );

		}
	};

}

function showcaseBuild() {

	return {
		name: 'showcase-build',
		apply: ( config, { command, mode } ) => command === 'build' && mode === 'showcase',
		enforce: 'pre',
		// ships no characters: the eye / blink map library (Models/Eyes, Face) is per character, and an
		// exported character file carries its own maps. The common teeth set (Models/Teeth, .ktx2) ships.
		transform( code, id ) {

			if ( ! /[\\/]src[\\/]viewer[\\/](EyeMaps|AnimatedMaps)\.js$/.test( id ) ) return null;
			return code.replace( /import\.meta\.glob\(\s*'\.\.\/\.\.\/Models\/[^)]*\)/g, '{}' );

		},
		generateBundle() {

			for ( const file of [ 'Start Showcase.bat', 'serve.ps1', 'README.txt' ] ) {

				this.emitFile( { type: 'asset', fileName: file, source: fs.readFileSync( path.resolve( 'scripts/showcase', file ) ) } );

			}

		},
		// Vite's HTML output lands after generateBundle: rename it once it is on disk
		writeBundle( options ) {

			const page = path.join( options.dir, 'showcase.html' );
			if ( fs.existsSync( page ) ) fs.renameSync( page, path.join( options.dir, 'index.html' ) );

		}
	};

}

export default defineConfig( ( { mode } ) => ( {
	plugins: [ settingsWriter(), videoWriter(), ktx2Encoder(), characterLibrary(), showcaseBuild(), ktx2MapsOnly() ],
	// Models/*.glb are discovered with import.meta.glob and emitted as hashed assets.
	assetsInclude: [ '**/*.glb', '**/*.gltf', '**/*.fbx' ],
	build: mode === 'showcase'
		? { target: 'es2022', chunkSizeWarningLimit: 2000, outDir: 'dist-showcase', rollupOptions: { input: 'showcase.html' } }
		: { target: 'es2022', chunkSizeWarningLimit: 2000 },
	// KTX2Loader finds its Basis transcoder at new URL( '../libs/basis/…', import.meta.url ): served
	// from node_modules/three it resolves; pre-bundled into .vite/deps it points nowhere (HTML fallback)
	optimizeDeps: { exclude: [ 'three/addons/loaders/KTX2Loader.js' ] },
	// polling: native file events are unreliable on some Windows / mapped drives
	// Settings/ and Video/Captures/ are written by the dev server itself: don't reload the page when they change
	server: { open: false, watch: { usePolling: true, interval: 300, ignored: [ '**/Settings/**', '**/Video/Captures/**' ] } }
} ) );
