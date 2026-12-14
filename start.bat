@echo off
title Command Code UI
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found on PATH. Install Node 18+ from https://nodejs.org then re-run.
  pause
  exit /b 1
)
node "%~dp0scripts\ensure-build.js"
if errorlevel 1 (
  echo Build failed. See output above. The no-build fallback shell will be served instead.
)
node "%~dp0server.js" %*
pause