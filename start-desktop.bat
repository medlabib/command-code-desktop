@echo off
title Command Code UI (Desktop)
REM If node_modules\electron is missing its binary, run:  npm install   (once)
if not exist "%~dp0node_modules\.bin\electron.cmd" (
  echo Electron is not installed yet. Run this once in the app folder:
  echo   npm install
  pause
  exit /b 1
)
node "%~dp0scripts\ensure-build.js"
if errorlevel 1 (
  echo Build failed. See output above. You can also run the web UI instead: start.bat
  pause
  exit /b 1
)
node_modules\.bin\electron.cmd "%~dp0"
pause