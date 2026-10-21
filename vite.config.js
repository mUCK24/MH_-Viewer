import { defineConfig } from 'vite';

export default defineConfig( {
	// Models/*.glb are discovered with import.meta.glob and emitted as hashed assets.
	assetsInclude: [ '**/*.glb', '**/*.gltf', '**/*.fbx' ],
	build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
	// polling: native file events are unreliable on some Windows / mapped drives
	server: { open: false, watch: { usePolling: true, interval: 300 } }
} );
