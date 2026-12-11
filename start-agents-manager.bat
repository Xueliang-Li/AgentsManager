@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 24+ is required to run AgentsManager.
  pause
  exit /b 1
)

if not defined PORT set PORT=3847
echo Open http://127.0.0.1:%PORT% after the server starts.
node src\server.js
if errorlevel 1 pause
endlocal
