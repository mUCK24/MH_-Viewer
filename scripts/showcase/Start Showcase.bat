@echo off
rem Opens the character showcase: serves this folder on http://localhost and opens the browser.
rem Close this window to stop it. Needs Chrome or Edge (WebGPU).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1"
