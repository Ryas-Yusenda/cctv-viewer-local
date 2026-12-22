@echo off
setlocal
cd /d "%~dp0"

echo.
echo  LOCAL CCTV - INSTALL
echo  ====================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Node.js is not installed or not on PATH.
  echo Install Node.js 22 or 24 LTS, then run install.bat again.
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo ERROR: npm is not installed or not on PATH.
  exit /b 1
)

for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%V
if "%NODE_MAJOR%"=="22" goto node_supported
if "%NODE_MAJOR%"=="24" goto node_supported
echo ERROR: Node.js 22 or 24 LTS is required for the native SQLite dependency.
echo Current Node.js major version: %NODE_MAJOR%. Install Node.js 22 or 24 LTS, then retry.
exit /b 1

:node_supported

echo Installing backend dependencies...
call npm --prefix backend ci
if errorlevel 1 (
  echo ERROR: Backend dependency installation failed.
  exit /b 1
)

echo Installing frontend dependencies...
call npm --prefix frontend ci
if errorlevel 1 (
  echo ERROR: Frontend dependency installation failed.
  exit /b 1
)

echo Downloading the official MediaMTX Windows release...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\download-mediamtx.ps1"
if errorlevel 1 (
  echo ERROR: MediaMTX download or installation failed.
  exit /b 1
)

echo Building the production dashboard...
call npm --prefix frontend run build
if errorlevel 1 (
  echo ERROR: Frontend build failed.
  exit /b 1
)

if not exist "%~dp0data" mkdir "%~dp0data"
echo Initializing the local database and credential key...
pushd "%~dp0backend"
node -e "import('./src/database.js')"
if errorlevel 1 (
  popd
  echo ERROR: Local storage initialization failed.
  exit /b 1
)
popd

echo.
echo Installation completed.
echo Run start.bat to launch Local CCTV.
exit /b 0
