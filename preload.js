const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // ─── Core ──────────────────────────────────────────────────────────────────
  ensureVideosDir:       ()                         => ipcRenderer.invoke('ensure-videos-dir'),
  getSettings:           ()                         => ipcRenderer.invoke('get-settings'),
  saveSettings:          (patch)                    => ipcRenderer.invoke('save-settings', patch),
  pickVideosDir:         ()                         => ipcRenderer.invoke('pick-videos-dir'),
  deleteOldRecordings:   ()                         => ipcRenderer.invoke('delete-old-recordings'),

  // ─── Video write — per-station ─────────────────────────────────────────────
  beginVideoWrite:       (stationId, shippingCode, format) => ipcRenderer.invoke('begin-video-write', { stationId, shippingCode, format }),
  writeVideoChunk:       (stationId, chunk)         => ipcRenderer.invoke('write-video-chunk', stationId, chunk),
  endVideoWrite:         (stationId)                => ipcRenderer.invoke('end-video-write', stationId),
  abortVideoWrite:       (stationId)                => ipcRenderer.invoke('abort-video-write', stationId),

  // ─── Recordings ────────────────────────────────────────────────────────────
  searchVideo:           (code, options)            => ipcRenderer.invoke('search-video', code, options),
  readVideo:             (filePath)                 => ipcRenderer.invoke('read-video', filePath),
  listAllVideos:         ()                         => ipcRenderer.invoke('list-all-videos'),
  saveVideoAs:           (opts)                     => ipcRenderer.invoke('save-video-as', opts),
  deleteVideo:           (filePath)                 => ipcRenderer.invoke('delete-video', filePath),

  // ─── QR Codes ──────────────────────────────────────────────────────────────
  generateManualQR:      ()                         => ipcRenderer.invoke('generate-manual-qr'),
  generateStationQR:     (stationId)                => ipcRenderer.invoke('generate-station-qr', stationId),
  openPrintStations:     (stationsData, multiStation)  => ipcRenderer.invoke('open-print-stations', stationsData, multiStation),
  printToPdf:            ()                          => ipcRenderer.send('print-to-pdf'),

  // ─── Multi-window ──────────────────────────────────────────────────────────
  openStationWindow:     (stationId)                => ipcRenderer.invoke('open-station-window', stationId),
  getOpenStationWindows: ()                         => ipcRenderer.invoke('get-open-station-windows'),
  closeStationWindow:    (stationId)                => ipcRenderer.invoke('close-station-window', stationId),

  // ─── IPC events (main → renderer) ─────────────────────────────────────────
  onStationWindowClosed: (cb)                       => ipcRenderer.on('station-window-closed', (_, sid) => cb(sid)),

  // ─── Multi-window relay ────────────────────────────────────────────────────
  // Station window → dashboard: relay a scan for routing
  relayScan:             (code)                     => ipcRenderer.invoke('relay-scan', code),
  // Dashboard → station window: send a command
  sendStationCommand:    (stationId, command)        => ipcRenderer.invoke('send-station-command', stationId, command),
  // Dashboard listens for relayed scans from any station window
  onRelayScan:           (cb)                       => ipcRenderer.on('relayed-scan', (_, code) => cb(code)),
  // Station window listens for commands from dashboard
  onStationCommand:      (cb)                       => ipcRenderer.on('station-command', (_, cmd) => cb(cmd)),
  // Station window → dashboard: notify of recording events (saved, aborted, stopped)
  notifyDashboard:       (payload)                  => ipcRenderer.invoke('notify-station-event', payload),
  // Dashboard listens for station events from station windows
  onStationEvent:        (cb)                       => ipcRenderer.on('station-event', (_, payload) => cb(payload)),

  // ─── Scanner routing bridge ────────────────────────────────────────────────
  getScannerBridgeState: ()                        => ipcRenderer.invoke('get-scanner-bridge-state'),
  onScannerScan:         (cb)                       => ipcRenderer.on('scanner-scan', (_, payload) => cb(payload)),
  onScannerDevices:      (cb)                       => ipcRenderer.on('scanner-devices', (_, devices) => cb(devices)),
  onScannerBridgeStatus: (cb)                       => ipcRenderer.on('scanner-bridge-status', (_, status) => cb(status)),
  setScannerBridgeInputBlocked: (blocked)           => ipcRenderer.send('scanner-bridge-input-blocked', blocked),

  // ─── License / Auth ────────────────────────────────────────────────────────
  getLicenseStatus:      ()                         => ipcRenderer.invoke('get-license-status'),
  register:              (opts)                     => ipcRenderer.invoke('register', opts),
  login:                 (opts)                     => ipcRenderer.invoke('login', opts),
  logout:                ()                         => ipcRenderer.invoke('logout'),
  forgotPassword:        (email)                    => ipcRenderer.invoke('forgot-password', email),
  openPurchasePage:      ()                         => ipcRenderer.invoke('open-purchase-page'),
  recoverLicense:        ()                         => ipcRenderer.invoke('recover-license'),
  sendLog:               ()                         => ipcRenderer.invoke('send-log'),
  openExternalUrl:       (url)                      => ipcRenderer.invoke('open-external-url', url),
  fetchPricing:          (currency)                 => ipcRenderer.invoke('fetch-pricing', currency),

  // ─── App version & updates ─────────────────────────────────────────────────
  getAppVersion:         ()                         => ipcRenderer.invoke('get-app-version'),
  checkForUpdates:       ()                         => ipcRenderer.invoke('check-for-updates'),
  onUpdateAvailable:     (cb)                       => ipcRenderer.on('update-available', (_, info) => cb(info)),
  onUpdateNotAvailable:  (cb)                       => ipcRenderer.on('update-not-available', () => cb()),
  onUpdateDownloaded:    (cb)                       => ipcRenderer.on('update-downloaded', (_, info) => cb(info)),
  onUpdateDownloadProgress: (cb)                    => ipcRenderer.on('update-download-progress', (_, progress) => cb(progress)),
  onUpdateError:         (cb)                       => ipcRenderer.on('update-error', (_, msg) => cb(msg)),
  // true when the app is running as a Microsoft Store MSIX install
  isWindowsStore:        ()                         => process.windowsStore === true,
  // Notify main whether any station is currently recording (defers update dialog)
  setRecordingState:     (isRecording)              => ipcRenderer.send('set-recording-state', isRecording),
  logClientEvent:        (message)                   => ipcRenderer.send('log-client-event', message),
});
