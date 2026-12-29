@echo off
setlocal
cd /d "%~dp0"

if not exist "%~dp0data\backend.pid" (
  echo No Local CCTV backend PID file found. No process was stopped.
  exit /b 0
)
for /f "usebackq delims=" %%P in ("%~dp0data\backend.pid") do set "APP_PID=%%P"
if not defined APP_PID (
  echo Local CCTV PID file is invalid. No process was stopped.
  exit /b 1
)
if not defined PORT for /f "usebackq delims=" %%I in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-port.ps1"`) do set "APP_PORT=%%I"
if defined PORT set "APP_PORT=%PORT%"
if not defined APP_PORT set "APP_PORT=8000"
for /f "usebackq delims=" %%I in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-scheme.ps1"`) do set "APP_SCHEME=%%I"
if not defined APP_SCHEME set "APP_SCHEME=http"
set "APP_URL=%APP_SCHEME%://127.0.0.1:%APP_PORT%"
set "APP_BACKEND_EXE=%~dp0backend\target\release\local-cctv-backend.exe"

powershell -NoProfile -Command "$p=Get-CimInstance Win32_Process -Filter 'ProcessId=%APP_PID%'; if (-not $p -or $p.Name -ne 'local-cctv-backend.exe' -or $p.ExecutablePath -ne '%APP_BACKEND_EXE%') { exit 1 }; try { $h=Invoke-RestMethod -Uri '%APP_URL%/api/health' -TimeoutSec 3; if (-not $h.success -or $h.data.status -ne 'ok') { exit 1 }; Invoke-RestMethod -Uri '%APP_URL%/api/internal/shutdown' -Method Post -TimeoutSec 3 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo The PID or health check did not match Local CCTV. No process was stopped.
  exit /b 0
)

echo Shutdown requested. Waiting for the backend and its MediaMTX child to stop...
set "STOPPED="
for /L %%I in (1,1,10) do (
  if not exist "%~dp0data\backend.pid" set "STOPPED=1"
  if not defined STOPPED timeout /t 1 /nobreak >nul
)
if not defined STOPPED (
  echo Shutdown is taking longer than expected. No unrelated process was terminated.
) else (
  echo Local CCTV stopped.
)
exit /b 0
