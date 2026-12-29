@echo off
setlocal
cd /d "%~dp0"

echo.
echo  LOCAL CCTV - INSTALL
echo  ====================
echo.

where cargo >nul 2>nul
if errorlevel 1 (
  echo ERROR: Rust and Cargo are not installed or not on PATH.
  echo Install Rust from https://www.rust-lang.org/tools/install, then retry.
  exit /b 1
)

echo Building the Rust backend...
call cargo build --manifest-path backend\Cargo.toml --release --locked
if errorlevel 1 (
  echo ERROR: Rust backend build failed. On Windows, install the Visual Studio C++ Build Tools workload.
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

echo.
echo Installation completed.
echo Run start.bat to launch Local CCTV.
exit /b 0
