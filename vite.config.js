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

export default defineConfig( {
	plugins: [ settingsWriter() ],
	// Models/*.glb are discovered with import.meta.glob and emitted as hashed assets.
	assetsInclude: [ '**/*.glb', '**/*.gltf', '**/*.fbx' ],
	build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
	// polling: native file events are unreliable on some Windows / mapped drives
	// Settings/ is written by the dev server itself: don't reload the page when it changes
	server: { open: false, watch: { usePolling: true, interval: 300, ignored: [ '**/Settings/**' ] } }
} );
