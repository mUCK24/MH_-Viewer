# Serves the showcase folder (this script's folder) on http://localhost:<port>/ and opens it in the
# default browser. Nothing to install: plain Windows PowerShell. Close the window to stop it.
# -NoBrowser: serve without opening the browser.
param( [switch] $NoBrowser )

$root = $PSScriptRoot
$types = @{
	'.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript'; '.mjs' = 'text/javascript'
	'.css' = 'text/css'; '.json' = 'application/json'; '.wasm' = 'application/wasm'
	'.glb' = 'model/gltf-binary'; '.gltf' = 'model/gltf+json'; '.ktx2' = 'image/ktx2'
	'.png' = 'image/png'; '.jpg' = 'image/jpeg'; '.jpeg' = 'image/jpeg'; '.webp' = 'image/webp'
	'.svg' = 'image/svg+xml'; '.hair' = 'application/octet-stream'
}

$listener = $null
foreach ( $port in 8080, 8081, 8090, 5180, 5190 ) {

	try {

		$l = New-Object System.Net.HttpListener
		$l.Prefixes.Add( "http://localhost:$port/" )
		$l.Start()
		$listener = $l
		break

	} catch { }

}

if ( -not $listener ) { Write-Host 'Could not open a local port (8080-8090 in use?).'; Read-Host 'Press Enter to close'; exit 1 }

$url = $listener.Prefixes | Select-Object -First 1
Write-Host "Character showcase running at $url"
Write-Host 'Open it in Chrome or Edge. Close this window to stop.'
if ( -not $NoBrowser ) { Start-Process $url }

while ( $listener.IsListening ) {

	$ctx = $listener.GetContext()
	$res = $ctx.Response
	try {

		$rel = [Uri]::UnescapeDataString( $ctx.Request.Url.AbsolutePath ).TrimStart( '/' )
		if ( $rel -eq '' ) { $rel = 'index.html' }
		$file = [IO.Path]::GetFullPath( ( Join-Path $root $rel ) )
		if ( -not $file.StartsWith( $root + [IO.Path]::DirectorySeparatorChar ) -or -not ( Test-Path -LiteralPath $file -PathType Leaf ) ) {

			$res.StatusCode = 404

		} else {

			$ext = [IO.Path]::GetExtension( $file ).ToLower()
			$res.ContentType = if ( $types.ContainsKey( $ext ) ) { $types[ $ext ] } else { 'application/octet-stream' }
			$stream = [IO.File]::OpenRead( $file )
			try {

				$res.ContentLength64 = $stream.Length
				$stream.CopyTo( $res.OutputStream )

			} finally { $stream.Close() }

		}

	} catch { } finally { try { $res.Close() } catch { } }

}
