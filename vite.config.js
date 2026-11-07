import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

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
 * Dev only: an external character library, one character per folder (e.g. the MH2Web viewer's
 * public/ folder). Each folder's full .glb (not *_Lite.glb) is listed by `virtual:character-library`
 * and served from /__characters/<folder>/<file>. Folders without a full .glb, or whose
 * character.json says `hidden`, are skipped. Set CHARACTER_LIBRARY to use another folder.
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

export default defineConfig( {
	plugins: [ settingsWriter(), characterLibrary() ],
	// Models/*.glb are discovered with import.meta.glob and emitted as hashed assets.
	assetsInclude: [ '**/*.glb', '**/*.gltf', '**/*.fbx' ],
	build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
	// polling: native file events are unreliable on some Windows / mapped drives
	// Settings/ is written by the dev server itself: don't reload the page when it changes
	server: { open: false, watch: { usePolling: true, interval: 300, ignored: [ '**/Settings/**' ] } }
} );
