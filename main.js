const { app, BrowserWindow, ipcMain, dialog, shell, session, Menu } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { execFile, spawn } = require('child_process');
const readline = require('readline');
const crypto = require('crypto');
const QRCode = require('qrcode');
const ffmpegPath = require('ffmpeg-static');

// ─── License / Trial ──────────────────────────────────────────────────────────
// ⚠️  Replace this URL with your Railway app URL after deployment.
const LICENSE_SERVER_URL = 'https://packingrecorder.com';
const TRIAL_DAYS = 14;
const TRIAL_OFFLINE_GRACE_MS   = 60 * 60 * 1000;       // 1 hour
const LICENSE_OFFLINE_GRACE_MS = 24 * 60 * 60 * 1000;  // 24-hour grace window for licensed users before blocking access
const LICENSE_PATH = path.join(app.getPath('userData'), 'license.json');

function getLicenseData() {
  try {
    if (fs.existsSync(LICENSE_PATH)) return JSON.parse(fs.readFileSync(LICENSE_PATH, 'utf8'));
  } catch (_) {}
  return {};
}

function saveLicenseData(data) {
  fs.writeFileSync(LICENSE_PATH, JSON.stringify(data, null, 2), 'utf8');
}

function appendAppLog(line) {
  try {
    const logPath = path.join(app.getPath('userData'), 'app.log');
    try {
      const stats = fs.statSync(logPath);
      if (stats.size > 2 * 1024 * 1024) {
        try { fs.renameSync(logPath, logPath + '.old'); } catch (_) {}
      }
    } catch (_) {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch (_) {}
}

ipcMain.on('log-client-event', (event, message) => {
  appendAppLog(`[renderer] ${String(message).slice(0, 2000)}`);
});

/**
 * Pre-login fallback only — used when user is not yet logged in.
 * Returns { daysLeft, expired } based on local firstLaunchDate.
 * Once logged in, trial is owned entirely by the server (users.created_at).
 */
function getLocalTrialInfo() {
  let data = getLicenseData();
  if (!data.firstLaunchDate) {
    data.firstLaunchDate = Date.now();
    saveLicenseData(data);
  }
  const daysElapsed = Math.floor((Date.now() - data.firstLaunchDate) / 86400000);
  const daysLeft = Math.max(0, TRIAL_DAYS - daysElapsed);
  return { daysLeft, expired: daysLeft === 0 };
}

/** Makes an authenticated request to the license server. Returns parsed JSON. */
function serverRequest(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const url = new URL(urlPath, LICENSE_SERVER_URL);
    const isHttps = url.protocol === 'https:';
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + (url.search || ''),
      method,
      headers,
    };
    const transport = isHttps ? https : http;
    const req = transport.request(options, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch (_) { reject(new Error('Invalid server response')); }
      });
    });
    req.setTimeout(12000, () => { req.destroy(); reject(new Error('Request timeout')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// IPC: get trial + account/license status
ipcMain.handle('get-license-status', async () => {
  const data = getLicenseData();

  // Not logged in — use local trial info for pre-login UI display only
  if (!data.token) {
    const trial = getLocalTrialInfo();
    return {
      loggedIn: false,
      licensed: false,
      trialDaysLeft: trial.daysLeft,
      trialExpired: trial.expired,
      offlineTrialExpired: false,
      username: null,
      role: null,
    };
  }

  // Logged in — call /me to refresh token and get server-authoritative trial + license status
  let networkError = false;
  try {
    const resp = await serverRequest('GET', '/me', null, data.token);
    if (resp.status === 401) {
      // Token expired — log out silently
      delete data.token;
      delete data.username;
      delete data.role;
      delete data.licenseExpiresAt;
      delete data.trialDaysLeft;
      delete data.trialExpired;
      delete data.trialCachedAt;
      delete data.licenseCachedAt;
      saveLicenseData(data);
      const trial = getLocalTrialInfo();
      return {
        loggedIn: false,
        licensed: false,
        trialDaysLeft: trial.daysLeft,
        trialExpired: trial.expired,
        offlineTrialExpired: false,
        username: null,
        role: null,
      };
    }
    if (resp.status === 403) {
      // Account suspended — clear token locally so user must log in again after unban
      delete data.token;
      delete data.username;
      delete data.role;
      delete data.licenseExpiresAt;
      delete data.trialDaysLeft;
      delete data.trialExpired;
      delete data.trialCachedAt;
      delete data.licenseCachedAt;
      saveLicenseData(data);
      return {
        loggedIn: false,
        suspended: true,
        licensed: false,
        trialDaysLeft: 0,
        trialExpired: false,
        offlineTrialExpired: false,
        username: null,
        role: null,
      };
    }
    const me = resp.body;
    // Save refreshed token + latest server-authoritative values
    data.token          = me.token;
    data.username       = me.username;
    data.role           = me.role;
    data.licenseExpiresAt = me.licenseExpiresAt || null;
    data.trialDaysLeft  = me.trialDaysLeft;
    data.trialExpired   = me.trialExpired;
    data.hadLicense     = me.hadLicense ?? false;
    data.trialCachedAt  = Date.now();
    data.licenseCachedAt = Date.now();
    saveLicenseData(data);
  } catch (_) {
    // Network error — use cached values with grace window logic below
    networkError = true;
  }

  // Compute license state from cache
  const expiresAt = data.licenseExpiresAt ? new Date(data.licenseExpiresAt) : null;
  const licensed = !!(expiresAt && expiresAt > new Date());
  const licenseDaysLeft = licensed
    ? Math.ceil((expiresAt - new Date()) / 86400000)
    : 0;

  // Compute trial state from cache
  // For trial users offline: enforce 1-hour grace window
  let trialDaysLeft       = data.trialDaysLeft  ?? 0;
  let trialExpired        = data.trialExpired    ?? true;
  let offlineTrialExpired   = false;
  let offlineLicenseExpired = false;

  if (networkError) {
    if (!licensed) {
      // Trial user offline — enforce 1-hour grace
      const trialAge = Date.now() - (data.trialCachedAt || 0);
      if (trialAge >= TRIAL_OFFLINE_GRACE_MS) {
        trialExpired        = true;
        offlineTrialExpired = true;
      }
    } else {
      // Licensed user offline — enforce 24-hour grace
      // (licensed is true here, meaning expiresAt is still in the future)
      const licenseAge = Date.now() - (data.licenseCachedAt || 0);
      if (licenseAge >= LICENSE_OFFLINE_GRACE_MS) {
        // Grace exhausted — treat as offline-blocked (not a genuine expiry)
        offlineLicenseExpired = true;
      }
    }
  }

  // If offline license grace exhausted, override licensed state
  const effectiveLicensed = licensed && !offlineLicenseExpired;

  return {
    loggedIn: true,
    licensed: effectiveLicensed,
    licenseDaysLeft: effectiveLicensed ? licenseDaysLeft : 0,
    licenseExpiresAt: expiresAt ? expiresAt.toISOString() : null,
    trialDaysLeft,
    trialExpired,
    offlineTrialExpired,
    offlineLicenseExpired,
    hadLicense: data.hadLicense ?? false,
    username: data.username || null,
    role: data.role || 'user',
  };
});

/**
 * Reads a single value via execFile and resolves to a trimmed string or null.
 * @param {string} cmd - executable name
 * @param {string[]} args - arguments
 * @param {RegExp} pattern - regex with one capture group to extract the value
 */
function readHardwareValue(cmd, args, pattern) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout) => {
      if (err) { resolve(null); return; }
      const match = stdout.match(pattern);
      const value = match ? match[1].trim() : null;
      resolve(value && value.length > 0 ? value : null);
    });
  });
}

/**
 * Builds a multi-factor machine fingerprint by combining three independent
 * hardware/OS identifiers and hashing them with SHA-256.
 *
 * Sources (all three run in parallel):
 *   1. Windows MachineGuid  — HKLM\SOFTWARE\Microsoft\Cryptography
 *   2. CPU Processor ID     — wmic cpu get processorid
 *   3. System drive serial  — wmic logicaldisk where name="C:" get volumeserialnumber
 *
 * A user would need to spoof ALL THREE simultaneously to bypass the lock.
 * Returns null only if every source fails (e.g. non-Windows environment).
 */
function getMachineId() {
  const machineGuidP = readHardwareValue(
    'reg',
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    /MachineGuid\s+REG_SZ\s+(\S+)/i
  );
  const cpuIdP = readHardwareValue(
    'wmic',
    ['cpu', 'get', 'processorid', '/format:value'],
    /ProcessorId=(\S+)/i
  );
  const driveSerialP = readHardwareValue(
    'wmic',
    ['logicaldisk', 'where', 'name="C:"', 'get', 'volumeserialnumber', '/format:value'],
    /VolumeSerialNumber=(\S+)/i
  );

  return Promise.all([machineGuidP, cpuIdP, driveSerialP]).then(([guid, cpu, drive]) => {
    const parts = [guid, cpu, drive].filter(Boolean);
    if (parts.length === 0) return null;
    const combined = parts.join('|');
    return crypto.createHash('sha256').update(combined).digest('hex');
  });
}

// IPC: register a new account
ipcMain.handle('register', async (_, { username, email, password }) => {
  try {
    const machineId = await getMachineId();
    const resp = await serverRequest('POST', '/register', { username, email, password, machineId });
    if (resp.status !== 200 && resp.status !== 201) {
      return { success: false, error: resp.body.error || 'Registration failed.' };
    }
    const me = resp.body;
    const data = getLicenseData();
    data.token = me.token;
    data.username = me.username;
    data.role = me.role;
    data.licenseExpiresAt = me.licenseExpiresAt || null;
    saveLicenseData(data);
    return { success: true, username: me.username, role: me.role, licenseExpiresAt: me.licenseExpiresAt };
  } catch (err) {
    console.error('[register] error:', err.message);
    return { success: false, error: 'Could not connect to server. Check your internet connection.' };
  }
});

// IPC: log in to an existing account
ipcMain.handle('login', async (_, { email, password }) => {
  try {
    const resp = await serverRequest('POST', '/login', { email, password });
    if (resp.status !== 200) {
      return { success: false, error: resp.body.error || 'Login failed.' };
    }
    const me = resp.body;
    const data = getLicenseData();
    data.token = me.token;
    data.username = me.username;
    data.role = me.role;
    data.licenseExpiresAt = me.licenseExpiresAt || null;
    saveLicenseData(data);
    return { success: true, username: me.username, role: me.role, licenseExpiresAt: me.licenseExpiresAt };
  } catch (err) {
    return { success: false, error: 'Could not connect to server. Check your internet connection.' };
  }
});

// IPC: send a forgot-password request (no auth required)
ipcMain.handle('forgot-password', async (_, email) => {
  try {
    const resp = await serverRequest('POST', '/forgot-password', { email });
    if (resp.status === 200) return { success: true };
    return { success: false, error: resp.body.error || 'Request failed.' };
  } catch (_err) {
    return { success: false, error: 'Could not connect to server. Check your internet connection.' };
  }
});

// IPC: log out (clears stored token)
ipcMain.handle('logout', () => {  const data = getLicenseData();
  delete data.token;
  delete data.username;
  delete data.role;
  delete data.licenseExpiresAt;
  saveLicenseData(data);
});

// IPC: open the purchase page in the user's default browser (passes token as query param)
ipcMain.handle('open-purchase-page', () => {
  const data = getLicenseData();
  const token = data.token || '';
  shell.openExternal(`${LICENSE_SERVER_URL}/purchase.html?token=${encodeURIComponent(token)}`);
});

ipcMain.handle('open-external-url', (event, url) => {
  shell.openExternal(url);
});

// IPC: fetch live pricing from server — used to display dynamic prices in the buy overlay
ipcMain.handle('fetch-pricing', async (event, currency) => {
  try {
    const qs = currency ? `?currency=${encodeURIComponent(currency)}` : '';
    const resp = await serverRequest('GET', `/pricing${qs}`);
    if (resp.status === 200) return resp.body;
  } catch (_) {}
  return null;
});

// IPC: recover license — finds paid orders not yet applied and stacks them
ipcMain.handle('recover-license', async () => {
  const data = getLicenseData();
  if (!data.token) return { recovered: false, error: 'Not logged in.' };
  try {
    const resp = await serverRequest('POST', '/recover-license', {}, data.token);
    if (resp.status === 401) return { recovered: false, error: 'Session expired. Please log in again.' };
    const result = resp.body;
    if (result.recovered && result.licenseExpiresAt) {
      data.licenseExpiresAt = result.licenseExpiresAt;
      saveLicenseData(data);
    }
    return result;
  } catch (_) {
    return { recovered: false, error: 'Could not connect to server. Check your internet connection.' };
  }
});

ipcMain.handle('send-log', async () => {
  const data = getLicenseData();
  if (!data.token) return { success: false, error: 'notLoggedIn' };

  let log = '';
  try {
    const logPath = path.join(app.getPath('userData'), 'app.log');
    log = fs.readFileSync(logPath, 'utf8');
  } catch (_) {}
  if (!log.trim()) return { success: false, error: 'noLog' };
  const MAX_LOG = 1024 * 1024;
  if (log.length > MAX_LOG) log = log.slice(-MAX_LOG);

  try {
    const resp = await serverRequest('POST', '/send-log', {
      log,
      timestamp: new Date().toISOString(),
      version: app.getVersion(),
      platform: `${process.platform} ${process.arch}`,
      osRelease: process.getSystemVersion ? process.getSystemVersion() : '',
    }, data.token);

    if (resp.status === 200) {
      appendAppLog(`[support] log sent for ${resp.body.email || 'user'}`);
      return { success: true, email: resp.body.email, subject: resp.body.subject };
    }
    if (resp.status === 401) return { success: false, error: 'sessionExpired' };
    return { success: false, error: resp.body.error || 'sendFailed' };
  } catch (_) {
    return { success: false, error: 'network' };
  }
});

// ─── Settings ─────────────────────────────────────────────────────────────────
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function saveSettings(data) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 2), 'utf8');
}

const DEFAULT_VIDEOS_DIR = path.join(app.getPath('userData'), 'videos');

function getVideosDir() {
  const settings = loadSettings();
  const dir = settings.videosDir || DEFAULT_VIDEOS_DIR;
  // Validate: try to reach the root of the path; fall back if unavailable
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch (_) {
    // Saved path is unreachable — clear it and use default
    const settings2 = loadSettings();
    delete settings2.videosDir;
    saveSettings(settings2);
    fs.mkdirSync(DEFAULT_VIDEOS_DIR, { recursive: true });
    return DEFAULT_VIDEOS_DIR;
  }
}

let mainWindow;
// Map of stationId -> BrowserWindow for station windows
const stationWindows = new Map();

// ─── Scanner bridge (per-station scanner routing) ─────────────────────────────
// A small hidden helper process reads Windows Raw Input and emits
// {"type":"scan","device":"<HID path>","code":"..."} lines on stdout. Pairing a
// device path to a station lets scans from that scanner route directly to its
// station, with no station QR. Disabled in multi-window mode (phase 1).
let scannerBridgeProcess = null;
let scannerBridgeRestartTimer = null;
let scannerBridgeStopping = false;
let scannerBridgeReady = false;
let scannerBridgeDevices = [];
let scannerBridgeFocused = false;
let scannerBridgeInputBlocked = false;

function getScannerBridgeExePath() {
  let exePath = path.join(__dirname, 'scanner-bridge', 'ScannerBridge.exe');
  // electron-builder packs code into app.asar; the exe is unpacked next to it.
  if (app.isPackaged) exePath = exePath.replace('app.asar', 'app.asar.unpacked');
  return exePath;
}

function scannerRoutingEnabled() {
  const settings = loadSettings();
  return !!settings.scannerRoutingEnabled && !settings.multiWindow;
}

function sendScannerBridgeStatus() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('scanner-bridge-status', {
      enabled: scannerRoutingEnabled(),
      ready: scannerBridgeReady
    });
  }
}

function sendScannerDevices() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('scanner-devices', scannerBridgeDevices.slice());
  }
}

function stopScannerBridge() {
  scannerBridgeStopping = true;
  if (scannerBridgeRestartTimer) {
    clearTimeout(scannerBridgeRestartTimer);
    scannerBridgeRestartTimer = null;
  }
  const proc = scannerBridgeProcess;
  scannerBridgeProcess = null;
  if (proc) {
    try { proc.kill(); } catch (_) {}
  }
  scannerBridgeReady = false;
  scannerBridgeDevices = [];
  sendScannerBridgeStatus();
}

function startScannerBridge() {
  if (scannerBridgeProcess) return;
  scannerBridgeStopping = false;
  if (scannerBridgeRestartTimer) {
    clearTimeout(scannerBridgeRestartTimer);
    scannerBridgeRestartTimer = null;
  }

  const exePath = getScannerBridgeExePath();
  if (!fs.existsSync(exePath)) {
    appendAppLog(`[scanner] bridge exe not found: ${exePath}`);
    scannerBridgeReady = false;
    sendScannerBridgeStatus();
    return;
  }

  let proc;
  try {
    proc = spawn(exePath, [], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    appendAppLog(`[scanner] failed to start bridge: ${err.message}`);
    scannerBridgeReady = false;
    sendScannerBridgeStatus();
    return;
  }

  scannerBridgeProcess = proc;
  appendAppLog(`[scanner] bridge started (pid ${proc.pid})`);

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    // Ignore output from a process that has already been replaced/stopped.
    if (scannerBridgeProcess !== proc) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }

    if (msg.type === 'ready') {
      scannerBridgeReady = true;
      sendScannerBridgeStatus();
    } else if (msg.type === 'devices') {
      scannerBridgeDevices = Array.isArray(msg.devices) ? msg.devices : [];
      sendScannerDevices();
    } else if (msg.type === 'scan') {
      // Raw Input is global: ignore scans while the app is not focused or while
      // a text field is capturing typing, matching the old in-window behaviour.
      if (!scannerBridgeFocused || scannerBridgeInputBlocked) return;
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('scanner-scan', {
          device: String(msg.device || ''),
          code: String(msg.code || '')
        });
      }
    } else if (msg.type === 'error') {
      appendAppLog(`[scanner] bridge error: ${msg.message}`);
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) appendAppLog(`[scanner] ${text.slice(0, 500)}`);
  });

  let settled = false;
  const finish = (reason) => {
    if (settled) return;
    settled = true;
    appendAppLog(`[scanner] bridge stopped (${reason})`);
    // Only clean up if this is still the active process (a newer one may have
    // replaced it while this one was exiting).
    if (scannerBridgeProcess !== proc) return;
    scannerBridgeProcess = null;
    scannerBridgeReady = false;
    scannerBridgeDevices = [];
    sendScannerBridgeStatus();
    if (!scannerBridgeStopping && scannerRoutingEnabled()) {
      scannerBridgeRestartTimer = setTimeout(() => {
        scannerBridgeRestartTimer = null;
        startScannerBridge();
      }, 2000);
    }
  };

  proc.on('error', (err) => {
    appendAppLog(`[scanner] bridge process error: ${err.message}`);
    finish('error');
  });

  proc.on('exit', (code) => finish('exit ' + code));
}

function syncScannerBridge() {
  if (scannerRoutingEnabled()) startScannerBridge();
  else if (scannerBridgeProcess) stopScannerBridge();
}

ipcMain.handle('get-scanner-bridge-state', () => ({
  enabled: scannerRoutingEnabled(),
  ready: scannerBridgeReady,
  devices: scannerBridgeDevices.slice()
}));

// Renderer tells us when a text field is capturing typing, so raw scanner input
// is not treated as a barcode while the operator is typing in a form.
ipcMain.on('scanner-bridge-input-blocked', (event, blocked) => {
  scannerBridgeInputBlocked = !!blocked;
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Packing Recorder',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: false
    }
  });

  mainWindow.loadFile('index.html');

  // Raw Input sees scans globally; only act on them while the app is focused.
  scannerBridgeFocused = mainWindow.isFocused();
  mainWindow.on('focus', () => { scannerBridgeFocused = true; });
  mainWindow.on('blur',  () => { scannerBridgeFocused = false; });
  mainWindow.on('show',  () => { scannerBridgeFocused = mainWindow.isFocused(); });

  // Forward renderer console output to the main process stdout so diagnostics
  // are visible when the app is launched from a terminal (devTools is disabled).
  mainWindow.webContents.on('console-message', (event, details) => {
    console.log(`[renderer] ${details && details.message ? details.message : ''}`);
  });
}

// ─── Recording-aware update state ─────────────────────────────────────────────
let rendererIsRecording = false; // true while any station is recording
let pendingUpdateInfo   = null;  // holds update info when download finished during a recording

// Download-stall watchdog: electron-updater has no inactivity timeout, so a
// stalled connection hangs at some percentage forever. If no download progress
// arrives for 45s, cancel the download and surface an error so the user can
// retry instead of waiting indefinitely.
let currentUpdateCancel = null; // CancellationToken of the active download
let lastProgressAt      = 0;
let stallTimer          = null;

function armStallWatchdog() {
  clearStallWatchdog();
  lastProgressAt = Date.now();
  stallTimer = setInterval(() => {
    if (Date.now() - lastProgressAt > 45000) {
      clearStallWatchdog();
      console.error('[auto-updater] download stalled — cancelling so the user can retry');
      if (currentUpdateCancel) {
        currentUpdateCancel.cancel();
        currentUpdateCancel = null;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-error', 'The update download stalled. Please check your connection and try again.');
      }
    }
  }, 5000);
}

function bumpStallWatchdog() {
  lastProgressAt = Date.now();
}

function clearStallWatchdog() {
  if (stallTimer) {
    clearInterval(stallTimer);
    stallTimer = null;
  }
}

function closeAllStationWindows() {
  for (const [sid, win] of stationWindows.entries()) {
    if (win && !win.isDestroyed()) win.close();
  }
}

function showUpdateDialog(info) {
  if (!mainWindow) return;
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Update Ready',
    message: `Version ${info.version} has been downloaded. The app will close automatically, install the update, and restart.`,
    buttons: ['Update Now', 'Later'],
    defaultId: 0,
    cancelId: 1
  }).then(({ response }) => {
    if (response === 0) {
      // Close station windows first so the app quits cleanly before the
      // installer runs — the installer force-closes anything left over anyway.
      closeAllStationWindows();
      autoUpdater.quitAndInstall();
    }
  });
}

app.whenReady().then(() => {
  // Grant camera/media permissions so getUserMedia always settles (never hangs)
  // on machines where Electron's default permission handler leaves requests pending.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(['media', 'mediaKeySystem', 'fullscreen'].includes(permission));
  });

  createWindow();
  syncScannerBridge();
  runAutoDelete();
  purgeEmptyRecordings();
  appendAppLog(`app started v${app.getVersion()} electron=${process.versions.electron}`);

  // ─── Application menu ────────────────────────────────────────────────────────
  const menu = Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [{ role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'close' },
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'Visit Packing Recorder Website',
          click: () => shell.openExternal(LICENSE_SERVER_URL),
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);

  // ─── Auto-updater ────────────────────────────────────────────────────────────
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-available', (info) => {
    armStallWatchdog();
    if (mainWindow) mainWindow.webContents.send('update-available', info);
  });

  autoUpdater.on('update-not-available', () => {
    clearStallWatchdog();
    currentUpdateCancel = null;
    if (mainWindow) mainWindow.webContents.send('update-not-available');
  });

  autoUpdater.on('update-downloaded', (info) => {
    clearStallWatchdog();
    currentUpdateCancel = null;
    if (mainWindow) mainWindow.webContents.send('update-downloaded', info);
    // If a recording is active, defer the restart dialog until recording finishes
    if (rendererIsRecording) {
      pendingUpdateInfo = info;
    } else {
      showUpdateDialog(info);
    }
  });

  autoUpdater.on('download-progress', (progress) => {
    bumpStallWatchdog();
    if (mainWindow) mainWindow.webContents.send('update-download-progress', {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total
    });
  });

  autoUpdater.on('error', (err) => {
    clearStallWatchdog();
    currentUpdateCancel = null;
    console.error('[auto-updater] error:', err.message);
    // Notify the renderer so it doesn't get stuck in "Downloading..." forever
    if (mainWindow) mainWindow.webContents.send('update-error', err.message || '');
  });

  // Check for updates silently on startup (delay 3s to let window finish loading).
  // Skipped when running as a Microsoft Store MSIX — the Store manages updates there.
  if (!process.windowsStore) {
    setTimeout(() => {
      autoUpdater.checkForUpdates()
        .then(result => {
          if (result && result.cancellationToken && !currentUpdateCancel) {
            currentUpdateCancel = result.cancellationToken;
          }
        })
        .catch(err => {
          console.error('[auto-updater] startup check failed:', err.message);
        });
    }, 3000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  stopScannerBridge();
});

// Ensure videos directory exists
ipcMain.handle('ensure-videos-dir', () => {
  return getVideosDir();
});

// ─── App version & updates ────────────────────────────────────────────────────
ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('check-for-updates', async () => {
  // When running as a Store-installed MSIX, the Microsoft Store manages updates.
  if (process.windowsStore) return { isUpdateAvailable: false, storeManaged: true };
  try {
    const result = await autoUpdater.checkForUpdates();
    // Keep the token of the active download so a stall can cancel it (only the
    // first check's token matters — electron-updater reuses the in-flight download).
    if (result && result.cancellationToken && !currentUpdateCancel) {
      currentUpdateCancel = result.cancellationToken;
    }
    // result is null when no update feed is reachable (dev/local build)
    if (!result || !result.updateInfo) return { isUpdateAvailable: false };
    const currentVersion = app.getVersion();
    const latestVersion  = result.updateInfo.version;
    const isUpdateAvailable = latestVersion !== currentVersion;
    return { isUpdateAvailable, version: latestVersion, currentVersion };
  } catch (err) {
    console.error('[auto-updater] manual check failed:', err.message);
    // Treat any update check failure as "up to date" — avoids surfacing
    // confusing error messages when the GitHub release feed is unreachable.
    return { isUpdateAvailable: false };
  }
});

// Renderer notifies main whenever recording state changes so the update dialog
// can be deferred while a recording is active.
ipcMain.on('set-recording-state', (_, isRecording) => {
  rendererIsRecording = isRecording;
  if (!isRecording && pendingUpdateInfo) {
    const info = pendingUpdateInfo;
    pendingUpdateInfo = null;
    showUpdateDialog(info);
  }
});

// ─── Streaming video write — per-station ──────────────────────────────────────
// Each station has its own write state keyed by stationId string.

const _writeStates = new Map();
// stationId -> { stream, tempPath, finalPath, filename }

// Clean up an abandoned write state (stream + temp file)
function destroyWriteState(state) {
  if (!state) return;
  try { state.stream.destroy(); } catch (_) {}
  if (state.tempPath && fs.existsSync(state.tempPath)) { try { fs.unlinkSync(state.tempPath); } catch (_) {} }
}

function cleanupWriteState(sid) {
  const state = _writeStates.get(sid);
  if (!state) return;
  destroyWriteState(state);
  _writeStates.delete(sid);
}

ipcMain.handle('begin-video-write', (event, { stationId, shippingCode, format }) => {
  const sid = String(stationId || 'station1');
  const fmt = format === 'mp4' ? 'mp4' : 'webm';

  // Clean up any abandoned previous stream for this station
  if (_writeStates.has(sid)) cleanupWriteState(sid);

  const videosDir = getVideosDir();
  const sanitizedCode = String(shippingCode || '').replace(/[^a-zA-Z0-9_\-]/g, '_');
  // Include station ID prefix in filename
  const stationPrefix = sid.replace(/[^a-zA-Z0-9_\-]/g, '_');
  const ext = fmt === 'mp4' ? '.mp4' : '.webm';
  let base = `${stationPrefix}_${sanitizedCode}`;
  let filename = base + ext;
  let filePath = path.join(videosDir, filename);

  if (fs.existsSync(filePath)) {
    base = `${stationPrefix}_${sanitizedCode}_${Date.now()}`;
    filename = base + ext;
    filePath = path.join(videosDir, filename);
  }

  // Recording is streamed to a temp file (either MP4 from MediaRecorder or WebM
  // fallback) and renamed to the final file on end-video-write.
  const tempPath = filePath + '.tmp';
  _writeStates.set(sid, {
    stream: fs.createWriteStream(tempPath),
    tempPath,
    finalPath: filePath,
    filename,
    format: fmt
  });
  appendAppLog(`[write] begin ${sid} code=${JSON.stringify(shippingCode || '')} format=${fmt} file=${filename}`);
  return { ok: true };
});

ipcMain.handle('write-video-chunk', (event, stationId, chunk) => {
  const sid = String(stationId || 'station1');
  return new Promise((resolve, reject) => {
    const state = _writeStates.get(sid);
    if (!state) return reject(new Error(`No active write stream for station: ${sid}`));
    const buffer = Buffer.from(chunk);
    state.stream.write(buffer, (err) => {
      if (err) reject(err); else resolve();
    });
  });
});

ipcMain.handle('end-video-write', (event, stationId) => {
  const sid = String(stationId || 'station1');
  return new Promise((resolve, reject) => {
    const state = _writeStates.get(sid);
    if (!state) return reject(new Error(`No active write stream for station: ${sid}`));
    _writeStates.delete(sid);

    state.stream.end((err) => {
      if (err) {
        destroyWriteState(state);
        appendAppLog(`[write] end failed ${sid}: ${err.message}`);
        return reject(err);
      }
      try {
        fs.renameSync(state.tempPath, state.finalPath);
        const stats = fs.statSync(state.finalPath);
        if (stats.size === 0) {
          // No video data was captured. Keep the empty file out of the folder —
          // an unplayable 0-byte "recording" would otherwise block this waybill
          // as a duplicate forever.
          try { fs.unlinkSync(state.finalPath); } catch (_) {}
          appendAppLog(`[write] discarded empty recording ${state.filename}`);
          return resolve({ empty: true, filename: state.filename });
        }
        appendAppLog(`[write] saved ${state.filename} (${stats.size} bytes)`);
        resolve({ filename: state.filename, filePath: state.finalPath, size: stats.size });
      } catch (e) {
        appendAppLog(`[write] rename failed ${sid}: ${e.message}`);
        reject(e);
      }
    });
  });
});

ipcMain.handle('abort-video-write', (event, stationId) => {
  const sid = String(stationId || 'station1');
  appendAppLog(`[write] abort ${sid}`);
  cleanupWriteState(sid);
});

// ─── Multi-window: Station Windows ────────────────────────────────────────────

ipcMain.handle('open-station-window', (event, stationId) => {
  const sid = String(stationId);

  // If already open, focus it
  if (stationWindows.has(sid)) {
    const existing = stationWindows.get(sid);
    if (!existing.isDestroyed()) {
      existing.focus();
      return { windowId: existing.id };
    }
  }

  const settings = loadSettings();
  const stationsCfg = settings.stations || [];
  const stationCfg = stationsCfg.find(s => s.id === sid) || {};
  const label = stationCfg.label || `Station ${sid.replace('station', '')}`;

  const win = new BrowserWindow({
    width: 800,
    height: 700,
    title: `${label} — Packing Recorder`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: false
    }
  });

  win.loadFile('index.html', { query: { station: sid } });

  win.webContents.on('console-message', (event, details) => {
    console.log(`[renderer:${sid}] ${details && details.message ? details.message : ''}`);
  });

  win.on('closed', () => {
    stationWindows.delete(sid);
    // Notify main window that this station window closed
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('station-window-closed', sid);
    }
  });

  stationWindows.set(sid, win);
  return { windowId: win.id };
});

ipcMain.handle('get-open-station-windows', () => {
  const result = [];
  for (const [sid, win] of stationWindows.entries()) {
    if (!win.isDestroyed()) result.push(sid);
  }
  return result;
});

ipcMain.handle('close-station-window', (event, stationId) => {
  const sid = String(stationId);
  const win = stationWindows.get(sid);
  if (win && !win.isDestroyed()) {
    win.close();
  }
});

// ─── Multi-window scan relay ───────────────────────────────────────────────────
// Station window → main → dashboard: relay a barcode scan for routing
ipcMain.handle('relay-scan', (event, code) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('relayed-scan', code);
  }
});

// Dashboard → main → station window: send a command (set-status, start-recording, stop-recording)
ipcMain.handle('send-station-command', (event, stationId, command) => {
  const sid = String(stationId);
  const win = stationWindows.get(sid);
  if (win && !win.isDestroyed()) {
    win.webContents.send('station-command', command);
  }
});

// Station window → main → dashboard: notify of a recording event (saved, aborted)
ipcMain.handle('notify-station-event', (event, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('station-event', payload);
  }
});

// True for recording files in either format: legacy WebM (VP8 fallback) or MP4 (H.264)
function isRecordingFile(name) {
  return /\.(webm|mp4)$/i.test(name);
}

// True when a recording file belongs to exactly this (sanitized) shipping code.
// Filenames are: [stationN_]<code>[_<13-digit collision timestamp>].<ext>
// Matching is exact (and case-insensitive, like the Windows filesystem) so a
// recording of a different-but-similar code (e.g. "ABC123" vs "ABC1234") can
// never count as a duplicate.
function isExactRecordingMatch(filename, sanitizedCode) {
  if (!isRecordingFile(filename)) return false;
  const base = filename.replace(/\.(webm|mp4)$/i, '');
  const escaped = sanitizedCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:station\\d+_)?${escaped}(?:_\\d{13})?$`, 'i').test(base);
}

// Search for video by shipping code.
// options.exact — only recordings of this exact code (used by the duplicate check).
//                 Without it, the code is matched as a substring (free-text search).
ipcMain.handle('search-video', (event, shippingCode, options = {}) => {
  const videosDir = getVideosDir();
  if (!fs.existsSync(videosDir)) return [];

  const sanitizedCode = String(shippingCode || '').replace(/[^a-zA-Z0-9_\-]/g, '_');
  if (!sanitizedCode) return [];
  const exact = !!(options && options.exact);
  const files = fs.readdirSync(videosDir);
  const matches = [];

  for (const f of files) {
    if (!isRecordingFile(f)) continue;
    if (exact ? !isExactRecordingMatch(f, sanitizedCode) : !f.includes(sanitizedCode)) continue;
    const filePath = path.join(videosDir, f);
    try {
      const stats = fs.statSync(filePath);
      if (stats.size === 0) {
        // Empty leftovers from an aborted/instantly-stopped recording can never
        // be played or recovered. Drop them so they don't block the waybill.
        try { fs.unlinkSync(filePath); } catch (_) {}
        appendAppLog(`[search] removed empty recording ${f}`);
        continue;
      }
      matches.push({ filename: f, filePath, size: stats.size, modified: stats.mtimeMs });
    } catch (_) {
      // File was removed between readdir and stat (e.g. deleted outside the
      // app) — skip it instead of failing the whole lookup.
    }
  }

  return matches;
});

// Return the file path for playback — renderer uses a file:// URL directly (no data copy over IPC)
ipcMain.handle('read-video', (event, filePath) => {
  if (!fs.existsSync(filePath)) return null;
  return filePath;
});

// List all recordings sorted by newest first
ipcMain.handle('list-all-videos', () => {
  const videosDir = getVideosDir();
  if (!fs.existsSync(videosDir)) return [];
  return fs.readdirSync(videosDir)
    .filter(f => isRecordingFile(f))
    .map(f => {
      const stats = fs.statSync(path.join(videosDir, f));
      // Empty leftovers (aborted / instantly-stopped recordings) are junk —
      // never list them, purgeEmptyRecordings() removes them at startup.
      if (stats.size === 0) return null;
      // Parse: stationN_SHIPPINGCODE[_timestamp].webm|.mp4
      const base = f.replace(/\.(webm|mp4)$/i, '');
      // Try to extract station prefix
      const stationMatch = base.match(/^(station\d+)_(.+?)(?:_(\d{13}))?$/);
      let stationId = null;
      let shippingCode = base;
      if (stationMatch) {
        stationId = stationMatch[1];
        shippingCode = stationMatch[2];
      } else {
        // Legacy filename without station prefix
        const legacyMatch = base.match(/^(.+?)(?:_(\d{13}))?$/);
        shippingCode = legacyMatch ? legacyMatch[1] : base;
      }
      const isManual = shippingCode.startsWith('MANUAL_');
      return {
        filename: f,
        filePath: path.join(videosDir, f),
        shippingCode,
        stationId,
        isManual,
        size: stats.size,
        modified: stats.mtimeMs
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.modified - a.modified);
});

// Save a copy of a recording to a user-chosen path, converted to MP4
ipcMain.handle('save-video-as', async (event, { srcPath, defaultName }) => {
  const baseName = defaultName.replace(/\.(webm|mp4)$/i, '');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Recording As MP4',
    defaultPath: baseName + '.mp4',
    filters: [{ name: 'MP4 Video', extensions: ['mp4'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };

  const destPath = result.filePath;
  const isWebm = /\.webm$/i.test(srcPath);
  return new Promise((resolve) => {
    // -movflags faststart writes the seek index (moov atom) at the front of the
    // file so seeking works. MP4 sources are copied with no re-encoding. WebM
    // sources (VP8/VP9) cannot be copied into MP4, so they are re-encoded to
    // H.264/AAC. Chrome's MediaRecorder WebM often has missing/odd timestamps
    // ("Duration: N/A", misreported frame rate), so +genpts regenerates the
    // timestamps and -r 30 forces a correct 30fps output — otherwise players
    // like VLC fail to render the result.
    const args = ['-y'];
    if (isWebm) {
      args.push('-fflags', '+genpts', '-i', srcPath);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-r', '30', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '128k');
    } else {
      args.push('-i', srcPath);
      args.push('-c', 'copy');
    }
    args.push('-movflags', 'faststart', destPath);
    execFile(ffmpegPath, args, (err) => {
      if (err) {
        resolve({ canceled: false, filePath: destPath, error: err.message });
      } else {
        resolve({ canceled: false, filePath: destPath });
      }
    });
  });
});

// Get current settings
ipcMain.handle('get-settings', () => loadSettings());

// Save arbitrary settings keys
ipcMain.handle('save-settings', (event, patch) => {
  const current = loadSettings();
  saveSettings({ ...current, ...patch });
  // Scanner routing depends on settings.scannerRoutingEnabled / multiWindow.
  syncScannerBridge();
});

// Remove 0-byte leftover recordings (aborted or instantly-stopped recordings).
// They can't be played and they would block their waybill as a "duplicate"
// forever, so they are always safe to drop.
function purgeEmptyRecordings() {
  const videosDir = getVideosDir();
  if (!fs.existsSync(videosDir)) return 0;
  let removed = 0;
  fs.readdirSync(videosDir)
    .filter(f => isRecordingFile(f))
    .forEach(f => {
      const fp = path.join(videosDir, f);
      try {
        if (fs.statSync(fp).size === 0) {
          fs.unlinkSync(fp);
          removed++;
          appendAppLog(`[delete] removed empty recording ${f}`);
        }
      } catch (_) {}
    });
  return removed;
}

// Delete recordings older than autoDeleteDays
function runAutoDelete() {
  const settings = loadSettings();
  const days = parseInt(settings.autoDeleteDays, 10);
  if (!days || days <= 0) return 0;
  const videosDir = getVideosDir();
  if (!fs.existsSync(videosDir)) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let deleted = 0;
  fs.readdirSync(videosDir)
    .filter(f => isRecordingFile(f))
    .forEach(f => {
      const fp = path.join(videosDir, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) {
          fs.unlinkSync(fp);
          deleted++;
          appendAppLog(`[delete] auto-removed ${f} (older than ${days}d)`);
        }
      } catch (_) {}
    });
  return deleted;
}

ipcMain.handle('delete-old-recordings', () => {
  const settings = loadSettings();
  const days = parseInt(settings.autoDeleteDays, 10);
  if (!days || days <= 0) return { deleted: 0, disabled: true };
  const deleted = runAutoDelete();
  if (deleted > 0) appendAppLog(`[delete] auto-delete removed ${deleted} recording(s) older than ${days}d`);
  return { deleted, disabled: false };
});

// Delete a single recording by file path
ipcMain.handle('delete-video', (event, filePath) => {
  try {
    if (!fs.existsSync(filePath)) {
      appendAppLog(`[delete] not found ${path.basename(filePath)}`);
      return { success: false, error: 'File not found' };
    }
    const size = fs.statSync(filePath).size;
    fs.unlinkSync(filePath);
    appendAppLog(`[delete] removed ${path.basename(filePath)} (${size} bytes)`);
    return { success: true };
  } catch (err) {
    appendAppLog(`[delete] failed ${path.basename(filePath)}: ${err.message}`);
    return { success: false, error: err.message };
  }
});

// Generate QR code data URL for the manual scan code
ipcMain.handle('generate-manual-qr', async () => {
  return QRCode.toDataURL('MANUALSCAN', {
    errorCorrectionLevel: 'H',
    width: 300,
    margin: 2
  });
});

// Generate QR code data URL for a station ID
ipcMain.handle('generate-station-qr', async (event, stationId) => {
  return QRCode.toDataURL(`STATION:${stationId}`, {
    errorCorrectionLevel: 'H',
    width: 300,
    margin: 2
  });
});

// Open the station QR print page
ipcMain.handle('open-print-stations', (event, stationsData, multiStation) => {
  // Hidden window renders print-stations.html, generates QR codes, then exports to PDF
  const win = new BrowserWindow({
    width: 800,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: false
    }
  });
  win.loadFile('print-stations.html', {
    query: {
      data: JSON.stringify(stationsData),
      multi: multiStation ? '1' : '0'
    }
  });

  // Renderer sends 'print-to-pdf' once all QR data URLs are set
  const onPrintToPdf = async (e) => {
    if (e.sender !== win.webContents || win.isDestroyed()) return;
    try {
      const pdfData = await win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { marginType: 'default' }
      });
      const tmpPath = path.join(app.getPath('temp'), `qr-print-${Date.now()}.pdf`);
      fs.writeFileSync(tmpPath, pdfData);

      // Open PDF in Chromium's built-in PDF viewer — user prints from there
      const pdfWin = new BrowserWindow({
        width: 860,
        height: 1000,
        title: 'Print Preview – Station QR Codes',
        webPreferences: {
          plugins: true,
          contextIsolation: true,
          nodeIntegration: false,
        }
      });
      pdfWin.loadURL(`file://${tmpPath}`);
      pdfWin.on('closed', () => { try { fs.unlinkSync(tmpPath); } catch (_) {} });
    } catch (err) {
      console.error('[print-to-pdf] failed:', err.message);
    } finally {
      // Hidden window no longer needed
      if (!win.isDestroyed()) win.destroy();
    }
  };
  ipcMain.on('print-to-pdf', onPrintToPdf);
  win.on('closed', () => ipcMain.removeListener('print-to-pdf', onPrintToPdf));
});

// Open folder picker dialog and persist choice
ipcMain.handle('pick-videos-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Videos Save Folder',
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const chosen = result.filePaths[0];
  const settings = loadSettings();
  settings.videosDir = chosen;
  saveSettings(settings);
  if (!fs.existsSync(chosen)) fs.mkdirSync(chosen, { recursive: true });
  return chosen;
});
