import { h } from './Panel.js';

const isGlb = ( name ) => /\.glb$/i.test( name );
const byPath = new Intl.Collator( undefined, { numeric: true, sensitivity: 'base' } );

/**
 * The files in a drop, folders walked recursively: [ { file, path } ], path relative to what was
 * dropped. The entries are only readable during the drop event, so call it synchronously there.
 */
export async function readDrop( dataTransfer ) {

	const entries = [ ...dataTransfer.items ].map( ( item ) => item.webkitGetAsEntry?.() ).filter( Boolean );
	const files = [];
	const walk = async ( entry, path ) => {

		if ( entry.isFile ) {

			files.push( { file: await new Promise( ( resolve, reject ) => entry.file( resolve, reject ) ), path } );
			return;

		}

		// readEntries returns at most 100 at a time, and an empty list at the end
		const reader = entry.createReader();
		for ( ;; ) {

			const batch = await new Promise( ( resolve, reject ) => reader.readEntries( resolve, reject ) );
			if ( ! batch.length ) break;
			for ( const e of batch ) await walk( e, `${path}/${e.name}` );

		}

	};

	for ( const e of entries ) await walk( e, e.name );
	return { files, folder: entries.length === 1 && entries[ 0 ].isDirectory ? entries[ 0 ].name : null };

}

/**
 * The list of .glb files in a local folder (subfolders included), previewed one at a time: click a
 * row, or step with prev / next. `onPick( entry )` loads one; main.js reports back with
 * `select( url )` and `setError( url, message )`.
 */
export class FolderBrowser {

	constructor( el, { onPick } ) {

		this.el = el;
		this.onPick = onPick;
		this.entries = []; // { url (blob), name, path, size, error, row }
		this.current = null;

		// webkitdirectory: in every browser, unlike showDirectoryPicker
		this.input = h( 'input', { type: 'file', webkitdirectory: true, hidden: true, onchange: () => {

			const files = [ ...this.input.files ].map( ( file ) => ( { file, path: file.webkitRelativePath || file.name } ) );
			this.input.value = '';
			if ( files.length ) this.open( files, files[ 0 ].path.split( '/' )[ 0 ] );

		} } );
		el.after( this.input );

	}

	browse() {

		this.input.click();

	}

	/** Lists the .glb files among `files` ([ { file, path } ]) and loads the first. */
	open( files, title ) {

		const prefix = `${title}/`;
		this.title = title;
		this.entries = files.filter( ( { file } ) => isGlb( file.name ) ).map( ( { file, path } ) => ( {
			url: URL.createObjectURL( file ),
			name: file.name.replace( /\.glb$/i, '' ).replace( /[_-]+/g, ' ' ),
			path: path.startsWith( prefix ) ? path.slice( prefix.length ) : path,
			size: file.size,
			error: null
		} ) ).sort( ( a, b ) => byPath.compare( a.path, b.path ) );
		this.current = null;
		this.el.hidden = false;
		this.render();
		if ( this.entries.length ) this.onPick( this.entries[ 0 ] );

	}

	close() {

		this.entries = [];
		this.current = null;
		this.el.hidden = true;

	}

	/** Next (1) or previous (-1) file, wrapping around. */
	step( direction ) {

		const n = this.entries.length;
		if ( ! n ) return;
		const i = this.entries.indexOf( this.current );
		this.onPick( this.entries[ i < 0 ? ( direction > 0 ? 0 : n - 1 ) : ( i + direction + n ) % n ] );

	}

	/** Highlights the file being shown (none when the character came from elsewhere). */
	select( url ) {

		this.current = this.entries.find( ( e ) => e.url === url ) ?? null;
		this.update();
		this.current?.row.scrollIntoView( { block: 'nearest' } );

	}

	setError( url, message ) {

		const entry = this.entries.find( ( e ) => e.url === url );
		if ( ! entry ) return;
		entry.error = message;
		this.update();

	}

	render() {

		const n = this.entries.length;
		for ( const e of this.entries ) {

			const slash = e.path.lastIndexOf( '/' );
			e.meta = h( 'span', { class: 'clip-meta' } );
			e.row = h( 'button', { class: 'clip', title: e.path, onclick: () => this.onPick( e ) },
				h( 'span', { class: 'clip-name' }, e.path.slice( slash + 1 ).replace( /\.glb$/i, '' ),
					slash > 0 ? h( 'span', { class: 'folder-path' }, e.path.slice( 0, slash ) ) : null ),
				e.meta );

		}

		this.count = h( 'output' );
		this.el.replaceChildren(
			h( 'div', { class: 'folder-head' },
				h( 'span', { class: 'folder-title', title: this.title }, this.title ),
				h( 'button', { title: 'Close the folder', 'aria-label': 'Close the folder', onclick: () => this.close() }, '✕' ) ),
			n ? h( 'div', { class: 'folder-nav' },
				h( 'button', { title: 'Previous (←)', 'aria-label': 'Previous file', onclick: () => this.step( - 1 ) }, '‹' ),
				this.count,
				h( 'button', { title: 'Next (→)', 'aria-label': 'Next file', onclick: () => this.step( 1 ) }, '›' ) ) : '',
			n ? h( 'div', { class: 'folder-list' }, this.entries.map( ( e ) => e.row ) )
				: h( 'p', { class: 'hint' }, 'No .glb files in this folder.' )
		);
		this.update();

	}

	update() {

		if ( ! this.entries.length ) return;
		const i = this.entries.indexOf( this.current );
		this.count.textContent = `${i < 0 ? '–' : i + 1} / ${this.entries.length}`;
		for ( const e of this.entries ) {

			e.row.classList.toggle( 'active', e === this.current );
			e.row.setAttribute( 'aria-pressed', String( e === this.current ) );
			e.row.title = e.error ? `${e.path}\n${e.error}` : e.path;
			e.meta.classList.toggle( 'error', !! e.error );
			e.meta.textContent = e.error ? 'failed' : `${( e.size / 1048576 ).toFixed( 1 )} MB`;

		}

	}

}
