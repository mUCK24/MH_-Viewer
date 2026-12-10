/**
 * The viewer runs in one of two modes, switched from the top bar (Viewer | Testing):
 *
 * - viewer:  the normal viewer. Config Settings/Default.json, opens DEFAULTS.model.
 * - testing: the test bench. Its own config, Settings/Testing.json (starts as a copy of Default.json
 *            until the first Save), opens DEFAULTS.testModel and shows the test tools (Look >
 *            Head maps, Look > Lights with the 3D gizmo).
 *
 * So lighting and shader tuning in testing never changes the normal viewer, and back. The mode
 * comes from ?mode=viewer|testing, else what was picked last in this browser; switching reloads.
 */
const KEY = 'viewerMode';
const MODES = [ 'viewer', 'testing' ];

function readMode() {

	const param = new URLSearchParams( location.search ).get( 'mode' );
	if ( MODES.includes( param ) ) return param;
	try {

		const stored = localStorage.getItem( KEY );
		if ( MODES.includes( stored ) ) return stored;

	} catch {}

	return 'viewer';

}

export const MODE = readMode();
export const TESTING = MODE === 'testing';

/** Switches mode: remembered in this browser, and the page reloads with the other config. */
export function switchMode( mode ) {

	if ( ! MODES.includes( mode ) || mode === MODE ) return;
	try {

		localStorage.setItem( KEY, mode );

	} catch {}

	const url = new URL( location.href );
	url.searchParams.set( 'mode', mode );
	location.href = url.href;

}
