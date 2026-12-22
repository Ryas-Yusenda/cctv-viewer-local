const { app, BrowserWindow, dialog, Menu, nativeImage, shell, Tray } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (!app.requestSingleInstanceLock()) process.exit(0);

app.setPath('userData', path.join(app.getPath('appData'), 'Local CCTV'));
app.setAppUserModelId('com.localcctv.viewer');

const hiddenAtLaunch = process.argv.includes('--hidden');
const projectDirectory = app.isPackaged
  ? path.join(process.resourcesPath, 'app-runtime')
  : path.resolve(__dirname, '..');
const backendDirectory = path.join(projectDirectory, 'backend');
const dataDirectory = path.join(app.getPath('userData'), 'data');
const logDirectory = path.join(app.getPath('userData'), 'logs');
const logPath = path.join(logDirectory, 'backend.log');
const portValue = process.env.LOCAL_CCTV_PORT || '8000';
const port = Number(portValue);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('LOCAL_CCTV_PORT must be a valid port number.');
}

const appUrl = `http://127.0.0.1:${port}`;
let tray;
let mainWindow;
let backendProcess;
let backendLog;
let startupTask;
let quitting = false;

function isBackendRunning() {
  return Boolean(backendProcess?.pid && backendProcess.exitCode === null);
}

function refreshTrayMenu() {
  if (!tray) return;
  const isRunning = isBackendRunning();
  const autostartEnabled = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    {
      label: 'Mulai otomatis saat masuk Windows',
      type: 'checkbox',
      checked: autostartEnabled,
      click: (item) => {
        app.setLoginItemSettings({
          openAtLogin: item.checked,
          path: app.getPath('exe'),
          args: app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden']
        });
        refreshTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: 'Mulai Local CCTV',
      enabled: !isRunning,
      click: () => void startBackend().catch(showStartupError)
    },
    {
      label: 'Hentikan Local CCTV',
      enabled: isRunning,
      click: () => void stopBackend().catch(showStopError)
    },
    {
      label: 'Buka Local CCTV',
      click: () => void openApplication().catch(showStartupError)
    },
    { type: 'separator' },
    {
      label: 'Tampilkan Log',
      click: () => {
        void shell.openPath(logPath).then((error) => {
          if (error) dialog.showErrorBox('Log Local CCTV', error);
        });
      }
    },
    { type: 'separator' },
    {
      label: 'Keluar',
      click: () => void quitApplication()
    }
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(isRunning ? 'Local CCTV sedang berjalan' : 'Local CCTV berhenti');
}

function showStartupError(error) {
  dialog.showErrorBox('Local CCTV gagal dijalankan', error instanceof Error ? error.message : String(error));
}

function showStopError(error) {
  dialog.showErrorBox('Local CCTV gagal dihentikan', error instanceof Error ? error.message : String(error));
}

function getServiceEnvironment() {
  return {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDirectory,
    DATABASE_PATH: path.join(dataDirectory, 'cameras.sqlite'),
    MEDIAMTX_CONFIG: path.join(dataDirectory, 'mediamtx.yml'),
    MEDIAMTX_PATH: path.join(projectDirectory, 'mediamtx', 'mediamtx.exe')
  };
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function checkBackendHealth() {
  const response = await fetch(`${appUrl}/api/health`, { signal: AbortSignal.timeout(1200) });
  if (!response.ok) return null;
  const result = await response.json();
  return result.success && result.data?.status === 'ok' ? result.data : null;
}

function ownsBackendPid(child) {
  if (!child.pid || child.exitCode !== null) return false;
  try {
    return fs.readFileSync(path.join(dataDirectory, 'backend.pid'), 'utf8').trim() === String(child.pid);
  } catch {
    return false;
  }
}

async function startBackend() {
  if (isBackendRunning()) return;
  if (startupTask) return startupTask;

  startupTask = (async () => {
    fs.mkdirSync(dataDirectory, { recursive: true });
    fs.mkdirSync(logDirectory, { recursive: true });
    fs.appendFileSync(logPath, `\n[${new Date().toISOString()}] Starting Local CCTV\n`);

    const nodeExecutable = app.isPackaged
      ? path.join(process.resourcesPath, 'node-runtime', 'node.exe')
      : (process.env.LOCAL_CCTV_NODE_PATH || 'node');
    if (app.isPackaged && !fs.existsSync(nodeExecutable)) {
      throw new Error('The bundled Node.js runtime is missing. Reinstall Local CCTV.');
    }

    const child = spawn(nodeExecutable, ['src/server.js'], {
      cwd: backendDirectory,
      windowsHide: true,
      env: getServiceEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    backendProcess = child;
    backendLog = fs.createWriteStream(logPath, { flags: 'a' });
    child.stdout.pipe(backendLog, { end: false });
    child.stderr.pipe(backendLog, { end: false });
    child.once('close', (code, signal) => {
      child.stdout.unpipe(backendLog);
      child.stderr.unpipe(backendLog);
      backendLog?.end();
      backendLog = null;
      if (backendProcess === child) backendProcess = null;
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] Local CCTV exited (${signal || code})\n`);
      refreshTrayMenu();
    });
    child.once('error', (error) => {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] Could not start backend: ${error.message}\n`);
      refreshTrayMenu();
    });
    refreshTrayMenu();

    let health;
    for (let attempt = 0; attempt < 70; attempt += 1) {
      if (child.exitCode !== null) {
        throw new Error(`The Local CCTV service stopped during startup. Check the log at:\n${logPath}`);
      }
      try {
        health = await checkBackendHealth();
        if (health && ownsBackendPid(child)) break;
        health = null;
      } catch {
        if (child.pid === undefined) {
          throw new Error(`The Local CCTV service could not start. Check the log at:\n${logPath}`);
        }
      }
      await wait(500);
    }

    if (!health) {
      throw new Error(`The Local CCTV service did not become ready. Check the log at:\n${logPath}`);
    }
    if (health.mediaMtx !== 'online') {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] Warning: MediaMTX is not online.\n`);
    }
    refreshTrayMenu();
  })();

  try {
    await startupTask;
  } finally {
    startupTask = null;
  }
}

async function waitForBackendExit(child, timeoutMs) {
  if (child.exitCode !== null) return true;
  return Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    wait(timeoutMs).then(() => false)
  ]);
}

async function stopBackend() {
  const child = backendProcess;
  if (!child || child.exitCode !== null) return;

  let requestError;
  try {
    const response = await fetch(`${appUrl}/api/internal/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) requestError = new Error(`Shutdown request returned HTTP ${response.status}.`);
  } catch (error) {
    requestError = error;
  }

  if (!await waitForBackendExit(child, 10000)) {
    throw new Error(`The Local CCTV service did not stop safely.${requestError ? ` ${requestError.message}` : ''}`);
  }
  refreshTrayMenu();
}

async function createMainWindow() {
  if (!isBackendRunning()) await startBackend();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#171411',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== appUrl) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (new URL(url).origin !== appUrl) return { action: 'deny' };
    return { action: 'allow' };
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  await mainWindow.loadURL(appUrl);
}

async function openApplication() {
  await createMainWindow();
}

async function quitApplication() {
  if (quitting) return;
  try {
    await stopBackend();
    quitting = true;
    app.quit();
  } catch (error) {
    showStopError(error);
  }
}

app.on('second-instance', () => {
  void openApplication().catch(showStartupError);
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  fs.mkdirSync(logDirectory, { recursive: true });
  const iconPath = path.join(projectDirectory, 'build', 'icon.ico');
  const packagedIconPath = path.join(projectDirectory, 'icon.ico');
  const icon = fs.existsSync(packagedIconPath)
    ? nativeImage.createFromPath(packagedIconPath)
    : fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty();
  const trayIcon = icon.isEmpty()
    ? nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#795e4c"/><path d="M7 10h14v10H7zm14 3 6-3v10l-6-3M12 20v5m-3 0h8" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>').toString('base64')}`)
    : icon;
  tray = new Tray(trayIcon);
  tray.on('click', () => void openApplication().catch(showStartupError));
  refreshTrayMenu();

  try {
    await startBackend();
    if (!hiddenAtLaunch) await openApplication();
  } catch (error) {
    showStartupError(error);
  }
});

