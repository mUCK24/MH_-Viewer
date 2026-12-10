Character Showcase
==================

Windows: double-click "Start Showcase.bat". It opens the showcase in your browser
(served from this folder on http://localhost). Close the black window to stop it.

Use Chrome or Edge (WebGPU). Opening index.html directly from the folder does not work:
browsers block the page's scripts on a file:// page.

The showcase comes without characters. Click "Open character..." (or "+ Character") and pick a
character file (.glb) exported from the viewer, or drag the file onto the page. Open several to
switch between them. "Config..." (or dropping a .json) swaps the look/lighting config for one saved
from the viewer; the built-in one is the Testing config (characters stand in the A-pose).

Controls
  Drag            orbit the camera
  Scroll          zoom
  Right-drag      pan
  1 / 2 / 3       full body / upper body / face
  Left / Right    previous / next character
  T               turntable
  P               screenshot (PNG)
  F               fullscreen
  O               open a character file

The folder can also be uploaded as-is to any static web host (an internal server,
SharePoint site hosting, GitHub Pages, ...) and opened from its URL.
