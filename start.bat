@echo off
setlocal
cd /d "%~dp0"

echo.
echo  LOCAL CCTV - START
echo  ==================

if not defined PORT for /f "usebackq delims=" %%I in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-port.ps1"`) do set "APP_PORT=%%I"
if defined PORT set "APP_PORT=%PORT%"
if not defined APP_PORT set "APP_PORT=8000"
for /f "usebackq delims=" %%I in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-scheme.ps1"`) do set "APP_SCHEME=%%I"
if not defined APP_SCHEME set "APP_SCHEME=http"
set "APP_URL=%APP_SCHEME%://127.0.0.1:%APP_PORT%"

powershell -NoProfile -Command "try { $r=Invoke-RestMethod -Uri '%APP_URL%/api/health' -TimeoutSec 2; if ($r.success -and $r.data.status -eq 'ok' -and $r.data.mediaMtx -eq 'online') { exit 0 }; exit 1 } catch { exit 1 }"
if not errorlevel 1 (
  echo Local CCTV is already responding at %APP_SCHEME%://localhost:%APP_PORT%
  exit /b 0
)

if not exist "%~dp0backend\node_modules" (
  echo ERROR: Dependencies are missing. Run install.bat first.
  exit /b 1
)
if not exist "%~dp0mediamtx\mediamtx.exe" (
  echo ERROR: MediaMTX is missing. Run install.bat first.
  exit /b 1
)
for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%V
if not "%NODE_MAJOR%"=="22" if not "%NODE_MAJOR%"=="24" (
  echo ERROR: Node.js 22 or 24 LTS is required for the native SQLite dependency.
  echo Current Node.js major version: %NODE_MAJOR%. Install Node.js 22 or 24 LTS, then retry.
  exit /b 1
)
if not exist "%~dp0backend\node_modules\express\package.json" (
  echo ERROR: Backend dependencies are incomplete. Run install.bat first.
  exit /b 1
)
if not exist "%~dp0backend\node_modules\better-sqlite3\build\Release\better_sqlite3.node" (
  echo ERROR: The native SQLite module is missing. Run install.bat with Node.js 22 or 24 LTS.
  exit /b 1
)

if not exist "%~dp0data" mkdir "%~dp0data"
start "Local CCTV Backend" /min cmd /c "cd /d ""%~dp0backend"" && node src/server.js > ""%~dp0data\backend-startup.log"" 2>&1"

set "READY="
for /L %%I in (1,1,20) do (
  if not defined READY (
    powershell -NoProfile -Command "try { $r=Invoke-RestMethod -Uri '%APP_URL%/api/health' -TimeoutSec 2; if ($r.success -and $r.data.status -eq 'ok' -and $r.data.mediaMtx -eq 'online') { exit 0 }; exit 1 } catch { exit 1 }"
    if not errorlevel 1 set "READY=1"
    if not defined READY powershell -NoProfile -Command "Start-Sleep -Seconds 1"
  )
)

if not defined READY (
  echo ERROR: Backend or MediaMTX did not become ready. Check the startup output below and verify ports.
  if exist "%~dp0data\backend-startup.log" (
    echo.
    echo Recent backend startup output:
    powershell -NoProfile -Command "Get-Content -LiteralPath '%~dp0data\backend-startup.log' -Tail 40"
  )
  exit /b 1
)

for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$a=Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -like '10.*' -or $_.IPAddress -like '192.168.*' -or $_.IPAddress -like '172.16.*' -or $_.IPAddress -like '172.17.*' -or $_.IPAddress -like '172.18.*' -or $_.IPAddress -like '172.19.*' -or $_.IPAddress -like '172.20.*' -or $_.IPAddress -like '172.21.*' -or $_.IPAddress -like '172.22.*' -or $_.IPAddress -like '172.23.*' -or $_.IPAddress -like '172.24.*' -or $_.IPAddress -like '172.25.*' -or $_.IPAddress -like '172.26.*' -or $_.IPAddress -like '172.27.*' -or $_.IPAddress -like '172.28.*' -or $_.IPAddress -like '172.29.*' -or $_.IPAddress -like '172.30.*' -or $_.IPAddress -like '172.31.*' }; $a | Select-Object -First 1 -ExpandProperty IPAddress"`) do set "LAN_IP=%%I"

echo.
echo Local CCTV is running.
echo   This PC: %APP_SCHEME%://localhost:%APP_PORT%
if defined LAN_IP (
  echo   LAN:     %APP_SCHEME%://%LAN_IP%:%APP_PORT%
) else (
  echo   LAN IP could not be detected. Run ipconfig to find this PC's address.
)
echo Keep this PC on and run stop.bat when finished.
exit /b 0
