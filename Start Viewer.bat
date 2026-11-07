@echo off
rem Double-click to start the character viewer: runs the Vite dev server and opens it in the
rem default browser (needs WebGPU: Chrome / Edge). Close this window to stop the server.
title Character Viewer
cd /d "%~dp0"

where npm >nul 2>nul || (
	echo Node.js is not installed: get it from https://nodejs.org
	pause
	exit /b 1
)

if not exist node_modules (
	echo Installing dependencies...
	call npm install || ( pause & exit /b 1 )
)

call npx vite --open
pause
