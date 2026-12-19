// ─── i18n helper ─────────────────────────────────────────────────────────────
const t = (...args) => window._i18n.t(...args);

// ─── Constants ────────────────────────────────────────────────────────────────
const MANUAL_SCAN_CODE = 'MANUALSCAN';
const STATION_QR_PREFIX = 'STATION:';
const DEFAULT_ARMED_TIMEOUT_MS = 15000;
const MAX_STATIONS = 6;
// Slow-waking USB cameras (cold boot / selective suspend) can take well over
// 5s to start. Keep the request pending after the timeout so a late stream can
// still be adopted instead of discarding a camera that was just slow.
const CAMERA_OPEN_TIMEOUT_MS = 15000;

// Station/manual codes are fixed control codes, so accept any case: some
// scanners (notably 1D Code 128) can emit them lowercased because of Caps Lock
// or a case-conversion setting. Waybill codes must stay case-sensitive.
function parseStationQrCode(code) {
  if (typeof code !== 'string') return null;
  const match = code.trim().match(/^STATION:(\d{1,2})$/i);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  if (!num || num < 1 || num > MAX_STATIONS) return null;
  return 'station' + num;
}

function isManualScanCode(code) {
  return typeof code === 'string' && code.trim().toUpperCase() === MANUAL_SCAN_CODE;
}
const BARCODE_IDLE_RESET_MS = 1500;
const MIN_BARCODE_LENGTH = 4;
// A scanner often fires the same code twice in quick succession (trigger held a
// moment too long / double read). Treat a "stop" scan within this window as that
// double read instead of stopping the recording, otherwise every accidental
// double read leaves a sub-second junk file behind that blocks the waybill.
const MIN_RECORDING_MS = 2000;
// Scans that are links (a "contact us"/website QR printed next to the waybill)
// are never valid waybill codes.
const URL_SCAN_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// Same idea for the station QR: a double read must not arm-then-cancel.
const STATION_QR_DEBOUNCE_MS = 2000;

// ─── Global state ─────────────────────────────────────────────────────────────
let trialDaysLeft = null;
let licenseDaysLeft = null;
let currentUserRole = null;
let barcodeBuffer = '';
let barcodeTimeout = null;
let barcodeLastKeyAt = 0;
let globalWarningTimer = null;
let currentPlayingPath = null;
let allRecordings = [];

// Scanner routing bridge state
let scannerBridgeEnabled = false;
let scannerBridgeReady = false;
let scannerBridgeActive = false;
let scannerAvailableDevices = [];
let scannerPairingTarget = null;
let scannerPairingStage = 0;       // 0 = waiting for first scan, 1 = waiting for confirmation
let scannerPairingDevice = '';
let scannerPairingFirstAt = 0;
let scannerClearTarget = null;
let scannerMissingShown = false;

// Multi-station state: Map of stationId -> station object
// Single-station mode uses one station with id 'station1'
const stations = new Map();

// Settings cache
let appSettings = {};

// ─── Currency display ────────────────────────────────────────────────────────
// Display-only. Prices are always charged in IDR; local currency is an estimate.
// Rates mirror license-server/server.js (IDR → local units).
const CURRENCIES = {
  IDR: { rate: 1,         symbol: 'Rp ', locale: 'id-ID', decimals: 0 },
  USD: { rate: 0.0000613, symbol: '$',   locale: 'en-US', decimals: 2 },
  PHP: { rate: 0.00350,   symbol: '₱',   locale: 'en-PH', decimals: 2 },
  VND: { rate: 1.56,      symbol: '₫',   locale: 'vi-VN', decimals: 0 },
  KRW: { rate: 0.0828,    symbol: '₩',   locale: 'ko-KR', decimals: 0 },
  JPY: { rate: 0.00920,   symbol: 'JP¥', locale: 'ja-JP', decimals: 0 },
  CNY: { rate: 0.000436,  symbol: 'CN¥', locale: 'zh-CN', decimals: 2 },
  EUR: { rate: 0.0000564, symbol: '€',   locale: 'de-DE', decimals: 2 },
  SGD: { rate: 0.0000822, symbol: 'S$',  locale: 'en-SG', decimals: 2 },
  MYR: { rate: 0.000270,  symbol: 'RM',  locale: 'ms-MY', decimals: 2 },
};
let overlayCurrency = 'IDR';

/** Picks a display currency from the OS/browser locale. */
function detectCurrency() {
  const lang = (navigator.language || '').toLowerCase();
  if (lang.startsWith('ko')) return 'KRW';
  if (lang.startsWith('ja')) return 'JPY';
  if (lang.startsWith('zh')) return 'CNY';
  if (lang.startsWith('fil') || lang.startsWith('tl') || lang === 'en-ph') return 'PHP';
  if (lang.startsWith('vi')) return 'VND';
  if (lang.startsWith('ms')) return 'MYR';
  if (lang.startsWith('id')) return 'IDR';
  if (lang.startsWith('en-sg')) return 'SGD';
  if (lang.startsWith('de') || lang.startsWith('fr') || lang.startsWith('es') ||
      lang.startsWith('it') || lang.startsWith('nl')) return 'EUR';
  return 'IDR';
}

/** Formats an amount in the given currency using its locale/symbol. */
function formatMoney(amount, code) {
  const c = CURRENCIES[code] || CURRENCIES.IDR;
  return c.symbol + Number(amount).toLocaleString(c.locale, {
    minimumFractionDigits: c.decimals,
    maximumFractionDigits: c.decimals,
  });
}

/** Offline fallback: converts an IDR amount with the static rate table. */
function convertStatic(idrAmount, code) {
  const c = CURRENCIES[code] || CURRENCIES.IDR;
  const raw = Number(idrAmount) * c.rate;
  return c.decimals === 0 ? Math.round(raw) : Math.round(raw * 100) / 100;
}

// Whether this window is a station window (loaded with ?station=X)
const urlParams = new URLSearchParams(window.location.search);
const stationWindowId = urlParams.get('station'); // e.g. 'station1' or null

// ─── DOM References ──────────────────────────────────────────────────────────
const statusMessage        = document.getElementById('status-message');
const globalWarningEl      = document.getElementById('global-warning');
const savedInfo            = document.getElementById('saved-info');
const searchInput          = document.getElementById('search-input');
const searchBtn            = document.getElementById('search-btn');
const searchResults        = document.getElementById('search-results');
const resultsList          = document.getElementById('results-list');
const playbackSection      = document.getElementById('playback-section');
const playingFilename      = document.getElementById('playing-filename');
const playbackVideo        = document.getElementById('playback-video');
const searchError          = document.getElementById('search-error');
const saveAsBtn            = document.getElementById('save-as-btn');
const saveAsStatus         = document.getElementById('save-as-status');
const searchClearBtn       = document.getElementById('search-clear-btn');
const recordingsListEl     = document.getElementById('recordings-list');
const noRecordingsEl       = document.getElementById('no-recordings');
const recDateFilter        = document.getElementById('rec-date-filter');
const recStationFilter     = document.getElementById('rec-station-filter');
const recResetFilterBtn    = document.getElementById('rec-reset-filter-btn');
const recFilterCount       = document.getElementById('rec-filter-count');
const manualRecordingsListEl  = document.getElementById('manual-recordings-list');
const noManualRecordingsEl    = document.getElementById('no-manual-recordings');
const manualDateFilter        = document.getElementById('manual-date-filter');
const manualStationFilter     = document.getElementById('manual-station-filter');
const manualResetFilterBtn    = document.getElementById('manual-reset-filter-btn');
const manualFilterCount       = document.getElementById('manual-filter-count');
const printQrBtn           = document.getElementById('print-qr-btn');
const qrCodeSection        = document.getElementById('qr-code-section');
const qrCodeImg            = document.getElementById('qr-code-img');
const videosDirDisplay     = document.getElementById('videos-dir-display');
const pickDirBtn           = document.getElementById('pick-dir-btn');
const autoDeleteInput      = document.getElementById('auto-delete-days');
const saveAutoDeleteBtn    = document.getElementById('save-auto-delete-btn');
const autoDeleteStatus     = document.getElementById('auto-delete-status');
const testModePanelEl      = document.getElementById('test-mode-panel');
const testScanInput        = document.getElementById('test-scan-input');
const testScanBtn          = document.getElementById('test-scan-btn');
const testManualBtn        = document.getElementById('test-manual-btn');
const testModeToggle       = document.getElementById('test-mode-toggle');
const testStationRow       = document.getElementById('test-station-row');
const testStationBtns      = document.getElementById('test-station-btns');
const voiceEnabledToggle   = document.getElementById('voice-enabled-toggle');
const voiceLocaleSelect    = document.getElementById('voice-locale-select');
const voiceOptions         = document.getElementById('voice-options');
const voiceSpeedRange      = document.getElementById('voice-speed-range');
const voiceSpeedLabel      = document.getElementById('voice-speed-label');
const voiceVolumeRange     = document.getElementById('voice-volume-range');
const voiceVolumeLabel     = document.getElementById('voice-volume-label');
const voiceTestBtn         = document.getElementById('voice-test-btn');
const recordAudioToggle    = document.getElementById('record-audio-toggle');
const defaultCameraSel     = document.getElementById('default-camera-select');
const defaultResolutionSel = document.getElementById('default-resolution-select');
const defaultCameraPreviewBtn = document.getElementById('default-camera-preview-btn');
const defaultCameraRenameBtn  = document.getElementById('default-camera-rename-btn');
const cameraPreviewModal      = document.getElementById('camera-preview-modal');
const cameraPreviewTitle      = document.getElementById('camera-preview-title');
const cameraPreviewVideo      = document.getElementById('camera-preview-video');
const cameraPreviewError      = document.getElementById('camera-preview-error');
const cameraPreviewCloseBtn   = document.getElementById('camera-preview-close-btn');
const cameraRenameModal       = document.getElementById('camera-rename-modal');
const cameraRenameDevice      = document.getElementById('camera-rename-device');
const cameraRenameInput       = document.getElementById('camera-rename-input');
const cameraRenameSaveBtn     = document.getElementById('camera-rename-save-btn');
const cameraRenameClearBtn    = document.getElementById('camera-rename-clear-btn');
const cameraRenameCancelBtn   = document.getElementById('camera-rename-cancel-btn');
const cameraRenameCloseBtn    = document.getElementById('camera-rename-close-btn');
const scannerRoutingToggle    = document.getElementById('scanner-routing-toggle');
const scannerRoutingOptions   = document.getElementById('scanner-routing-options');
const scannerRoutingStatus    = document.getElementById('scanner-routing-status');
const scannerStationList      = document.getElementById('scanner-station-list');
const scannerMissingModal     = document.getElementById('scanner-missing-modal');
const scannerMissingList      = document.getElementById('scanner-missing-list');
const scannerMissingOkBtn     = document.getElementById('scanner-missing-ok-btn');
const scannerPairModal        = document.getElementById('scanner-pair-modal');
const scannerPairTitle        = document.getElementById('scanner-pair-title');
const scannerPairStatus       = document.getElementById('scanner-pair-status');
const scannerPairCancelBtn    = document.getElementById('scanner-pair-cancel-btn');
const scannerClearModal       = document.getElementById('scanner-clear-modal');
const scannerClearMessage     = document.getElementById('scanner-clear-message');
const scannerClearOkBtn       = document.getElementById('scanner-clear-ok-btn');
const scannerClearCancelBtn   = document.getElementById('scanner-clear-cancel-btn');
const localeSelect         = document.getElementById('locale-select');

// Multi-station DOM
const stationsGrid         = document.getElementById('stations-grid');
const singleStationView    = document.getElementById('single-station-view');
const dashboardView        = document.getElementById('dashboard-view');
const multiStationToggle   = document.getElementById('multi-station-toggle');
const stationCountInput    = document.getElementById('station-count-input');
const multiWindowToggle    = document.getElementById('multi-window-toggle');
const armedTimeoutInput    = document.getElementById('armed-timeout-input');
const stationConfigArea    = document.getElementById('station-config-area');
const saveStationsBtn      = document.getElementById('save-stations-btn');
const saveStationsStatus   = document.getElementById('save-stations-status');
const printStationQrBtn    = document.getElementById('print-station-qr-btn');
const cameraWarningEl      = document.getElementById('camera-warning');

// ─── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  try {
    await window.electronAPI.ensureVideosDir();
    appSettings = await window.electronAPI.getSettings();

    // Restore locale first so UI is translated on load
    if (appSettings.locale) {
      window._i18n.setLocale(appSettings.locale);
    }

    // Currency selector for the buy overlay
    overlayCurrency = appSettings.currency || detectCurrency();
    initOverlayCurrency();

    if (stationWindowId) {
      // This is a station-specific window — render only that station
      await initAsStationWindow(stationWindowId);
    } else {
      // Main window
      await initMainWindow();
    }

    applyTranslations();
    await initLicense();
  } catch (err) {
    console.error('[startup] init failed:', err);
  } finally {
    const loadingOverlay = document.getElementById('loading-overlay');
    if (loadingOverlay) loadingOverlay.classList.add('hidden');
  }
})();

// ─── Main window init ─────────────────────────────────────────────────────────
async function initMainWindow() {
  initTabs();
  initRecordingWarnModal();
  initDeleteConfirmModal();
  await loadSavedDir();
  await initStations();
  await loadRecordingsList();

  // Listen for station window closures (notified by main process)
  window.electronAPI.onStationWindowClosed((sid) => {
    updateDashboardWindowButton(sid, false);
  });

  // Listen for scans relayed from station windows — route through normal armed state machine
  window.electronAPI.onRelayScan((code) => {
    routeBarcode(code);
  });

  // Listen for recording events from station windows — keep dashboard state in sync
  window.electronAPI.onStationEvent((payload) => {
    const { type, stationId, code } = payload;
    const st = stations.get(stationId);
    if (!st) return;
    if (type !== 'recording-saved' && type !== 'recording-aborted') return;

    if (code && st.currentShippingCode && st.currentShippingCode !== code) {
      logClient(`[${stationId}] ignored stale ${type} for ${JSON.stringify(code)} (current: ${JSON.stringify(st.currentShippingCode)})`);
      return;
    }

    logClient(`[${stationId}] ${type}: ${JSON.stringify(code || '')}`);
    st.currentShippingCode = null;
    st.state = 'idle';
    notifyRecordingState();
    setStationStatus(stationId, 'idle');
  });

  // ── Scanner routing bridge ──────────────────────────────────────────────────
  initScannerRoutingUI();

  window.electronAPI.onScannerScan((payload) => handleScannerScan(payload));
  window.electronAPI.onScannerDevices((devices) => {
    scannerAvailableDevices = Array.isArray(devices) ? devices : [];
    updateScannerSettingsStatus();
    scheduleMissingScannerCheck();
  });
  window.electronAPI.onScannerBridgeStatus((status) => {
    scannerBridgeEnabled = !!(status && status.enabled);
    scannerBridgeReady = !!(status && status.ready);
    scannerBridgeActive = scannerBridgeEnabled && scannerBridgeReady;
    updateScannerSettingsStatus();
    scheduleMissingScannerCheck();
  });
  window.electronAPI.getScannerBridgeState().then((state) => {
    if (!state) return;
    scannerBridgeEnabled = !!state.enabled;
    scannerBridgeReady = !!state.ready;
    scannerBridgeActive = scannerBridgeEnabled && scannerBridgeReady;
    scannerAvailableDevices = Array.isArray(state.devices) ? state.devices : [];
    updateScannerSettingsStatus();
    scheduleMissingScannerCheck();
  }).catch(() => {});
}

// ─── Station window init ──────────────────────────────────────────────────────
async function initAsStationWindow(sid) {
  // Hide everything except the station view
  document.querySelector('.tab-nav').classList.add('hidden');
  document.querySelector('.tab-content').style.paddingTop = '0';

  // Only show the station panel
  if (stationsGrid) stationsGrid.classList.add('hidden');
  if (dashboardView) dashboardView.classList.add('hidden');

  // Show the single-station-view panel
  const panel = document.getElementById('tab-scan');
  if (panel) panel.classList.add('active');

  // Build this one station
  const settings = appSettings;
  const stationsCfg = settings.stations || [];
  const cfg = stationsCfg.find(s => s.id === sid) || { id: sid, label: labelFromId(sid) };

  await buildStation(cfg, true /* fullSize */);
  const st = stations.get(sid);
  if (st) {
    // Restore test mode if enabled
    if (settings.testMode) {
      st.stream = createFakeStream();
      st.elements.video.srcObject = st.stream;
      if (testModePanelEl) testModePanelEl.classList.remove('hidden');
    } else {
      await initStationCamera(sid);
    }
  }

  // Wire test scan controls for this station window
  initTestControls();

  // ── Listen for commands from the dashboard ──────────────────────────────────
  window.electronAPI.onStationCommand(async (cmd) => {
    switch (cmd.type) {
      case 'set-status':
        setStationStatus(sid, cmd.state);
        // Mirror state on the local station object so recording guards work
        if (st) st.state = cmd.state === 'cancelled' ? 'idle' : cmd.state;
        // Armed timeout flash: cancelled → back to idle after 1500ms
        if (cmd.state === 'cancelled') {
          setTimeout(() => {
            if (st && st.state === 'idle') setStationStatus(sid, 'idle');
          }, 1500);
        }
        break;
      case 'start-recording':
        if (st) {
          logClient(`[${sid}] command start-recording: ${JSON.stringify(cmd.code)}`);
          st.state = 'recording';
          st.currentShippingCode = cmd.code;
          await startRecording(sid, cmd.code);
        }
        break;
      case 'stop-recording':
        if (st) {
          logClient(`[${sid}] command stop-recording`);
          stopRecording(sid);
        }
        break;
      case 'play-voice':
        if (cmd.voiceKey) speak(cmd.voiceKey, sid);
        break;
      case 'duplicate-warning':
        if (st) {
          if (cmd.state) {
            setStationStatus(sid, cmd.state);
            st.state = cmd.state === 'cancelled' ? 'idle' : cmd.state;
          }
          logClient(`[${sid}] duplicate warning: ${JSON.stringify(cmd.code)} (${cmd.count})`);
          setStatus('warning', t('status.duplicate', cmd.code, cmd.count));
          const currentCodeEl = document.getElementById('current-code');
          if (currentCodeEl) currentCodeEl.textContent = t('status.switchToSearch', cmd.code);
        }
        break;
    }
  });
}

// ─── Station initialization ───────────────────────────────────────────────────
async function initStations() {
  const settings = appSettings;
  const multiStation = settings.multiStation || false;
  const multiWindow = settings.multiWindow || false;
  const stationsCfg = settings.stations || [];
  const stationCount = multiStation ? Math.min(parseInt(settings.stationCount, 10) || 1, MAX_STATIONS) : 1;

  // Build station config array
  const configs = [];
  for (let i = 1; i <= stationCount; i++) {
    const id = `station${i}`;
    const saved = stationsCfg.find(s => s.id === id) || {};
    configs.push({
      id,
      label: saved.label || `Station ${i}`,
      cameraDeviceId: saved.cameraDeviceId || null,
      cameraResolution: saved.cameraResolution || null,
    });
  }

  // Decide render mode
  if (!multiStation) {
    // Single-station mode: show the classic single view
    if (singleStationView) singleStationView.classList.remove('hidden');
    if (stationsGrid) stationsGrid.classList.add('hidden');
    if (dashboardView) dashboardView.classList.add('hidden');

    await buildStation(configs[0], true);
    const settings2 = appSettings;
    if (settings2.testMode) {
      const st = stations.get('station1');
      if (st) {
        st.stream = createFakeStream();
        st.elements.video.srcObject = st.stream;
        if (testModePanelEl) testModePanelEl.classList.remove('hidden');
      }
    } else {
      await initStationCamera('station1');
    }
  } else if (multiStation && multiWindow) {
    // Dashboard mode
    if (singleStationView) singleStationView.classList.add('hidden');
    if (stationsGrid) stationsGrid.classList.add('hidden');
    if (dashboardView) dashboardView.classList.remove('hidden');

    // Populate the stations Map with state objects (no UI elements / no camera)
    // so the armed state machine and routeBarcode work correctly on the dashboard.
    for (const cfg of configs) {
      stations.set(cfg.id, {
        id: cfg.id,
        label: cfg.label,
        cameraDeviceId: cfg.cameraDeviceId || null,
        cameraResolution: cfg.cameraResolution || null,
        state: 'idle',
        stream: null,
        mediaRecorder: null,
        currentShippingCode: null,
        armedTimer: null,
        writeQueue: Promise.resolve(),
        elements: {
          card: null, video: null, badge: null, stateLabel: null,
          codeLabel: null, timerDisplay: null, timerEl: null,
          statusText: null, savedInfo: null, stopBtn: null, cameraError: null,
        },
      });
    }

    renderDashboard(configs);
    if (appSettings.testMode && testModePanelEl) testModePanelEl.classList.remove('hidden');
    initTestControls();
  } else {
    // Multi-station single-window grid
    if (singleStationView) singleStationView.classList.add('hidden');
    if (dashboardView) dashboardView.classList.add('hidden');
    if (stationsGrid) {
      stationsGrid.classList.remove('hidden');
      stationsGrid.innerHTML = '';
      // Set dynamic column class based on station count
      stationsGrid.classList.remove('grid-cols-1', 'grid-cols-2', 'grid-cols-3');
      const colClass = stationCount <= 1 ? 'grid-cols-1'
                     : stationCount <= 4 ? 'grid-cols-2'
                     : 'grid-cols-3';
      stationsGrid.classList.add(colClass);
    }

    for (const cfg of configs) {
      await buildStation(cfg, false);
    }

    // Init cameras (may be test mode)
    const settings2 = appSettings;
    for (const cfg of configs) {
      if (settings2.testMode) {
        const st = stations.get(cfg.id);
        if (st) {
          st.stream = createFakeStream();
          st.elements.video.srcObject = st.stream;
        }
      } else {
        await initStationCamera(cfg.id);
      }
    }
    if (settings2.testMode && testModePanelEl) {
      testModePanelEl.classList.remove('hidden');
    }
  }

  // Enumerate cameras and warn if not enough
  await enumerateCamerasAndWarn(stationCount, multiStation);

  // Render station test buttons (only visible in multi-station + test mode)
  renderTestStationButtons(stationCount, multiStation);

  // Wire test scan controls once (works regardless of single/multi-station mode)
  initTestControls();
}

function initTestControls() {
  const relay = (code) => {
    if (stationWindowId) {
      window.electronAPI.relayScan(code);
    } else {
      routeBarcode(code);
    }
  };
  if (testScanBtn) {
    testScanBtn.onclick = () => {
      const code = testScanInput ? testScanInput.value.trim() : '';
      if (code) { relay(code); testScanInput.value = ''; }
    };
  }
  if (testManualBtn) {
    testManualBtn.onclick = () => relay(MANUAL_SCAN_CODE);
  }
  if (testScanInput) {
    testScanInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        const code = testScanInput.value.trim();
        if (code) { relay(code); testScanInput.value = ''; }
      }
    };
  }
}

// ─── Build a station card ──────────────────────────────────────────────────────
async function buildStation(cfg, fullSize) {
  const sid = cfg.id;
  const num = parseInt(sid.replace('station', ''), 10);

  // Create state object
  const stateObj = {
    id: sid,
    label: cfg.label || `Station ${num}`,
    cameraDeviceId: cfg.cameraDeviceId || null,
    cameraResolution: cfg.cameraResolution || null,
    stream: null,
    mediaRecorder: null,
    writeQueue: Promise.resolve(),
    state: 'idle', // 'idle' | 'armed' | 'recording'
    armedTimer: null,
    currentShippingCode: null,
    timerInterval: null,
    timerSeconds: 0,
    overlayAnimFrame: null,
    overlayCanvas: null,
    hiddenVideo: null,
    elements: {}
  };
  stations.set(sid, stateObj);

  if (fullSize) {
    // Use the existing single-station DOM elements
    stateObj.elements = {
      card: singleStationView,
      video: document.getElementById('camera-preview'),
      badge: document.getElementById('recording-badge'),
      statusText: document.getElementById('status-message'),
      codeLabel: document.getElementById('current-code'),
      timerDisplay: document.getElementById('timer-display'),
      timerEl: document.getElementById('timer'),
      savedInfo: document.getElementById('saved-info'),
      stopBtn: document.getElementById('stop-recording-btn'),
      cameraError: document.getElementById('camera-error'),
      stateLabel: null, // no state badge in single view
    };

    // Wire stop button
    const stopBtn = stateObj.elements.stopBtn;
    if (stopBtn) {
      stopBtn.addEventListener('click', () => {
        if (stateObj.state !== 'recording' && !stateObj.currentShippingCode) return;
        logClient(`[${sid}] stop button pressed`);
        stopRecording(sid);
      });
    }

  } else {
    // Build a card element and append to grid
    const card = document.createElement('div');
    card.className = 'station-card station-idle';
    card.id = `station-card-${sid}`;
    card.innerHTML = `
      <div class="station-header">
        <span class="station-label-text">${cfg.label || `Station ${num}`}</span>
        <span class="station-state-badge badge-idle" id="badge-${sid}">${t('station.idle')}</span>
      </div>
      <div class="station-video-wrap">
        <video class="station-preview" id="video-${sid}" autoplay muted playsinline></video>
        <div class="station-rec-badge hidden" id="rec-badge-${sid}">\u25CF REC</div>
        <div class="station-camera-error hidden" id="camera-error-${sid}"></div>
      </div>
      <div class="station-code-label" id="code-${sid}"></div>
      <div class="station-timer hidden" id="timer-display-${sid}">
        <span>${t('scan.timerLabel')}</span> <span id="timer-${sid}">00:00</span>
      </div>
    `;
    if (stationsGrid) stationsGrid.appendChild(card);

    stateObj.elements = {
      card,
      video: document.getElementById(`video-${sid}`),
      badge: document.getElementById(`rec-badge-${sid}`),
      stateLabel: document.getElementById(`badge-${sid}`),
      codeLabel: document.getElementById(`code-${sid}`),
      timerDisplay: document.getElementById(`timer-display-${sid}`),
      timerEl: document.getElementById(`timer-${sid}`),
      statusText: null,
      savedInfo: null,
      stopBtn: null,
      cameraError: document.getElementById(`camera-error-${sid}`),
    };
  }

  return stateObj;
}

// ─── Camera init per station ──────────────────────────────────────────────────
/** Classify a getUserMedia failure so the operator gets an actionable message. */
function cameraFailureKind(err) {
  if (!err) return 'generic';
  if (err.name === 'OverconstrainedError') {
    return err.constraint === 'deviceId' ? 'notFound' : 'resolution';
  }
  if (err.name === 'NotFoundError') return 'notFound';
  if (err.name === 'NotReadableError' || err.name === 'TrackStartError') return 'busy';
  return 'generic';
}

/** Compact error description for app.log diagnostics. */
function cameraErrInfo(err) {
  if (!err) return 'unknown error';
  const name = err.name || 'Error';
  const constraint = err.constraint ? `/${err.constraint}` : '';
  return `${name}${constraint}: ${err.message || ''}`.trim();
}

async function initStationCamera(sid) {
  const st = stations.get(sid);
  if (!st) return;

  const videoEl = st.elements.video;
  const cameraError = st.elements.cameraError;

  // Each init gets a generation number. Late-resolving getUserMedia calls from
  // an older generation (retry, settings change, test mode) are stopped instead
  // of overwriting the current stream.
  st.cameraInitSeq = (st.cameraInitSeq || 0) + 1;
  const seq = st.cameraInitSeq;
  const isCurrent = () => stations.get(sid) === st && st.cameraInitSeq === seq;
  const startedAt = Date.now();

  function stopStreamTracks(stream) {
    try { stream.getTracks().forEach(tr => tr.stop()); } catch (_) {}
  }

  // Release any previous stream before acquiring the new one.
  if (st.stream) {
    stopStreamTracks(st.stream);
    st.stream = null;
  }
  if (videoEl) videoEl.srcObject = null;

  // Resolve the camera this station should use. An explicitly assigned camera
  // is honoured strictly — see the no-fallback rule below.
  const configuredId = st.cameraDeviceId || null;
  const camId = configuredId || appSettings.defaultCameraDeviceId || null;
  const resStr = st.cameraResolution || appSettings.defaultResolution || null;
  const audioWanted = !!appSettings.recordAudio;
  const cameraLabel = camId ? cameraDisplayLabel(camId) : '(system default)';
  const camDesc = `${configuredId ? 'assigned' : 'default'} camera ${JSON.stringify(camId)}${cameraLabel && cameraLabel !== camId ? ` "${cameraLabel}"` : ''}${resStr ? ` @ ${resStr}` : ''}`;

  function buildVideoConstraint(includeResolution) {
    const vc = {};
    if (camId) vc.deviceId = { exact: camId };
    if (includeResolution && resStr) {
      const parts = resStr.split('x');
      const w = parseInt(parts[0], 10);
      const h = parseInt(parts[1], 10);
      if (w && h) {
        vc.width  = { exact: w };
        vc.height = { exact: h };
      }
    }
    return Object.keys(vc).length > 0 ? vc : true;
  }

  function buildConstraints(includeResolution, includeAudio) {
    return {
      video: buildVideoConstraint(includeResolution),
      audio: !!includeAudio
    };
  }

  function showCameraError(message, opts = {}) {
    if (videoEl) videoEl.srcObject = null;
    if (cameraError) {
      cameraError.textContent = '';
      const textEl = document.createElement('span');
      textEl.className = 'camera-error-text';
      textEl.textContent = message;
      cameraError.appendChild(textEl);
      if (opts.retryable !== false) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'camera-retry-btn';
        retryBtn.textContent = t('status.cameraRetry');
        retryBtn.addEventListener('click', () => {
          retryBtn.disabled = true;
          logClient(`[camera] ${sid}: retry requested by operator`);
          initStationCamera(sid);
        });
        cameraError.appendChild(retryBtn);
      }
      cameraError.classList.remove('hidden');
    }
    setStationStatus(sid, 'idle');
  }

  // Guard against two stations being configured with the same camera. The
  // lower-numbered station keeps it; the others show a clear error instead of
  // silently duplicating the same feed in two cards.
  if (configuredId) {
    const myNum = parseInt(sid.replace('station', ''), 10) || 0;
    const ownerCfg = (appSettings.stations || []).find(c =>
      c.cameraDeviceId === configuredId &&
      (parseInt(String(c.id).replace('station', ''), 10) || 0) < myNum
    );
    if (ownerCfg) {
      const ownerLabel = ownerCfg.label || ownerCfg.id;
      logClient(`[camera] ${sid}: same camera ${JSON.stringify(configuredId)} already assigned to ${ownerCfg.id}`);
      showCameraError(t('status.cameraDuplicate', ownerLabel), { retryable: false });
      return;
    }
  }

  logClient(`[camera] ${sid}: open ${camDesc}, audio=${audioWanted ? 'on' : 'off'}, timeout=${CAMERA_OPEN_TIMEOUT_MS / 1000}s`);

  function launchRequest(constraints, tag, noAudio) {
    const req = {
      tag,
      noAudio: !!noAudio,
      startedAt: Date.now(),
      promise: null,
      lateWatched: false
    };
    try {
      req.promise = navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      req.promise = Promise.reject(err);
    }
    return req;
  }

  function adoptStream(stream, req, opts = {}) {
    if (!isCurrent() || st.stream) {
      stopStreamTracks(stream);
      const reason = !isCurrent() ? 'superseded' : 'station already has a stream';
      logClient(`[camera] ${sid}: ${req.tag} stream ignored (${reason}) after ${Date.now() - req.startedAt}ms`);
      return false;
    }
    st.stream = stream;
    if (videoEl) {
      videoEl.srcObject = stream;
      videoEl.muted = true; // always mute preview — audio goes to recording only, not speakers
    }
    if (cameraError) {
      cameraError.classList.add('hidden');
      cameraError.textContent = '';
    }
    const elapsed = Date.now() - req.startedAt;
    logClient(`[camera] ${sid}: opened ${req.tag}${opts.late ? ' (late)' : ''} in ${elapsed}ms (audioTracks=${stream.getAudioTracks().length})`);
    if (req.noAudio && audioWanted) {
      logClient(`[camera] ${sid}: microphone unavailable — recording without audio`);
      showGlobalWarning(t('status.cameraAudioUnavailable'));
    }
    return true;
  }

  // Leave a timed-out request running and adopt its stream if it resolves later
  // while this attempt is still the active one. Covers slow-waking USB cameras
  // (cold boot, selective suspend, power-saving webcams).
  function watchLateResolution(req) {
    if (req.lateWatched) return;
    req.lateWatched = true;
    req.promise.then(stream => {
      if (!isCurrent() || st.stream) {
        stopStreamTracks(stream);
        logClient(`[camera] ${sid}: late ${req.tag} stream resolved after ${Date.now() - req.startedAt}ms but was no longer needed — closed`);
        return;
      }
      adoptStream(stream, req, { late: true });
    }, err => {
      logClient(`[camera] ${sid}: ${req.tag} rejected after timeout (${Date.now() - req.startedAt}ms): ${cameraErrInfo(err)}`);
    });
  }

  function waitOutcome(req, timeoutMs = CAMERA_OPEN_TIMEOUT_MS) {
    return new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        logClient(`[camera] ${sid}: ${req.tag} timed out after ${timeoutMs}ms — keeping request pending for late recovery`);
        watchLateResolution(req);
        resolve({ status: 'timeout' });
      }, timeoutMs);
      req.promise.then(stream => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'ok', stream });
      }, err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        logClient(`[camera] ${sid}: ${req.tag} failed in ${Date.now() - req.startedAt}ms: ${cameraErrInfo(err)}`);
        resolve({ status: 'error', err });
      });
    });
  }

  function showFailure(err, isTimeout) {
    if (!isCurrent() || st.stream) return;
    const kind = isTimeout ? 'timeout' : cameraFailureKind(err);
    const timeoutSecs = Math.round(CAMERA_OPEN_TIMEOUT_MS / 1000);
    const msg = kind === 'timeout' ? t('status.cameraTimeout', timeoutSecs)
              : kind === 'notFound' ? t('status.cameraNotFound')
              : kind === 'busy' ? t('status.cameraBusy')
              : kind === 'resolution' ? t('status.resolutionNotSupported')
              : t('status.cameraError', (err && (err.message || err.name)) || '');
    const reason = isTimeout ? `timeout after ${timeoutSecs}s` : cameraErrInfo(err);
    logClient(`[camera] ${sid}: FAILED to open ${camDesc} (audio=${audioWanted ? 'on' : 'off'}, elapsed=${Date.now() - startedAt}ms): ${reason}`);
    showCameraError(msg);
    // Grid/dashboard have no room for a long error, so flash a banner as well.
    if (configuredId) showGlobalWarning(t('status.cameraStationUnavailable', st.label));
  }

  async function attemptOnce(useAudio, relaxed) {
    const resLabel = resStr ? (relaxed ? ` (default res, not ${resStr})` : ` (${resStr})`) : '';
    const tag = `${useAudio ? 'video+audio' : 'video-only'}${resLabel}`;
    const req = launchRequest(buildConstraints(!relaxed, useAudio), tag, !useAudio);
    const out = await waitOutcome(req);
    if (!isCurrent()) {
      if (out.status === 'ok') stopStreamTracks(out.stream);
      return null;
    }
    if (out.status === 'ok') {
      adoptStream(out.stream, req);
      return { done: true };
    }
    return out;
  }

  async function runCameraFlow(useAudio, relaxed, background) {
    let lastErr = null;
    for (let step = 0; step < 4; step++) {
      const out = await attemptOnce(useAudio, relaxed);
      if (!isCurrent() || st.stream) return;
      if (!out) return;
      if (out.done) return;
      if (out.status === 'timeout') {
        if (background) return; // timeout message is already shown; leave it pending
        showFailure(null, true);
        if (useAudio) {
          // The microphone may be the part that hangs. Keep the combined request
          // as a late candidate and try video-only in the background.
          logClient(`[camera] ${sid}: trying video-only fallback in background`);
          runCameraFlow(false, relaxed, true).catch(err => {
            logClient(`[camera] ${sid}: video-only fallback error: ${cameraErrInfo(err)}`);
          });
        }
        return;
      }
      lastErr = out.err;
      const kind = cameraFailureKind(lastErr);
      // Relax only the resolution for real constraint/bandwidth failures; never
      // fire a second request just because the first timed out.
      if (resStr && !relaxed && (kind === 'resolution' || kind === 'busy')) {
        logClient(`[camera] ${sid}: retrying with camera default resolution (${kind})`);
        relaxed = true;
        continue;
      }
      // If audio was requested, try again video-only before giving up on the camera.
      if (useAudio) {
        logClient(`[camera] ${sid}: retrying video-only without microphone (${cameraErrInfo(lastErr)})`);
        useAudio = false;
        continue;
      }
      break;
    }
    if (!isCurrent() || st.stream) return;
    if (background) {
      // Keep the timeout message as the primary error; the background
      // video-only attempt may have failed only because the timed-out request
      // still holds the device. Log the real reason for support.
      logClient(`[camera] ${sid}: background video-only fallback failed: ${cameraErrInfo(lastErr)}`);
      return;
    }
    showFailure(lastErr, false);
  }

  await runCameraFlow(audioWanted, false, false);
}

// ─── Camera re-init helper ────────────────────────────────────────────────────
// Properly releases old streams before re-acquiring. Called from settings change
// handlers (audio toggles, camera selection, resolution). Skips stations without
// a video element (dashboard mode).
async function reinitStationCameras() {
  for (const [sid, st] of stations) {
    if (!st.elements || !st.elements.video) continue;
    // Invalidate any pending getUserMedia from the previous attempt so a late
    // stream cannot overwrite the result of this re-init.
    st.cameraInitSeq = (st.cameraInitSeq || 0) + 1;
    // Release old stream from video element first
    st.elements.video.srcObject = null;
    if (st.stream) {
      st.stream.getTracks().forEach(tr => {
        tr.stop();
        st.stream.removeTrack(tr);
      });
      st.stream = null;
    }
    // Brief delay so the camera driver can release resources before re-acquiring
    await new Promise(r => setTimeout(r, 80));
    await initStationCamera(sid);
  }
}

// ─── Test station buttons ─────────────────────────────────────────────────────
function renderTestStationButtons(stationCount, multiStation) {
  if (!testStationRow || !testStationBtns) return;

  // Only show in multi-station mode with more than 1 station
  const show = multiStation && stationCount > 1;
  testStationRow.classList.toggle('hidden', !show);

  if (!show) return;

  testStationBtns.innerHTML = '';
  for (let i = 1; i <= stationCount; i++) {
    const sid = `station${i}`;
    const st = stations.get(sid);
    const label = st ? st.label : `Station ${i}`;
    const btn = document.createElement('button');
    btn.className = 'test-station-btn';
    btn.dataset.stationNum = i;
    btn.textContent = `${t('test.stationBtn', i)} [Ctrl+${i}]`;
    btn.title = label;
    btn.addEventListener('click', () => {
      if (!appSettings.testMode) return;
      const qrCode = `${STATION_QR_PREFIX}${i}`;
      if (stationWindowId) {
        window.electronAPI.relayScan(qrCode);
      } else {
        routeBarcode(qrCode);
      }
    });
    testStationBtns.appendChild(btn);
  }
}

// ─── Camera enumeration ───────────────────────────────────────────────────────
// Identical camera models report identical `label` values, so a bare label is
// useless for telling them apart. We therefore:
//   1. append an ordinal ("#1", "#2", …) when two devices share a label,
//   2. let the user store a friendly alias per deviceId (`settings.cameraAliases`),
//   3. mark cameras already selected by another station,
// and provide live preview + rename dialogs so the operator can verify which
// physical camera a deviceId actually points at.

let knownCameras = [];            // last enumerateDevices() videoinput list
let cameraPreviewStream = null;   // live stream shown in the preview modal
let cameraPreviewToken = 0;       // invalidates in-flight preview requests
let cameraRenameTarget = null;    // { deviceId, label } being renamed

function cameraAliasFor(deviceId) {
  const aliases = appSettings.cameraAliases || {};
  return (aliases[deviceId] || '').trim();
}

function baseCameraLabel(device, index) {
  return device.label || `Camera ${index + 1}`;
}

/** Map deviceId → display label (alias + duplicate-ordinal aware). */
function buildCameraLabels(videoDevices) {
  const counts = new Map();
  videoDevices.forEach((d, i) => {
    const base = baseCameraLabel(d, i);
    counts.set(base, (counts.get(base) || 0) + 1);
  });

  const seen = new Map();
  const labels = new Map();
  videoDevices.forEach((d, i) => {
    const base = baseCameraLabel(d, i);
    let label = base;
    if (counts.get(base) > 1) {
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      label = `${base} #${n}`;
    }
    const alias = cameraAliasFor(d.deviceId);
    if (alias) label = `${alias} · ${label}`;
    labels.set(d.deviceId, label);
  });
  return labels;
}

function cameraDisplayLabel(deviceId) {
  return buildCameraLabels(knownCameras).get(deviceId) || deviceId;
}

async function enumerateCamerasAndWarn(stationCount, multiStation) {
  if (!multiStation || stationCount <= 1) {
    if (cameraWarningEl) cameraWarningEl.classList.add('hidden');
    return;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    populateCameraDropdowns(videoDevices);
    if (videoDevices.length < stationCount) {
      if (cameraWarningEl) {
        cameraWarningEl.textContent = t('settings.cameraWarning', videoDevices.length, stationCount);
        cameraWarningEl.classList.remove('hidden');
      }
    } else {
      if (cameraWarningEl) cameraWarningEl.classList.add('hidden');
    }
  } catch (_) {}
}

function populateCameraDropdowns(videoDevices) {
  knownCameras = (videoDevices || []).slice();
  const labels = buildCameraLabels(knownCameras);
  // Only the camera selects — the resolution selects share the same CSS class.
  const selects = document.querySelectorAll('#station-config-area select[id^="cfg-cam-"]');
  selects.forEach(sel => {
    const currentVal = sel.value;
    // Keep first "not assigned" option
    while (sel.options.length > 1) sel.remove(1);
    knownCameras.forEach(d => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = labels.get(d.deviceId);
      sel.appendChild(opt);
    });
    if (currentVal) sel.value = currentVal;
  });
  updateCameraUsageMarkers();
  syncCameraToolButtons();
}

/** Append "— in use by Station N" to cameras selected by another station. */
function updateCameraUsageMarkers() {
  const selects = Array.from(document.querySelectorAll('#station-config-area select[id^="cfg-cam-"]'));
  if (selects.length === 0) return;
  const labels = buildCameraLabels(knownCameras);

  const usedBy = new Map(); // deviceId -> [stationId]
  selects.forEach(sel => {
    if (!sel.value) return;
    const sid = sel.id.replace('cfg-cam-', '');
    if (!usedBy.has(sel.value)) usedBy.set(sel.value, []);
    usedBy.get(sel.value).push(sid);
  });

  selects.forEach(sel => {
    const selfSid = sel.id.replace('cfg-cam-', '');
    Array.from(sel.options).forEach(opt => {
      if (!opt.value) return;
      let text = labels.get(opt.value) || opt.dataset.baseLabel || opt.textContent;
      opt.dataset.baseLabel = text;
      const others = (usedBy.get(opt.value) || []).filter(sid => sid !== selfSid);
      if (others.length) {
        const nums = others.map(sid => sid.replace('station', '')).join(', ');
        text += ` — ${t('settings.cameraInUse', nums)}`;
      }
      opt.textContent = text;
    });
  });
}

function syncCameraToolButtons() {
  document.querySelectorAll('#station-config-area .camera-select-wrap').forEach(wrap => {
    const camSel = wrap.querySelector('select[id^="cfg-cam-"]');
    const hasCam = !!(camSel && camSel.value);
    wrap.querySelectorAll('.camera-tool-btn').forEach(btn => { btn.disabled = !hasCam; });
  });
}

function syncDefaultCameraButtons() {
  const hasCam = !!(defaultCameraSel && defaultCameraSel.value);
  if (defaultCameraPreviewBtn) defaultCameraPreviewBtn.disabled = !hasCam;
  if (defaultCameraRenameBtn) defaultCameraRenameBtn.disabled = !hasCam;
}

// ─── Camera preview (identify a physical camera) ──────────────────────────────
async function openCameraPreview(deviceId, label) {
  if (!cameraPreviewModal || !deviceId) return;
  if (cameraPreviewTitle) cameraPreviewTitle.textContent = label || '';
  if (cameraPreviewError) {
    cameraPreviewError.textContent = '';
    cameraPreviewError.classList.add('hidden');
  }
  cameraPreviewModal.classList.remove('hidden');
  stopCameraPreview();
  const token = cameraPreviewToken;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    // Dialog was closed (or another preview started) while we were waiting
    if (token !== cameraPreviewToken) {
      stream.getTracks().forEach(tr => tr.stop());
      return;
    }
    cameraPreviewStream = stream;
    if (cameraPreviewVideo) cameraPreviewVideo.srcObject = stream;
  } catch (_) {
    if (token !== cameraPreviewToken) return;
    if (cameraPreviewError) {
      cameraPreviewError.textContent = t('settings.cameraPreviewError');
      cameraPreviewError.classList.remove('hidden');
    }
  }
}

function stopCameraPreview() {
  cameraPreviewToken++;
  if (cameraPreviewStream) {
    cameraPreviewStream.getTracks().forEach(tr => tr.stop());
    cameraPreviewStream = null;
  }
  if (cameraPreviewVideo) cameraPreviewVideo.srcObject = null;
}

function closeCameraPreview() {
  stopCameraPreview();
  if (cameraPreviewModal) cameraPreviewModal.classList.add('hidden');
}

// ─── Camera rename (persist a friendly alias per deviceId) ────────────────────
function openCameraRename(deviceId, deviceLabel) {
  if (!cameraRenameModal || !deviceId) return;
  cameraRenameTarget = { deviceId, label: deviceLabel || '' };
  if (cameraRenameDevice) cameraRenameDevice.textContent = deviceLabel || '';
  if (cameraRenameInput) cameraRenameInput.value = cameraAliasFor(deviceId);
  cameraRenameModal.classList.remove('hidden');
  setTimeout(() => {
    if (cameraRenameInput) {
      cameraRenameInput.focus();
      cameraRenameInput.select();
    }
  }, 0);
}

function closeCameraRename() {
  cameraRenameTarget = null;
  if (cameraRenameModal) cameraRenameModal.classList.add('hidden');
}

async function saveCameraAlias(value) {
  if (!cameraRenameTarget) return;
  const aliases = { ...(appSettings.cameraAliases || {}) };
  const name = (value || '').trim();
  if (name) aliases[cameraRenameTarget.deviceId] = name;
  else delete aliases[cameraRenameTarget.deviceId];

  await window.electronAPI.saveSettings({ cameraAliases: aliases });
  appSettings.cameraAliases = aliases;
  closeCameraRename();
  refreshCameraLabels();
}

function refreshCameraLabels() {
  if (knownCameras.length) populateCameraDropdowns(knownCameras);
  populateDefaultCameraDropdown(knownCameras);
}

// ─── Scanner routing (per-station scanners) ──────────────────────────────────
// The main process runs a hidden ScannerBridge.exe that reports every barcode
// together with the physical device path that typed it. A device path paired to
// a station routes scans straight to that station, so the operator no longer
// scans the station QR before every package.
let scannerMissingCheckTimer = null;

function shortScannerLabel(devicePath) {
  if (!devicePath || devicePath === '(unknown device)') return 'unknown';
  const vid = devicePath.match(/VID_([0-9A-F]+)&PID_([0-9A-F]+)/i);
  const port = devicePath.match(/#[0-9a-f]+&([0-9a-f]+)&0&0000#/i);
  let label = vid ? vid[1] + ':' + vid[2] : devicePath.slice(-12);
  if (port) label += ' \u00B7 ' + port[1];
  return label;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

function initScannerRoutingUI() {
  if (scannerRoutingToggle) {
    scannerRoutingToggle.addEventListener('change', async () => {
      const enabled = scannerRoutingToggle.checked;
      await window.electronAPI.saveSettings({ scannerRoutingEnabled: enabled });
      appSettings.scannerRoutingEnabled = enabled;
      updateScannerSettingsStatus();
    });
  }

  if (scannerMissingOkBtn) {
    scannerMissingOkBtn.addEventListener('click', () => {
      if (scannerMissingModal) scannerMissingModal.classList.add('hidden');
    });
  }
  if (scannerMissingModal) {
    const backdrop = scannerMissingModal.querySelector('.help-modal-backdrop');
    if (backdrop) backdrop.addEventListener('click', () => scannerMissingModal.classList.add('hidden'));
  }

  if (scannerPairCancelBtn) scannerPairCancelBtn.addEventListener('click', closeScannerPairing);
  if (scannerPairModal) {
    const backdrop = scannerPairModal.querySelector('.help-modal-backdrop');
    if (backdrop) backdrop.addEventListener('click', closeScannerPairing);
  }

  if (scannerClearCancelBtn) scannerClearCancelBtn.addEventListener('click', closeScannerClear);
  if (scannerClearOkBtn) {
    scannerClearOkBtn.addEventListener('click', async () => {
      const target = scannerClearTarget;
      closeScannerClear();
      if (target) await clearScannerPairing(target);
    });
  }
  if (scannerClearModal) {
    const backdrop = scannerClearModal.querySelector('.help-modal-backdrop');
    if (backdrop) backdrop.addEventListener('click', closeScannerClear);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (scannerMissingModal && !scannerMissingModal.classList.contains('hidden')) {
      scannerMissingModal.classList.add('hidden');
    }
    if (scannerPairModal && !scannerPairModal.classList.contains('hidden')) {
      closeScannerPairing();
    }
    if (scannerClearModal && !scannerClearModal.classList.contains('hidden')) {
      closeScannerClear();
    }
  });

  initScannerInputBlocking();
}

// Raw Input is global; while a text field is focused the bridge must ignore
// scans so typing in a form is never treated as a barcode.
function initScannerInputBlocking() {
  const sync = () => {
    const ae = document.activeElement;
    const editable = !!(ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable));
    window.electronAPI.setScannerBridgeInputBlocked(editable);
  };
  document.addEventListener('focusin', sync);
  document.addEventListener('focusout', () => setTimeout(sync, 0));
  sync();
}

function updateScannerSettingsStatus() {
  const enabled = !!appSettings.scannerRoutingEnabled;
  const multiWindow = !!appSettings.multiWindow;
  const usable = enabled && !multiWindow;

  if (scannerRoutingToggle) {
    scannerRoutingToggle.checked = enabled;
    scannerRoutingToggle.disabled = multiWindow;
  }
  if (scannerRoutingOptions) scannerRoutingOptions.classList.toggle('hidden', !enabled);

  if (scannerRoutingStatus) {
    if (multiWindow) {
      scannerRoutingStatus.textContent = t('scanner.multiWindowUnavailable');
    } else if (enabled && !scannerBridgeReady) {
      scannerRoutingStatus.textContent = t('scanner.bridgeOff');
    } else if (enabled) {
      scannerRoutingStatus.textContent = t('scanner.bridgeReady');
    } else {
      scannerRoutingStatus.textContent = '';
    }
    scannerRoutingStatus.classList.toggle('hidden', !enabled && !multiWindow);
  }

  if (!scannerStationList) return;

  const stationCount = parseInt(appSettings.stationCount, 10) || 1;
  const stationsCfg = appSettings.stations || [];
  const devices = appSettings.scannerDevices || {};

  const pairedByStation = {};
  Object.keys(devices).forEach((dev) => {
    pairedByStation[devices[dev]] = dev;
  });

  scannerStationList.innerHTML = '';
  for (let i = 1; i <= stationCount; i++) {
    const sid = 'station' + i;
    const cfg = stationsCfg.find((s) => s.id === sid) || {};
    const label = cfg.label || ('Station ' + i);
    const device = pairedByStation[sid] || '';
    const detected = !!device && scannerAvailableDevices.indexOf(device) !== -1;

    const row = document.createElement('div');
    row.className = 'scanner-station-row';

    const info = document.createElement('div');
    info.className = 'scanner-station-info';
    const title = document.createElement('span');
    title.className = 'scanner-station-title';
    title.textContent = 'S' + i + ' \u00B7 ' + label;
    const detail = document.createElement('span');
    detail.className = 'scanner-station-detail';
    if (!device) {
      detail.textContent = t('scanner.notPaired');
    } else if (!scannerBridgeReady) {
      detail.textContent = t('scanner.pairedBridgeOff', shortScannerLabel(device));
    } else if (detected) {
      detail.textContent = t('scanner.detected', shortScannerLabel(device));
    } else {
      detail.textContent = t('scanner.notDetected', shortScannerLabel(device));
      detail.classList.add('scanner-detail-warning');
    }
    info.appendChild(title);
    info.appendChild(detail);

    const actions = document.createElement('div');
    actions.className = 'scanner-station-actions';

    if (device) {
      // Paired: only Clear is shown. To use a different scanner the operator
      // clears the pairing first, then pairs again.
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn-outline scanner-clear-btn';
      clearBtn.textContent = t('scanner.clearBtn');
      clearBtn.addEventListener('click', () => confirmClearScannerPairing(sid));
      actions.appendChild(clearBtn);
    } else {
      const pairBtn = document.createElement('button');
      pairBtn.type = 'button';
      pairBtn.className = 'btn-outline';
      pairBtn.textContent = t('scanner.pairBtn');
      pairBtn.disabled = !usable || !scannerBridgeReady;
      pairBtn.addEventListener('click', () => openScannerPairing(sid));
      actions.appendChild(pairBtn);
    }

    row.appendChild(info);
    row.appendChild(actions);
    scannerStationList.appendChild(row);
  }
}

function openScannerPairing(sid) {
  if (!scannerBridgeReady || !appSettings.scannerRoutingEnabled || appSettings.multiWindow) return;

  scannerPairingTarget = sid;
  scannerPairingStage = 0;
  scannerPairingDevice = '';
  scannerPairingFirstAt = 0;
  const cfg = (appSettings.stations || []).find((s) => s.id === sid) || {};
  const label = cfg.label || sid;
  const num = sid.replace('station', '');

  if (scannerPairTitle) scannerPairTitle.textContent = t('scanner.pairTitle', label);
  if (scannerPairStatus) {
    scannerPairStatus.textContent = t('scanner.waiting', num);
    scannerPairStatus.className = 'scanner-pair-status';
  }
  if (scannerPairModal) {
    scannerPairModal.classList.remove('hidden');
    // Move focus off the Pair button; otherwise the scanner's Enter re-clicks it.
    const card = scannerPairModal.querySelector('.warn-modal-card');
    if (card) card.focus();
  }
}

function closeScannerPairing() {
  scannerPairingTarget = null;
  scannerPairingStage = 0;
  scannerPairingDevice = '';
  scannerPairingFirstAt = 0;
  if (scannerPairModal) scannerPairModal.classList.add('hidden');
}

function confirmClearScannerPairing(sid) {
  const cfg = (appSettings.stations || []).find((s) => s.id === sid) || {};
  const label = cfg.label || sid;
  scannerClearTarget = sid;
  if (scannerClearMessage) scannerClearMessage.textContent = t('scanner.clearConfirmBody', label);
  if (scannerClearModal) {
    scannerClearModal.classList.remove('hidden');
    if (scannerClearCancelBtn) scannerClearCancelBtn.focus();
  }
}

function closeScannerClear() {
  scannerClearTarget = null;
  if (scannerClearModal) scannerClearModal.classList.add('hidden');
}

async function handlePairingScan(device, code) {
  const target = scannerPairingTarget;
  if (!target) return;

  const num = target.replace('station', '');
  const scannedSid = parseStationQrCode(code);

  if (!device || device === '(unknown device)') {
    if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.unknownDevice');
    return;
  }

  // First scan: remember the device. Second scan from the SAME device confirms
  // that its path is stable enough to pair.
  if (scannerPairingStage === 0) {
    if (scannedSid !== target) {
      if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.wrongCode', code, num);
      return;
    }
    scannerPairingStage = 1;
    scannerPairingDevice = device;
    scannerPairingFirstAt = Date.now();
    if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.confirmScan', num);
    return;
  }

  if (scannedSid !== target) {
    scannerPairingStage = 0;
    scannerPairingDevice = '';
    scannerPairingFirstAt = 0;
    if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.wrongCode', code, num);
    return;
  }
  if (device !== scannerPairingDevice) {
    scannerPairingStage = 0;
    scannerPairingDevice = '';
    scannerPairingFirstAt = 0;
    if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.differentDevice', num);
    return;
  }
  if (Date.now() - scannerPairingFirstAt < 700) {
    // Almost certainly the same trigger being read twice, not a second scan.
    if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.confirmScan', num);
    return;
  }

  const devices = Object.assign({}, appSettings.scannerDevices || {});
  Object.keys(devices).forEach((key) => {
    if (devices[key] === target || key === device) delete devices[key];
  });
  devices[device] = target;

  await window.electronAPI.saveSettings({ scannerDevices: devices });
  appSettings.scannerDevices = devices;
  scannerPairingStage = 0;
  scannerPairingDevice = '';
  scannerPairingFirstAt = 0;
  scannerMissingShown = false;

  if (scannerAvailableDevices.indexOf(device) === -1) {
    scannerAvailableDevices.push(device);
  }
  if (scannerMissingModal) scannerMissingModal.classList.add('hidden');

  if (scannerPairStatus) scannerPairStatus.textContent = t('scanner.paired');
  setTimeout(() => {
    closeScannerPairing();
    updateScannerSettingsStatus();
  }, 700);
}

async function clearScannerPairing(sid) {
  const devices = Object.assign({}, appSettings.scannerDevices || {});
  Object.keys(devices).forEach((key) => {
    if (devices[key] === sid) delete devices[key];
  });
  await window.electronAPI.saveSettings({ scannerDevices: devices });
  appSettings.scannerDevices = devices;
  scannerMissingShown = false;
  updateScannerSettingsStatus();
}

function handleScannerScan(payload) {
  if (!payload) return;
  const code = String(payload.code || '').trim();
  const device = String(payload.device || '');
  if (!code) return;

  if (scannerPairingTarget) {
    handlePairingScan(device, code);
    return;
  }

  if (!scannerBridgeActive) return;

  logClient(`scan captured (device ${shortScannerLabel(device)}): ${JSON.stringify(code)}`);

  if (URL_SCAN_RE.test(code)) {
    logClient(`scan rejected (link, not a waybill): ${JSON.stringify(code)}`);
    showGlobalWarning(t('status.scanNotWaybill'));
    return;
  }

  // Station QR codes keep their global meaning (arm / cancel / stop).
  if (parseStationQrCode(code)) {
    routeBarcode(code);
    return;
  }

  const sid = (appSettings.scannerDevices || {})[device];
  if (sid && stations.has(sid)) {
    // A scan proves the device is connected now; refresh its settings status.
    if (scannerAvailableDevices.indexOf(device) === -1) {
      scannerAvailableDevices.push(device);
      updateScannerSettingsStatus();
      maybeShowMissingScanners();
    }
    // Direct station routing: the station's own state decides start vs stop.
    handleCodeForStation(sid, code);
  } else {
    // Unpaired scanner: keep the normal armed/QR flow.
    routeBarcode(code);
  }
}

function maybeShowMissingScanners() {
  if (!scannerBridgeActive) return;
  if (!appSettings.scannerRoutingEnabled || appSettings.multiWindow) return;
  if (!scannerAvailableDevices.length) return;

  const devices = appSettings.scannerDevices || {};
  const pairs = Object.keys(devices);
  if (!pairs.length) return;

  const missing = [];
  pairs.forEach((devicePath) => {
    if (scannerAvailableDevices.indexOf(devicePath) !== -1) return;
    const sid = devices[devicePath];
    const cfg = (appSettings.stations || []).find((s) => s.id === sid);
    missing.push(cfg && cfg.label ? cfg.label : sid);
  });

  if (!missing.length) {
    // All paired scanners are connected again: clear the warning state and close
    // the popup if it is still on screen.
    scannerMissingShown = false;
    if (scannerMissingModal) scannerMissingModal.classList.add('hidden');
    return;
  }
  if (scannerMissingShown) return;

  scannerMissingShown = true;
  if (scannerMissingList) {
    scannerMissingList.innerHTML = missing.map((label) => '<li>' + escapeHtml(label) + '</li>').join('');
  }
  if (scannerMissingModal) scannerMissingModal.classList.remove('hidden');
}

function scheduleMissingScannerCheck() {
  clearTimeout(scannerMissingCheckTimer);
  scannerMissingCheckTimer = setTimeout(() => {
    scannerMissingCheckTimer = null;
    maybeShowMissingScanners();
  }, 4000);
}


// ─── Camera resolution ────────────────────────────────────────────────────────
const COMMON_RESOLUTIONS = [
  { w: 640,  h: 480,  label: '640 × 480' },
  { w: 800,  h: 600,  label: '800 × 600' },
  { w: 1024, h: 768,  label: '1024 × 768' },
  { w: 1280, h: 720,  label: '1280 × 720 (HD)' },
  { w: 1600, h: 1200, label: '1600 × 1200' },
  { w: 1920, h: 1080, label: '1920 × 1080 (Full HD)' },
  { w: 2560, h: 1440, label: '2560 × 1440 (QHD)' },
  { w: 3840, h: 2160, label: '3840 × 2160 (4K)' },
];

async function queryCameraResolutions(deviceId) {
  // First try getCapabilities() — fast path works on most cameras
  try {
    const probeStream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 3840 }, height: { ideal: 2160 } }
    });
    const track = probeStream.getVideoTracks()[0];
    const caps = track.getCapabilities();
    track.stop();
    if (caps && caps.width && caps.height) {
      const matched = COMMON_RESOLUTIONS.filter(r =>
        r.w >= caps.width.min && r.w <= caps.width.max &&
        r.h >= caps.height.min && r.h <= caps.height.max
      );
      // If capabilities report a range that covers 1080p or higher, trust it
      if (matched.length > 0 && matched[matched.length - 1].w >= 1920) return matched;
      // Otherwise fall through to probing — getCapabilities() may be limited
    }
  } catch (_) {}

  // Probe each resolution with actual getUserMedia to discover real capabilities
  const timeout = (ms) => new Promise((_, rj) => setTimeout(rj, ms));
  const probe = async (res) => {
    try {
      const s = await Promise.race([
        navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: deviceId }, width: { exact: res.w }, height: { exact: res.h } }
        }),
        timeout(2500)
      ]);
      s.getTracks().forEach(t => t.stop());
      return res;
    } catch (_) { return null; }
  };
  const results = await Promise.allSettled(COMMON_RESOLUTIONS.map(probe));
  const supported = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  return supported.length > 0 ? supported : COMMON_RESOLUTIONS;
}

function populateResolutionSelect(sel, deviceId, currentValue) {
  if (!sel) return;
  sel.disabled = !deviceId;
  sel.innerHTML = `<option value="">${t('settings.resolutionDefault')}</option>`;
  if (!deviceId) {
    if (currentValue) sel.value = currentValue;
    return;
  }
  queryCameraResolutions(deviceId).then(resolutions => {
    resolutions.forEach(r => {
      const val = `${r.w}x${r.h}`;
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = r.label;
      sel.appendChild(opt);
    });
    if (currentValue) sel.value = currentValue;
  }).catch(() => {
    COMMON_RESOLUTIONS.forEach(r => {
      const val = `${r.w}x${r.h}`;
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = r.label;
      sel.appendChild(opt);
    });
    if (currentValue) sel.value = currentValue;
  });
}

function populateDefaultCameraDropdown(cameras) {
  if (!defaultCameraSel) return;
  const saved = appSettings.defaultCameraDeviceId || '';
  const labels = buildCameraLabels(cameras || []);
  defaultCameraSel.innerHTML = `<option value="">${t('settings.cameraDefault')}</option>`;
  (cameras || []).forEach(d => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = labels.get(d.deviceId);
    defaultCameraSel.appendChild(opt);
  });
  if (saved) defaultCameraSel.value = saved;
  syncDefaultCameraButtons();
}

async function populateDefaultCameraAndResolution() {
  let cameras = [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    cameras = devices.filter(d => d.kind === 'videoinput');
  } catch (_) {}
  knownCameras = cameras.slice();
  populateDefaultCameraDropdown(cameras);
  if (!defaultResolutionSel) return;
  const savedRes = appSettings.defaultResolution || '';
  const camId = (defaultCameraSel && defaultCameraSel.value) || (cameras.length > 0 ? cameras[0].deviceId : '');
  if (camId) {
    populateResolutionSelect(defaultResolutionSel, camId, savedRes);
  } else {
    defaultResolutionSel.innerHTML = `<option value="">${t('settings.resolutionDefault')}</option>`;
    if (savedRes) defaultResolutionSel.value = savedRes;
  }
}

function createFakeStream() {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  const ctx = canvas.getContext('2d');
  function draw() {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 640, 480);
    ctx.strokeStyle = '#1e3a5f';
    ctx.lineWidth = 1;
    for (let x = 0; x < 640; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 480); ctx.stroke(); }
    for (let y = 0; y < 480; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(640, y); ctx.stroke(); }
    ctx.fillStyle = '#f59e0b';
    ctx.font = 'bold 38px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('TEST MODE', 320, 200);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '20px monospace';
    ctx.fillText('Simulated Camera Stream', 320, 248);
    ctx.fillStyle = '#64748b';
    ctx.font = '16px monospace';
    ctx.fillText(new Date().toLocaleTimeString(), 320, 288);
    requestAnimationFrame(draw);
  }
  draw();
  return canvas.captureStream(15);
}

// ─── Video overlay compositing ─────────────────────────────────────────────────
// The raw camera stream is kept on the preview <video> element unchanged.
// For the saved recording we composite the camera into a hidden canvas and add
// a shipping-code label, live timestamp (bottom-left) and watermark (top-right).

function startCanvasOverlay(sid, code) {
  const st = stations.get(sid);
  if (!st || !st.stream) return;

  const track = st.stream.getVideoTracks()[0];
  const settings = track ? track.getSettings() : {};
  const w = settings.width  || 640;
  const h = settings.height || 480;

  const canvas = document.createElement('canvas');
  canvas.width  = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  const vid = document.createElement('video');
  vid.srcObject = st.stream;
  vid.muted = true;
  vid.playsInline = true;
  vid.play().catch(() => {});

  st.overlayCanvas = canvas;
  st.hiddenVideo   = vid;

  const FRAME_MS = 1000 / 30;
  let lastDraw = 0;

  function tick(now) {
    if (now - lastDraw >= FRAME_MS) {
      drawVideoOverlay(ctx, w, h, vid, code);
      lastDraw = now;
    }
    st.overlayAnimFrame = requestAnimationFrame(tick);
  }
  st.overlayAnimFrame = requestAnimationFrame(tick);
}

function stopCanvasOverlay(sid) {
  const st = stations.get(sid);
  if (!st) return;
  if (st.overlayAnimFrame !== null) {
    cancelAnimationFrame(st.overlayAnimFrame);
    st.overlayAnimFrame = null;
  }
  if (st.hiddenVideo) {
    st.hiddenVideo.srcObject = null;
    st.hiddenVideo = null;
  }
  st.overlayCanvas = null;
}

// Resolves once the hidden overlay <video> has presented its first camera frame,
// so recording doesn't begin on black frames. Falls back after a timeout so a
// stalled camera never blocks recording indefinitely.
function waitForVideoFirstFrame(vid, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!vid) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(finish, timeoutMs);
    try {
      vid.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        // Wait one more rAF so the next overlay draw paints a real frame.
        requestAnimationFrame(finish);
      });
    } catch (_) {
      clearTimeout(timer);
      finish();
    }
  });
}

// ─── Recording format selection ──────────────────────────────────────────────
// Native MP4 (H.264+AAC) is used when the browser's MediaRecorder supports it —
// on machines with a hardware H.264 encoder this moves encoding off the CPU.
// Otherwise we fall back to VP8/WebM, which works everywhere.

function getRecordingMimeType() {
  if (typeof MediaRecorder === 'undefined') return { mimeType: '', format: 'webm' };
  const mp4Candidates = [
    'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4'
  ];
  for (const mimeType of mp4Candidates) {
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, format: 'mp4' };
  }
  const webmCandidates = ['video/webm;codecs=vp8,opus', 'video/webm'];
  for (const mimeType of webmCandidates) {
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, format: 'webm' };
  }
  return { mimeType: '', format: 'webm' };
}

function drawVideoOverlay(ctx, w, h, vid, code) {
  // Draw camera frame
  if (vid.readyState >= 2) {
    ctx.drawImage(vid, 0, 0, w, h);
  } else {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
  }

  const now    = new Date();
  const ts     = now.getFullYear() + '-' +
                 String(now.getMonth() + 1).padStart(2, '0') + '-' +
                 String(now.getDate()).padStart(2, '0') + '  ' +
                 String(now.getHours()).padStart(2, '0') + ':' +
                 String(now.getMinutes()).padStart(2, '0') + ':' +
                 String(now.getSeconds()).padStart(2, '0');
  const label  = code || '';
  const margin = 14;
  const fsBig  = Math.max(14, Math.round(h * 0.036));
  const fsSmall = Math.max(12, Math.round(h * 0.028));

  // Top-left: shipping code (bold) + timestamp
  ctx.textAlign    = 'left';
  ctx.textBaseline = 'top';
  if (label) {
    ctx.font      = `bold ${fsBig}px monospace`;
    const tw      = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(margin - 4, margin - 2, tw + 8, fsBig + 4);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, margin, margin);
  }
  ctx.font      = `${fsSmall}px monospace`;
  const tsW     = ctx.measureText(ts).width;
  const tsY     = margin + fsBig + 6;
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(margin - 4, tsY - 2, tsW + 8, fsSmall + 4);
  ctx.fillStyle = '#e2e8f0';
  ctx.fillText(ts, margin, tsY);

  // Top-right: watermark
  const wmText = 'Packing Recorder';
  ctx.font      = `${fsSmall}px sans-serif`;
  ctx.textAlign    = 'right';
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.fillText(wmText, w - margin, margin);
}

// Tracks the currently playing audio so it can be stopped before the next clip
let _currentVoiceAudio = null;

/**
 * Plays a bundled voice announcement audio file.
 * @param {string} voiceKey  - e.g. 'voice.armed', 'voice.recording', etc.
 * @param {string} sid       - station id, e.g. 'station1', 'station2'
 */
function speak(voiceKey, sid) {
  if (!appSettings.voiceEnabled) return;
  const locale = appSettings.voiceLocale || 'id';
  const stateKey = voiceKey.replace('voice.', ''); // 'armed' | 'recording' | 'saved' | 'cancelled'
  const multiStation = appSettings.multiStation || false;
  const path = multiStation
    ? `voices/${locale}/station${parseInt(sid.replace('station', ''), 10)}-${stateKey}.mp3`
    : `voices/${locale}/generic-${stateKey}.mp3`;

  if (_currentVoiceAudio) { _currentVoiceAudio.pause(); _currentVoiceAudio = null; }
  const audio = new Audio(path);
  audio.playbackRate = parseFloat(appSettings.voiceSpeed) || 1.0;
  audio.volume = appSettings.voiceVolume != null ? parseFloat(appSettings.voiceVolume) : 1.0;
  _currentVoiceAudio = audio;
  audio.play().catch(() => {}); // silently ignore missing file errors
}

function announceDuplicate(sid) {
  if (appSettings.multiWindow && !stationWindowId) {
    pushToStationWindow(sid, { type: 'play-voice', voiceKey: 'voice.duplicate' });
  } else {
    speak('voice.duplicate', sid);
  }
}

/**
 * Plays multiple voice announcement clips in sequence, one after another.
 * @param {Array<{key: string, sid: string}>} items
 */
function speakSequence(items) {
  if (!appSettings.voiceEnabled || !items.length) return;
  const locale = appSettings.voiceLocale || 'id';
  const speed  = parseFloat(appSettings.voiceSpeed) || 1.0;
  const volume = appSettings.voiceVolume != null ? parseFloat(appSettings.voiceVolume) : 1.0;

  if (_currentVoiceAudio) { _currentVoiceAudio.pause(); _currentVoiceAudio = null; }

  function playNext(index) {
    if (index >= items.length) return;
    const { key, sid } = items[index];
    const stateKey = key.replace('voice.', '');
    const num = parseInt(sid.replace('station', ''), 10);
    const path = `voices/${locale}/station${num}-${stateKey}.mp3`;
    const audio = new Audio(path);
    audio.playbackRate = speed;
    audio.volume = volume;
    _currentVoiceAudio = audio;
    audio.onended = () => playNext(index + 1);
    audio.play().catch(() => playNext(index + 1)); // skip missing files
  }

  playNext(0);
}

// ─── Dashboard ────────────────────────────────────────────────────────────────
async function renderDashboard(configs) {
  if (!dashboardView) return;
  dashboardView.innerHTML = `
    <div class="dashboard-hint">${t('dashboard.hint')}</div>
    <div class="dashboard-grid" id="dashboard-grid"></div>
  `;
  const grid = document.getElementById('dashboard-grid');
  const openWindows = await window.electronAPI.getOpenStationWindows();

  configs.forEach(cfg => {
    const sid = cfg.id;
    const num = parseInt(sid.replace('station', ''), 10);
    const isOpen = openWindows.includes(sid);
    const card = document.createElement('div');
    card.className = 'dashboard-card';
    card.id = `dash-card-${sid}`;
    card.innerHTML = `
      <div class="dashboard-card-header">
        <span class="dashboard-station-name">${cfg.label || `Station ${num}`}</span>
        <span class="dashboard-state-badge badge-idle" id="dash-badge-${sid}">${t('station.idle')}</span>
      </div>
      <div class="dashboard-code" id="dash-code-${sid}"></div>
      <button class="dashboard-open-btn ${isOpen ? 'btn-open' : ''}" id="dash-btn-${sid}">
        ${isOpen ? t('dashboard.windowOpen') : t('dashboard.openWindow')}
      </button>
    `;
    grid.appendChild(card);

    document.getElementById(`dash-btn-${sid}`).addEventListener('click', async () => {
      await window.electronAPI.openStationWindow(sid);
      updateDashboardWindowButton(sid, true);
    });
  });
}

function updateDashboardWindowButton(sid, isOpen) {
  const btn = document.getElementById(`dash-btn-${sid}`);
  if (!btn) return;
  btn.textContent = isOpen ? t('dashboard.windowOpen') : t('dashboard.openWindow');
  btn.classList.toggle('btn-open', isOpen);
}

// ─── Scanner routing ──────────────────────────────────────────────────────────
// Global keydown listener — routes to the right station
document.addEventListener('keydown', (e) => {
  // While the scanner pairing / clear confirmation modal is open, the scanner's
  // Enter must not activate the still-focused button behind the modal (that
  // used to re-open the Pair dialog and reset the two-scan confirmation).
  if (e.key === 'Enter' && (scannerPairingTarget ||
      (scannerClearModal && !scannerClearModal.classList.contains('hidden')))) {
    e.preventDefault();
    return;
  }

  const ae = document.activeElement;
  if (ae) {
    const editable = ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable;
    if (editable) {
      const panel = ae.closest ? ae.closest('.tab-panel') : null;
      if (!panel || panel.classList.contains('active')) return;
    }
  }

  // ── Test mode: Ctrl+1–6 simulate STATION:X QR scans ────────────────────────
  // A modifier is required so digits inside a real barcode scan can never arm a
  // station (e.g. "SPXID06126166588C" contains 1 and 2).
  if (appSettings.testMode && appSettings.multiStation && e.ctrlKey && !e.altKey && !e.shiftKey &&
      /^Digit[1-6]$/.test(e.code || '')) {
    const num = parseInt(e.code.slice(5), 10);
    if (num <= (parseInt(appSettings.stationCount, 10) || 1)) {
      const qrCode = `${STATION_QR_PREFIX}${num}`;
      if (stationWindowId) {
        window.electronAPI.relayScan(qrCode);
      } else {
        routeBarcode(qrCode);
      }
      return;
    }
  }

  if (e.key === 'Enter') {
    const code = barcodeBuffer.trim();
    barcodeBuffer = '';
    clearTimeout(barcodeTimeout);
    barcodeTimeout = null;
    if (code.length > 0) {
      // The scanner bridge is the single source of barcode input while it runs:
      // it routes paired devices directly and sends unpaired scans through
      // routeBarcode. Skipping here prevents every scan being handled twice.
      if (scannerBridgeActive) return;
      if (code.length < MIN_BARCODE_LENGTH) {
        logClient(`scan rejected (too short ${code.length}): ${JSON.stringify(code)}`);
        showGlobalWarning(t('status.scanTooShort', code.length));
        return;
      }
      logClient(`scan captured: ${JSON.stringify(code)}`);
      // Station windows relay all scans to the dashboard for routing
      if (stationWindowId) {
        window.electronAPI.relayScan(code);
      } else {
        routeBarcode(code);
      }
    }
    return;
  }

  if (e.key.length === 1) {
    if (barcodeLastKeyAt && e.timeStamp - barcodeLastKeyAt > BARCODE_IDLE_RESET_MS) {
      barcodeBuffer = '';
    }
    barcodeLastKeyAt = e.timeStamp;
    barcodeBuffer += e.key;
    clearTimeout(barcodeTimeout);
    barcodeTimeout = setTimeout(() => {
      barcodeBuffer = '';
      barcodeTimeout = null;
    }, BARCODE_IDLE_RESET_MS);
  }
});

window.addEventListener('blur', () => {
  barcodeBuffer = '';
  barcodeLastKeyAt = 0;
  clearTimeout(barcodeTimeout);
  barcodeTimeout = null;
});


function routeBarcode(code) {
  // A URL/QR code (e.g. a "contact us"/website QR printed next to the waybill
  // label) is never a waybill. Recording it would start a stray recording that
  // blocks every following waybill scan until it is stopped by hand.
  // Checked here so every entry point is covered (keyboard wedge, test-mode
  // simulate controls, relayed scans from station windows).
  if (URL_SCAN_RE.test(code)) {
    logClient(`scan rejected (link, not a waybill): ${JSON.stringify(code)}`);
    showGlobalWarning(t('status.scanNotWaybill'));
    return;
  }

  // Station QR code (case-insensitive: some scanners lowercase the code)
  const stationSid = parseStationQrCode(code);
  if (stationSid) {
    handleStationQR(stationSid);
    return;
  }

  // MANUALSCAN: deliver to any armed station
  if (isManualScanCode(code)) {
    const armed = getArmedStation();
    if (armed) {
      handleCodeForStation(armed.id, MANUAL_SCAN_CODE);
      return;
    }

    // Single-station mode: deliver to station1
    const single = stations.get('station1');
    if (single && stations.size === 1) {
      handleCodeForStation('station1', MANUAL_SCAN_CODE);
      return;
    }

    // Multi-station, nothing armed: if exactly one station is mid-manual-
    // recording, re-scanning the manual code stops it (same convenience as the
    // waybill re-scan). An armed station always wins above, so arming then
    // scanning still starts a new manual recording. Two or more manual
    // recordings are ambiguous — the station QR has to be used.
    const manual = getManualRecordingStations();
    if (manual.length === 1) {
      logClient(`[${manual[0].id}] stop via manual code re-scan`);
      handleCodeForStation(manual[0].id, MANUAL_SCAN_CODE);
    } else {
      if (manual.length > 1) logClient('manual code ignored: multiple manual recordings in progress');
      showGlobalWarning(t('status.scanStationFirst'));
    }
    return;
  }

  // Regular barcode
  const multiStation = appSettings.multiStation || false;
  if (!multiStation || stations.size === 1) {
    // Single station mode — deliver directly
    handleCodeForStation('station1', code);
  } else {
    // Multi-station: re-scanning the waybill a station is already recording
    // stops that station, so the operator doesn't have to scan the station QR
    // again. This is checked before the armed station because an armed station
    // would only reject this code as a duplicate anyway.
    const recording = getRecordingStationByCode(code);
    if (recording) {
      logClient(`[${recording.id}] stop via waybill re-scan: ${JSON.stringify(code)}`);
      handleCodeForStation(recording.id, code);
    } else {
      // Route to armed station
      const armed = getArmedStation();
      if (armed) {
        handleCodeForStation(armed.id, code);
      } else {
        logClient(`scan ignored (no armed station): ${JSON.stringify(code)}`);
        showGlobalWarning(t('status.scanStationFirst'));
      }
    }
  }
}

/**
 * Send a command to an open station window (multi-window mode).
 * No-op if the window isn't open or we're not in multi-window mode.
 */
function pushToStationWindow(sid, command) {
  if (!appSettings.multiWindow) return;
  window.electronAPI.sendStationCommand(sid, command).catch(() => {});
}

function getArmedStation() {
  for (const [, st] of stations) {
    if (st.state === 'armed') return st;
  }
  return null;
}

function getRecordingStationByCode(code) {
  for (const [, st] of stations) {
    if (st.state === 'recording' && st.currentShippingCode === code) return st;
  }
  return null;
}

function getManualRecordingStations() {
  const list = [];
  for (const [, st] of stations) {
    if (st.state === 'recording' && typeof st.currentShippingCode === 'string' &&
        st.currentShippingCode.startsWith('MANUAL_')) {
      list.push(st);
    }
  }
  return list;
}

// ─── Station QR handler ────────────────────────────────────────────────────────
function handleStationQR(sid) {
  const st = stations.get(sid);
  if (!st) return;

  // A sensitive scanner can read the same station QR twice in a fraction of a
  // second. Without this, the first read arms the station and the second read
  // immediately cancels it, so the operator thinks the station is armed while
  // every waybill scan is rejected with "scan a station QR first".
  const now = Date.now();
  const sinceLast = now - (st.lastStationQrAt || 0);
  if (sinceLast < STATION_QR_DEBOUNCE_MS) {
    logClient(`[${sid}] station QR re-read ignored (${sinceLast}ms after arm/cancel)`);
    return;
  }
  st.lastStationQrAt = now;

  if (st.state === 'idle') {
    // Find any currently armed station that will be displaced
    let displacedId = null;
    for (const [otherId, other] of stations) {
      if (otherId !== sid && other.state === 'armed') {
        displacedId = otherId;
        break;
      }
    }

    if (displacedId) {
      // Cancel the displaced station (visual flash only — no voice yet)
      cancelArm(displacedId, false, true /* skipVoice */);
      // Arm new station (visual only — no voice yet)
      armStation(sid, true /* skipVoice */);
      // Speak combined phrase: "Station Two cancelled, Station Three waiting"
      speakSequence([
        { key: 'voice.cancelled', sid: displacedId },
        { key: 'voice.armed',     sid: sid },
      ]);
    } else {
      armStation(sid);
    }
  } else if (st.state === 'armed') {
    // Operator scanned their own station QR while armed — cancel
    cancelArm(sid, false);
  } else if (st.state === 'recording') {
    logClient(`[${sid}] stop via station QR`);
    pushToStationWindow(sid, { type: 'stop-recording' });
    stopRecording(sid);
  }
}

function armStation(sid, skipVoice = false) {
  const st = stations.get(sid);
  if (!st) return;
  st.state = 'armed';
  setStationStatus(sid, 'armed');
  if (!skipVoice) speak('voice.armed', sid);
  pushToStationWindow(sid, { type: 'set-status', state: 'armed' });

  const timeoutMs = (parseInt(appSettings.armedTimeoutSecs, 10) || 15) * 1000;
  st.armedTimer = setTimeout(() => {
    // Timeout-triggered cancel: silent (no flash, no voice — operator is gone)
    if (st.state === 'armed') cancelArm(sid, true);
  }, timeoutMs);
}

/**
 * Cancel the armed state of a station.
 * @param {string} sid
 * @param {boolean} silent    - true = quiet return to idle (timeout); false = flash (displaced)
 * @param {boolean} skipVoice - true = caller will handle voice themselves (combined phrase)
 */
function cancelArm(sid, silent = true, skipVoice = false) {
  const st = stations.get(sid);
  if (!st) return;
  clearTimeout(st.armedTimer);
  st.armedTimer = null;
  st.state = 'idle';

  if (silent) {
    // Quiet return to idle — operator walked away, no need to alarm
    setStationStatus(sid, 'idle');
    pushToStationWindow(sid, { type: 'set-status', state: 'idle' });
    if (statusMessage && stations.size === 1) {
      setStatus('waiting', t('status.stationCancelled', st.label));
    }
  } else {
    // Flash "CANCELLED" for 1500ms then fade to idle
    setStationStatus(sid, 'cancelled');
    pushToStationWindow(sid, { type: 'set-status', state: 'cancelled' });
    if (!skipVoice) speak('voice.cancelled', sid);
    setTimeout(() => {
      if (st.state === 'idle') {
        setStationStatus(sid, 'idle');
        pushToStationWindow(sid, { type: 'set-status', state: 'idle' });
      }
    }, 1500);
    if (statusMessage && stations.size === 1) {
      setStatus('waiting', t('status.stationCancelled', st.label));
    }
  }
}

// ─── Per-station barcode logic ─────────────────────────────────────────────────
async function handleCodeForStation(sid, code) {
  const st = stations.get(sid);
  if (!st) return;

  // In multi-window mode the dashboard has no camera stream for station windows.
  // It manages state only and delegates actual recording to the station window via IPC.
  const delegated = appSettings.multiWindow && !stationWindowId;

  if (isManualScanCode(code)) code = MANUAL_SCAN_CODE;

  if (code === MANUAL_SCAN_CODE) {
    if (!st.currentShippingCode) {
      const name = generateManualName();
      logClient(`[${sid}] start manual recording: ${name}`);
      clearArmedTimer(sid);
      st.state = 'recording';
      st.currentShippingCode = name;
      st.recordingStartedAt = Date.now();
      notifyRecordingState();
      if (delegated) setStationStatus(sid, 'recording');
      pushToStationWindow(sid, { type: 'start-recording', code: name });
      if (!delegated) await startRecording(sid, name);
    } else if (st.currentShippingCode.startsWith('MANUAL_')) {
      if (Date.now() - (st.recordingStartedAt || 0) < MIN_RECORDING_MS) {
        logClient(`[${sid}] stop ignored: MANUALSCAN re-read right after start`);
        return;
      }
      logClient(`[${sid}] stop manual recording: ${st.currentShippingCode}`);
      pushToStationWindow(sid, { type: 'stop-recording' });
      if (!delegated) stopRecording(sid);
      else { st.currentShippingCode = null; st.state = 'idle'; notifyRecordingState(); setStationStatus(sid, 'idle'); }
    } else {
      logClient(`[${sid}] manual scan ignored while recording: ${st.currentShippingCode}`);
      if (stations.size === 1 && statusMessage) {
        setStatus('warning', t('status.regularInProgress'));
      } else {
        showGlobalWarning(t('status.regularInProgress'));
      }
    }
    return;
  }

  if (!st.currentShippingCode) {
    // Check for duplicates — exact code match only (a recording of a different
    // but similar code must never block this waybill).
    const existing = await window.electronAPI.searchVideo(code, { exact: true });
    if (existing.length > 0) {
      const blocking = existing.map(e => e.filename).join(', ');
      logClient(`[${sid}] duplicate blocked: ${JSON.stringify(code)} (${existing.length} file(s): ${blocking})`);
      clearArmedTimer(sid);
      st.state = 'idle';
      setStationStatus(sid, 'idle');

      const singleViewVisible = stations.size === 1 && statusMessage &&
        singleStationView && !singleStationView.classList.contains('hidden');
      if (singleViewVisible) {
        setStatus('warning', t('status.duplicate', code, existing.length));
        const currentCodeEl = document.getElementById('current-code');
        if (currentCodeEl) currentCodeEl.textContent = t('status.switchToSearch', code);
        searchInput.value = code;
      } else if (st.elements.codeLabel) {
        st.elements.codeLabel.textContent = t('status.duplicateShort', code);
      }

      if (appSettings.multiWindow && !stationWindowId) {
        pushToStationWindow(sid, { type: 'duplicate-warning', code, count: existing.length, state: 'idle' });
      }
      announceDuplicate(sid);
      return;
    }
    if (st.currentShippingCode) return;
    logClient(`[${sid}] start recording: ${JSON.stringify(code)}`);
    clearArmedTimer(sid);
    st.state = 'recording';
    st.currentShippingCode = code;
    st.recordingStartedAt = Date.now();
    notifyRecordingState();
    if (delegated) setStationStatus(sid, 'recording');
    pushToStationWindow(sid, { type: 'start-recording', code });
    if (!delegated) await startRecording(sid, code);
  } else if (code === st.currentShippingCode) {
    const elapsed = Date.now() - (st.recordingStartedAt || 0);
    if (elapsed < MIN_RECORDING_MS) {
      // Scanner double read, not an intentional stop — don't create a junk file.
      logClient(`[${sid}] stop ignored: same code re-read ${elapsed}ms after start`);
      return;
    }
    logClient(`[${sid}] stop recording: ${JSON.stringify(code)}`);
    pushToStationWindow(sid, { type: 'stop-recording' });
    if (!delegated) stopRecording(sid);
    else { st.currentShippingCode = null; st.state = 'idle'; notifyRecordingState(); setStationStatus(sid, 'idle'); }
  } else {
    logClient(`[${sid}] scan ignored while recording ${JSON.stringify(st.currentShippingCode)}: ${JSON.stringify(code)}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('warning', t('status.finishCurrentFirst', st.currentShippingCode));
    } else {
      showGlobalWarning(t('status.finishCurrentFirst', st.currentShippingCode));
    }
  }
}


function clearArmedTimer(sid) {
  const st = stations.get(sid);
  if (!st) return;
  if (st.armedTimer) {
    clearTimeout(st.armedTimer);
    st.armedTimer = null;
  }
}

// ─── Recording ────────────────────────────────────────────────────────────────
// Notify main process whether any station is actively recording.
// Called after every state transition so the update dialog can be deferred.
function notifyRecordingState() {
  let anyRecording = false;
  for (const [, st] of stations) {
    if (st.state === 'recording') { anyRecording = true; break; }
  }
  window.electronAPI.setRecordingState(anyRecording);
}

function abortRecordingStart(sid, st) {
  st.currentShippingCode = null;
  st.state = 'idle';
  setStationStatus(sid, 'idle');
  notifyRecordingState();
  if (stationWindowId) {
    window.electronAPI.notifyDashboard({ type: 'recording-aborted', stationId: sid }).catch(() => {});
  }
}

async function startRecording(sid, code) {
  const st = stations.get(sid);
  if (!st) return;

  if (!st.stream) {
    logClient(`[${sid}] start failed (no stream) for ${JSON.stringify(code)}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('recording', t('status.cameraUnavailable', code));
    }
    abortRecordingStart(sid, st);
    return;
  }

  // Start canvas compositing overlay; record from canvas stream
  startCanvasOverlay(sid, code);

  // Wait for the hidden overlay video to present its first camera frame so the
  // recording doesn't begin with ~1s of black frames.
  await waitForVideoFirstFrame(st.hiddenVideo);

  // Pick native MP4 (H.264) when MediaRecorder supports it, else VP8/WebM.
  const recordingMime = getRecordingMimeType();
  const format = recordingMime.format === 'mp4' ? 'mp4' : 'webm';
  console.log(`[${sid}] Recording format:`, format, recordingMime.mimeType || '(default)');

  try {
    await window.electronAPI.beginVideoWrite(sid, code, format);
  } catch (err) {
    stopCanvasOverlay(sid);
    logClient(`[${sid}] start failed (beginVideoWrite) for ${JSON.stringify(code)}: ${err.message}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('waiting', t('status.failedOpenFile', err.message));
    }
    abortRecordingStart(sid, st);
    return;
  }

  st.writeQueue = Promise.resolve();

  const recordStream = (st.overlayCanvas && st.overlayCanvas.captureStream)
    ? st.overlayCanvas.captureStream(30)
    : st.stream;
  if (appSettings.recordAudio && st.stream) {
    st.stream.getAudioTracks().forEach(track => recordStream.addTrack(track));
  }
  const options = {};
  if (recordingMime.mimeType) options.mimeType = recordingMime.mimeType;
  if (st.overlayCanvas) {
    options.videoBitsPerSecond = computeVideoBitrate(st.overlayCanvas.width, st.overlayCanvas.height);
  }

  try {
    st.mediaRecorder = new MediaRecorder(recordStream, options);
  } catch (err) {
    stopCanvasOverlay(sid);
    await window.electronAPI.abortVideoWrite(sid).catch(() => {});
    logClient(`[${sid}] start failed (MediaRecorder) for ${JSON.stringify(code)}: ${err.message}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('waiting', t('status.failedStartRecorder', err.message));
    }
    abortRecordingStart(sid, st);
    return;
  }

  st.mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      st.writeQueue = st.writeQueue.then(async () => {
        const arrayBuffer = await e.data.arrayBuffer();
        await window.electronAPI.writeVideoChunk(sid, new Uint8Array(arrayBuffer));
      }).catch(err => console.error(`[${sid}] Chunk write error:`, err));
    }
  };

  st.mediaRecorder.onstop = () => {
    stopCanvasOverlay(sid);
    st.writeQueue.then(() => saveStationRecording(sid)).catch(() => saveStationRecording(sid));
  };

  try {
    st.mediaRecorder.start(500);
  } catch (err) {
    stopCanvasOverlay(sid);
    await window.electronAPI.abortVideoWrite(sid).catch(() => {});
    logClient(`[${sid}] start failed (mediaRecorder.start) for ${JSON.stringify(code)}: ${err.message}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('waiting', t('status.failedStartRecorder', err.message));
    }
    abortRecordingStart(sid, st);
    return;
  }

  // Update UI
  setStationStatus(sid, 'recording');
  logClient(`[${sid}] recording started: ${JSON.stringify(code)} (${format})`);
  speak('voice.recording', sid);
  const isManual = code.startsWith('MANUAL_');
  const displayLabel = isManual ? formatManualCode(code) : code;

  if (stations.size === 1 && statusMessage) {
    setStatus('recording', isManual
      ? t('status.manualRecordingActive', displayLabel)
      : t('status.recordingFor', code));
    const currentCodeEl = document.getElementById('current-code');
    if (currentCodeEl) {
      currentCodeEl.textContent = isManual
        ? t('status.manualRecording')
        : t('status.shippingCode', code);
    }
    if (savedInfo) savedInfo.classList.add('hidden');
    const stopBtn = st.elements.stopBtn;
    if (stopBtn) stopBtn.classList.remove('hidden');
  }

  if (st.elements.codeLabel) {
    st.elements.codeLabel.textContent = isManual ? formatManualCode(code) : code;
  }

  startStationTimer(sid);
}

function stopRecording(sid) {
  const st = stations.get(sid);
  if (!st) return;
  if (st.mediaRecorder && st.mediaRecorder.state !== 'inactive') {
    st.mediaRecorder.stop();
  } else if (!st.mediaRecorder && appSettings.multiWindow && !stationWindowId) {
    // Dashboard in multi-window mode: no local mediaRecorder, just clean up state
    st.currentShippingCode = null;
    st.state = 'idle';
    setStationStatus(sid, 'idle');
  }
  stopStationTimer(sid);
  if (st.elements.badge) st.elements.badge.classList.add('hidden');
  if (st.elements.stopBtn) st.elements.stopBtn.classList.add('hidden');
}

async function saveStationRecording(sid) {
  const st = stations.get(sid);
  if (!st) return;

  const savedCode = st.currentShippingCode;
  let eventType = 'recording-saved';

  try {
    const result = await window.electronAPI.endVideoWrite(sid);
    if (result && result.empty) {
      // No video data was captured (recording stopped immediately, camera not
      // delivering frames, …). main.js already deleted the file — never keep an
      // empty "recording", it would block this waybill as a duplicate forever.
      eventType = 'recording-aborted';
      logClient(`[${sid}] discarded empty recording for ${JSON.stringify(savedCode)}`);
      if (stations.size === 1 && statusMessage) {
        setStatus('warning', t('status.emptyRecording'));
      }
      const emptyInfo = st.elements.savedInfo;
      if (emptyInfo) {
        emptyInfo.textContent = t('status.emptyRecording');
        emptyInfo.classList.remove('hidden');
        emptyInfo.classList.add('warning');
      }
      if (st.elements.codeLabel) st.elements.codeLabel.textContent = '';
    } else {
      const sizeKb = (result.size / 1024).toFixed(1);
      logClient(`[${sid}] saved ${result.filename} (${sizeKb} KB)`);
      speak('voice.saved', sid);
      if (stations.size === 1 && statusMessage) {
        setStatus('saved', t('status.saved', result.filename));
        if (savedInfo) {
          savedInfo.textContent = t('status.savedInfo', result.filename, sizeKb);
          savedInfo.classList.remove('hidden', 'warning');
        }
      }
      if (st.elements.codeLabel) st.elements.codeLabel.textContent = '';
    }
  } catch (err) {
    eventType = 'recording-aborted';
    logClient(`[${sid}] save failed: ${err.message}`);
    if (stations.size === 1 && statusMessage) {
      setStatus('waiting', t('status.errorSaving', err.message));
    }
    stopCanvasOverlay(sid);
    await window.electronAPI.abortVideoWrite(sid).catch(() => {});
  }

  const isCurrent = !st.currentShippingCode || st.currentShippingCode === savedCode;
  if (isCurrent) {
    st.currentShippingCode = null;
    st.state = 'idle';
    notifyRecordingState();
    setStationStatus(sid, 'idle');
  }

  if (stationWindowId) {
    window.electronAPI.notifyDashboard({
      type: eventType,
      stationId: sid,
      code: savedCode
    }).catch(() => {});
  }

  loadRecordingsList().catch(() => {});
}

// ─── Station UI state ──────────────────────────────────────────────────────────
function setStationStatus(sid, state) {
  const st = stations.get(sid);
  if (!st) return;

  const { card, badge, stateLabel } = st.elements;

  if (card) {
    card.classList.remove('station-idle', 'station-armed', 'station-recording', 'station-cancelled');
    card.classList.add(`station-${state}`);
  }

  if (badge) {
    badge.classList.toggle('hidden', state !== 'recording');
  }

  if (stateLabel) {
    stateLabel.className = `station-state-badge badge-${state}`;
    if (state === 'idle')      stateLabel.textContent = t('station.idle');
    else if (state === 'armed')      stateLabel.textContent = t('station.armed');
    else if (state === 'recording')  stateLabel.textContent = t('station.recording');
    else if (state === 'cancelled')  stateLabel.textContent = t('station.cancelled');
  }

  // Update status bar when in station window (single station in map)
  if (stations.size === 1 && statusMessage) {
    if (state === 'armed')     setStatus('waiting', t('status.stationArmed', st.label));
    if (state === 'cancelled') setStatus('waiting', t('status.stationCancelled', st.label));
    if (state === 'idle')      setStatus('waiting', t('scan.waiting'));
  }

  // Update dashboard badge if dashboard exists
  const dashBadge = document.getElementById(`dash-badge-${sid}`);
  if (dashBadge) {
    dashBadge.className = `dashboard-state-badge badge-${state}`;
    if (state === 'idle')      dashBadge.textContent = t('station.idle');
    else if (state === 'armed')      dashBadge.textContent = t('station.armed');
    else if (state === 'recording')  dashBadge.textContent = t('station.recording');
    else if (state === 'cancelled')  dashBadge.textContent = t('station.cancelled');
  }
  const dashCode = document.getElementById(`dash-code-${sid}`);
  if (dashCode) {
    dashCode.textContent = st.currentShippingCode || '';
  }
}

function showGlobalWarning(msg) {
  // The single-station status line is hidden in grid and dashboard modes, so
  // also show a floating banner that is visible in every mode. Otherwise
  // warnings like "scan a station QR first" (and the ambiguous MANUALSCAN case)
  // are written to an invisible element and the operator sees nothing.
  if (statusMessage) {
    statusMessage.textContent = msg;
    statusMessage.className = 'status warning';
  }
  if (globalWarningEl) {
    globalWarningEl.textContent = msg;
    globalWarningEl.classList.remove('hidden');
    clearTimeout(globalWarningTimer);
    globalWarningTimer = setTimeout(() => {
      globalWarningEl.classList.add('hidden');
      globalWarningTimer = null;
    }, 3500);
  }
}

// ─── Per-station timer ────────────────────────────────────────────────────────
function startStationTimer(sid) {
  const st = stations.get(sid);
  if (!st) return;
  st.timerSeconds = 0;
  if (st.elements.timerDisplay) st.elements.timerDisplay.classList.remove('hidden');
  updateStationTimerDisplay(sid);
  st.timerInterval = setInterval(() => {
    st.timerSeconds++;
    updateStationTimerDisplay(sid);
  }, 1000);
}

function stopStationTimer(sid) {
  const st = stations.get(sid);
  if (!st) return;
  clearInterval(st.timerInterval);
  st.timerInterval = null;
  if (st.elements.timerDisplay) st.elements.timerDisplay.classList.add('hidden');
}

function updateStationTimerDisplay(sid) {
  const st = stations.get(sid);
  if (!st || !st.elements.timerEl) return;
  const m = String(Math.floor(st.timerSeconds / 60)).padStart(2, '0');
  const s = String(st.timerSeconds % 60).padStart(2, '0');
  st.elements.timerEl.textContent = `${m}:${s}`;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function logClient(message) {
  try {
    if (window.electronAPI && window.electronAPI.logClientEvent) {
      window.electronAPI.logClientEvent(message);
    }
  } catch (_) {}
  console.log(`[scan] ${message}`);
}

function labelFromId(sid) {
  const num = parseInt(sid.replace('station', ''), 10);
  return `Station ${num}`;
}

function generateManualName() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `MANUAL_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function computeVideoBitrate(w, h) {
  const pixels = (w || 1280) * (h || 720);
  const bps = Math.round(4000000 * (pixels / 921600));
  return Math.max(2000000, Math.min(bps, 50000000));
}

function formatManualCode(shippingCode) {
  const m = shippingCode.match(/^MANUAL_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  return shippingCode;
}

// ─── Status (single-station view helper) ─────────────────────────────────────
function setStatus(type, message) {
  if (!statusMessage) return;
  statusMessage.textContent = message;
  statusMessage.className = `status ${type}`;
  if (type === 'waiting') {
    const currentCodeEl = document.getElementById('current-code');
    if (currentCodeEl) currentCodeEl.textContent = '';
  }
}

// ─── Locale ───────────────────────────────────────────────────────────────────
if (localeSelect) {
  localeSelect.addEventListener('change', async () => {
    const locale = localeSelect.value;
    window._i18n.setLocale(locale);
    await window.electronAPI.saveSettings({ locale });
    applyTranslations();
  });
}

function applyTranslations() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    el.title = t(el.dataset.i18nTitle);
  });
  if (localeSelect) localeSelect.value = window._i18n.getLocale();

  // Update station state badges
  stations.forEach((st, sid) => setStationStatus(sid, st.state));

  if (trialDaysLeft !== null) {
    const trialBadgeText = document.getElementById('trial-badge-text');
    const trialBadge = document.getElementById('trial-badge');
    if (trialBadgeText && trialBadge && !trialBadge.classList.contains('hidden')) {
      trialBadgeText.textContent = t('trial.badge', trialDaysLeft);
    }
  }

  if (licenseDaysLeft !== null) {
    const licenseBadgeText = document.getElementById('license-badge-text');
    const licenseBadge = document.getElementById('license-badge');
    if (licenseBadgeText && licenseBadge && !licenseBadge.classList.contains('hidden')) {
      licenseBadgeText.textContent = t('license.badge', licenseDaysLeft);
    }
  }

  renderRecordingsList();
  updateScannerSettingsStatus();
}

// ─── License / Auth ───────────────────────────────────────────────────────────
const licenseOverlay   = document.getElementById('license-overlay');
const authSection      = document.getElementById('auth-section');
const buySection       = document.getElementById('buy-section');
const trialBadge       = document.getElementById('trial-badge');
const trialBadgeText   = document.getElementById('trial-badge-text');
const trialBuyBtn      = document.getElementById('trial-buy-btn');
const licenseBadge     = document.getElementById('license-badge');
const licenseBadgeText = document.getElementById('license-badge-text');
const licenseBuyBtn    = document.getElementById('license-buy-btn');
const licenseRefreshBtn = document.getElementById('license-refresh-btn');
const adminBadge       = document.getElementById('admin-badge');
const userInfo         = document.getElementById('user-info');
const welcomeText      = document.getElementById('welcome-text');
const logoutBtn        = document.getElementById('logout-btn');
const overlayLogoutBtn = document.getElementById('overlay-logout-btn');
const overlayBuyBtn    = document.getElementById('overlay-buy-btn');
const overlayRecoverBtn = document.getElementById('overlay-recover-btn');
const authFeedback     = document.getElementById('auth-feedback');
const buyFeedback      = document.getElementById('buy-feedback');
const testModeSettingRow = document.getElementById('test-mode-setting-row');

// Auth tab toggle
const tabLoginBtn    = document.getElementById('tab-login-btn');
const tabRegisterBtn = document.getElementById('tab-register-btn');
const loginForm      = document.getElementById('login-form');
const registerForm   = document.getElementById('register-form');

// Forgot-password elements (inside #login-form)
const forgotLink      = document.getElementById('forgot-link');
const forgotForm      = document.getElementById('forgot-form');
const forgotSubmitBtn = document.getElementById('forgot-submit-btn');
const forgotBackBtn   = document.getElementById('forgot-back-btn');
const loginEmailInput = document.getElementById('login-email');
const loginPassInput  = document.getElementById('login-password');
const loginBtn2Ref    = document.getElementById('login-btn'); // alias to avoid conflict with loginBtn below

/** Shows the forgot-password sub-form, hides normal login fields. */
function showForgotForm() {
  if (loginEmailInput) loginEmailInput.classList.add('hidden');
  if (loginPassInput)  loginPassInput.classList.add('hidden');
  if (forgotLink)      forgotLink.classList.add('hidden');
  if (loginBtn2Ref)    loginBtn2Ref.classList.add('hidden');
  if (forgotForm)      forgotForm.classList.remove('hidden');
  setAuthFeedback('', '');
  const fe = document.getElementById('forgot-email');
  if (fe) fe.value = '';
  if (fe) fe.focus();
}

/** Restores normal login fields, hides forgot-password sub-form. */
function showLoginFields() {
  if (loginEmailInput) loginEmailInput.classList.remove('hidden');
  if (loginPassInput)  loginPassInput.classList.remove('hidden');
  if (forgotLink)      forgotLink.classList.remove('hidden');
  if (loginBtn2Ref)    loginBtn2Ref.classList.remove('hidden');
  if (forgotForm)      forgotForm.classList.add('hidden');
  setAuthFeedback('', '');
}

if (forgotLink)    forgotLink.addEventListener('click', showForgotForm);
if (forgotBackBtn) forgotBackBtn.addEventListener('click', showLoginFields);

if (forgotSubmitBtn) {
  forgotSubmitBtn.addEventListener('click', doForgotPassword);
}
const forgotEmailInput = document.getElementById('forgot-email');
if (forgotEmailInput) {
  forgotEmailInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doForgotPassword(); });
}

async function doForgotPassword() {
  const email = (document.getElementById('forgot-email').value || '').trim();
  if (!email) { setAuthFeedback('error', t('auth.emptyFields')); return; }
  setAuthFeedback('', '');
  forgotSubmitBtn.disabled = true;
  forgotSubmitBtn.textContent = t('overlay.forgotSending');
  const result = await window.electronAPI.forgotPassword(email);
  forgotSubmitBtn.disabled = false;
  forgotSubmitBtn.textContent = t('overlay.forgotSubmitBtn');
  if (result.success) {
    // Show success message; hide the input + button so the user just sees the confirmation
    const fe = document.getElementById('forgot-email');
    if (fe) fe.classList.add('hidden');
    forgotSubmitBtn.classList.add('hidden');
    setAuthFeedback('success', t('overlay.forgotSent'));
  } else {
    setAuthFeedback('error', result.error || t('auth.loginFailed'));
  }
}

if (tabLoginBtn) {
  tabLoginBtn.addEventListener('click', () => {
    tabLoginBtn.classList.add('active');
    tabRegisterBtn.classList.remove('active');
    loginForm.classList.remove('hidden');
    registerForm.classList.add('hidden');
    showLoginFields();
    setAuthFeedback('', '');
  });
}
if (tabRegisterBtn) {
  tabRegisterBtn.addEventListener('click', () => {
    tabRegisterBtn.classList.add('active');
    tabLoginBtn.classList.remove('active');
    registerForm.classList.remove('hidden');
    loginForm.classList.add('hidden');
    showLoginFields();
    setAuthFeedback('', '');
  });
}

// Login handler
const loginBtn = document.getElementById('login-btn');
async function doLogin() {
  const email    = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  if (!email || !password) { setAuthFeedback('error', t('auth.emptyFields')); return; }
  setAuthFeedback('', '');
  loginBtn.disabled = true;
  loginBtn.textContent = t('auth.loggingIn');
  const result = await window.electronAPI.login({ email, password });
  loginBtn.disabled = false;
  loginBtn.textContent = t('overlay.loginBtn');
  if (result.success) {
    onAuthSuccess(result);
  } else {
    setAuthFeedback('error', result.error || t('auth.loginFailed'));
  }
}
if (loginBtn) {
  loginBtn.addEventListener('click', doLogin);
}
const loginPasswordInput = document.getElementById('login-password');
if (loginPasswordInput) {
  loginPasswordInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
}

// Register handler
const registerBtn = document.getElementById('register-btn');
if (registerBtn) {
  registerBtn.addEventListener('click', async () => {
    const username = document.getElementById('register-username').value.trim();
    const email    = document.getElementById('register-email').value.trim();
    const password = document.getElementById('register-password').value;
    const confirm  = document.getElementById('register-confirm').value;
    if (!username || !email || !password) { setAuthFeedback('error', t('auth.fillAllFields')); return; }
    if (password !== confirm) { setAuthFeedback('error', t('auth.passwordMismatch')); return; }
    if (password.length < 6)  { setAuthFeedback('error', t('auth.passwordTooShort')); return; }
    setAuthFeedback('', '');
    registerBtn.disabled = true;
    registerBtn.textContent = t('auth.creatingAccount');
    const result = await window.electronAPI.register({ username, email, password });
    registerBtn.disabled = false;
    registerBtn.textContent = t('overlay.registerBtn');
    if (result.success) {
      onAuthSuccess(result);
    } else {
      setAuthFeedback('error', result.error || t('auth.registerFailed'));
    }
  });
}

/** Called after a successful login or register. Shows the appropriate state. */
function onAuthSuccess(result) {
  const { username, role, licenseExpiresAt } = result;
  currentUserRole = role || 'user';

  // Show welcome + logout in nav
  if (welcomeText) welcomeText.textContent = t('nav.welcome', username);
  if (userInfo) userInfo.classList.remove('hidden');

  // Show/hide test mode toggle based on role
  applyRoleUI(role);

  const expiresAt = licenseExpiresAt ? new Date(licenseExpiresAt) : null;
  const licensed  = expiresAt && expiresAt > new Date();

  if (licensed) {
    // Close overlay, show license badge
    if (licenseOverlay) licenseOverlay.classList.add('hidden');
    const days = Math.ceil((expiresAt - new Date()) / 86400000);
    licenseDaysLeft = days;
    if (licenseBadgeText) licenseBadgeText.textContent = t ? t('license.badge', days) : `License: ${days} days left`;
    if (days <= 7 && licenseBadge) licenseBadge.classList.add('trial-badge-urgent');
    if (licenseBadge) licenseBadge.classList.remove('hidden');
    if (trialBadge) trialBadge.classList.add('hidden');
  } else {
    // Licensed status unknown / no license
    // Show loading spinner while we fetch trial state asynchronously
    if (authSection) authSection.classList.add('hidden');
    const overlayLoadingSection = document.getElementById('overlay-loading-section');
    if (overlayLoadingSection) overlayLoadingSection.classList.remove('hidden');
    // Check trial state inline (we need to await, so use a separate async call)
    _handlePostLoginTrialState();
  }
}

async function _handlePostLoginTrialState() {
  const overlayLoadingSection = document.getElementById('overlay-loading-section');
  // Re-fetch status to get trial info (we already have it in getLicenseStatus)
  const status = await window.electronAPI.getLicenseStatus();
  if (overlayLoadingSection) overlayLoadingSection.classList.add('hidden');
  if (status.licensed) {
    // License appeared (race condition / just activated) — call onAuthSuccess properly
    const days = status.licenseDaysLeft;
    licenseDaysLeft = days;
    if (licenseBadgeText) licenseBadgeText.textContent = t ? t('license.badge', days) : `License: ${days} days left`;
    if (days <= 7 && licenseBadge) licenseBadge.classList.add('trial-badge-urgent');
    if (licenseBadge) licenseBadge.classList.remove('hidden');
    if (licenseOverlay) licenseOverlay.classList.add('hidden');
    return;
  }
  if (!status.trialExpired) {
    // Trial still active — close overlay, show trial badge
    if (licenseOverlay) licenseOverlay.classList.add('hidden');
    const days = status.trialDaysLeft;
    trialDaysLeft = days;
    if (trialBadgeText) trialBadgeText.textContent = t ? t('trial.badge', days) : `Trial: ${days} days left`;
    if (days <= 2 && trialBadge) trialBadge.classList.add('trial-badge-urgent');
    if (trialBadge) trialBadge.classList.remove('hidden');
  } else {
    // Trial expired, no license — show buy section inside overlay
    if (authSection) authSection.classList.add('hidden');
    if (buySection) buySection.classList.remove('hidden');
    if (licenseOverlay) licenseOverlay.classList.remove('hidden');
  }
}

/** Shows/hides admin-only UI elements based on role. */
function applyRoleUI(role) {
  const isAdmin = role === 'admin';
  if (testModeSettingRow) {
    testModeSettingRow.classList.toggle('hidden', !isAdmin);
  }
  if (adminBadge) {
    adminBadge.classList.toggle('hidden', !isAdmin);
  }
  // Hide trial/license badges for admin — they don't need them
  if (isAdmin) {
    if (trialBadge)   trialBadge.classList.add('hidden');
    if (licenseBadge) licenseBadge.classList.add('hidden');
  }
}

// Buy button
if (overlayBuyBtn) {
  overlayBuyBtn.addEventListener('click', () => window.electronAPI.openPurchasePage());
}
if (trialBuyBtn) {
  trialBuyBtn.addEventListener('click', () => window.electronAPI.openPurchasePage());
}
if (licenseBuyBtn) {
  licenseBuyBtn.addEventListener('click', () => window.electronAPI.openPurchasePage());
}

// ── Help modal ──
(function initHelpModal() {
  const helpBtn      = document.getElementById('help-btn');
  const helpModal    = document.getElementById('help-modal');
  const helpCloseBtn = document.getElementById('help-close-btn');
  const backdrop     = helpModal ? helpModal.querySelector('.help-modal-backdrop') : null;
  const helpTabs     = helpModal ? helpModal.querySelectorAll('.help-tab') : [];
  const helpContents = helpModal ? helpModal.querySelectorAll('.help-tab-content') : [];
  const helpExtLink  = document.getElementById('help-open-website');
  const sendLogBtn   = document.getElementById('help-send-log-btn');
  const sendLogStatus = document.getElementById('help-send-log-status');

  if (!helpBtn || !helpModal) return;

  function openHelp() {
    if (sendLogBtn) sendLogBtn.disabled = false;
    if (sendLogStatus) {
      sendLogStatus.className = 'help-send-log-status';
      sendLogStatus.textContent = '';
    }
    helpModal.classList.remove('hidden');
  }
  function closeHelp() { helpModal.classList.add('hidden'); }

  helpBtn.addEventListener('click', openHelp);
  helpCloseBtn.addEventListener('click', closeHelp);
  if (backdrop) backdrop.addEventListener('click', closeHelp);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !helpModal.classList.contains('hidden')) closeHelp();
  });

  helpTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-help-tab');
      helpTabs.forEach(t => t.classList.remove('active'));
      helpContents.forEach(c => c.classList.add('hidden'));
      tab.classList.add('active');
      const content = document.getElementById(`help-tab-${target}`);
      if (content) content.classList.remove('hidden');
    });
  });

  if (helpExtLink) {
    helpExtLink.addEventListener('click', () => {
      window.electronAPI.openExternalUrl('https://packingrecorder.com/tutorial.html');
    });
  }

  if (sendLogBtn) {
    sendLogBtn.addEventListener('click', async () => {
      sendLogBtn.disabled = true;
      if (sendLogStatus) {
        sendLogStatus.className = 'help-send-log-status';
        sendLogStatus.textContent = t('help.logSending');
      }
      const result = await window.electronAPI.sendLog();
      sendLogBtn.disabled = false;
      if (!sendLogStatus) return;
      if (result.success) {
        sendLogStatus.className = 'help-send-log-status success';
        sendLogStatus.textContent = t('help.logSent', result.email || '');
      } else {
        sendLogStatus.className = 'help-send-log-status error';
        if (result.error === 'notLoggedIn') sendLogStatus.textContent = t('help.logNotLoggedIn');
        else if (result.error === 'noLog') sendLogStatus.textContent = t('help.logEmpty');
        else if (result.error === 'sessionExpired') sendLogStatus.textContent = t('help.logSessionExpired');
        else if (result.error === 'network') sendLogStatus.textContent = t('help.logNetwork');
        else sendLogStatus.textContent = t('help.logFailed');
      }
    });
  }
})();

// ── "Check My Payment" button — in the buy overlay (trial expired, no license) ──
if (overlayRecoverBtn) {
  overlayRecoverBtn.addEventListener('click', async () => {
    setBuyFeedback('', '');
    overlayRecoverBtn.disabled = true;
    overlayRecoverBtn.textContent = t('overlay.recovering');
    const result = await window.electronAPI.recoverLicense();
    overlayRecoverBtn.disabled = false;
    overlayRecoverBtn.textContent = t('overlay.checkPayment');

    if (result.recovered && result.licenseExpiresAt) {
      // License restored — update UI and close overlay
      const expiresAt = new Date(result.licenseExpiresAt);
      const days = Math.ceil((expiresAt - new Date()) / 86400000);
      licenseDaysLeft = days;
      if (licenseBadgeText) licenseBadgeText.textContent = t('license.badge', days);
      if (days <= 7 && licenseBadge) licenseBadge.classList.add('trial-badge-urgent');
      if (licenseBadge) licenseBadge.classList.remove('hidden');
      if (trialBadge) trialBadge.classList.add('hidden');
      setBuyFeedback('success', t('overlay.recoveredOk', result.count || 1));
      setTimeout(() => {
        if (licenseOverlay) licenseOverlay.classList.add('hidden');
      }, 1800);
    } else if (result.error) {
      setBuyFeedback('error', result.error);
    } else {
      setBuyFeedback('error', t('overlay.recoveredNone'));
    }
  });
}

// ── "Refresh ↺" button — in the nav license badge (licensed users) ──
if (licenseRefreshBtn) {
  licenseRefreshBtn.addEventListener('click', async () => {
    licenseRefreshBtn.disabled = true;
    licenseRefreshBtn.classList.add('spinning');
    const status = await window.electronAPI.getLicenseStatus();
    licenseRefreshBtn.disabled = false;
    licenseRefreshBtn.classList.remove('spinning');

    if (status.licensed) {
      const days = status.licenseDaysLeft;
      licenseDaysLeft = days;
      if (licenseBadgeText) licenseBadgeText.textContent = t('license.badge', days);
      if (days <= 7) {
        licenseBadge.classList.add('trial-badge-urgent');
      } else {
        licenseBadge.classList.remove('trial-badge-urgent');
      }
      // Brief flash to confirm update
      licenseBadge.style.transition = 'opacity 0.15s';
      licenseBadge.style.opacity = '0.4';
      setTimeout(() => { licenseBadge.style.opacity = '1'; }, 200);
    }
  });
}


// Logout
if (logoutBtn) {
  logoutBtn.addEventListener('click', async () => {
    await window.electronAPI.logout();
    stopLicensePoller();
    // Reset UI state
    if (userInfo) userInfo.classList.add('hidden');
    if (trialBadge) trialBadge.classList.add('hidden');
    if (licenseBadge) licenseBadge.classList.add('hidden');
    if (authSection) authSection.classList.remove('hidden');
    if (buySection) buySection.classList.add('hidden');
    // Re-show login tab by default
    if (tabLoginBtn) tabLoginBtn.click();
    if (licenseOverlay) licenseOverlay.classList.remove('hidden');
    // Reset inputs
    ['login-email','login-password','register-username','register-email','register-password','register-confirm']
      .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    setAuthFeedback('', '');
    // Hide test mode toggle (no role known after logout)
    applyRoleUI('user');
    currentUserRole = null;
    licenseDaysLeft = null;
    trialDaysLeft = null;
  });
}

// Overlay logout button (shown on expired/licenseExpired overlay) — delegates to logoutBtn
if (overlayLogoutBtn) {
  overlayLogoutBtn.addEventListener('click', () => {
    if (logoutBtn) logoutBtn.click();
  });
}

async function initLicense() {
  if (!licenseOverlay) return; // station window has no overlay
  const status = await window.electronAPI.getLicenseStatus();

  if (!status.loggedIn) {
    if (status.suspended) {
      // Account banned — show suspended overlay (no auth form, no buy form)
      showBuyOverlay('suspended');
      return;
    }
    // Show login/register overlay
    if (authSection) authSection.classList.remove('hidden');
    if (buySection) buySection.classList.add('hidden');
    licenseOverlay.classList.remove('hidden');
    return;
  }

  // Logged in — update nav with username and role
  if (welcomeText && status.username) welcomeText.textContent = t('nav.welcome', status.username);
  if (userInfo) userInfo.classList.remove('hidden');
  currentUserRole = status.role || 'user';
  applyRoleUI(currentUserRole);

  // Admins are never gated by trial or license
  if (currentUserRole === 'admin') return;

  if (status.licensed) {
    // Active license — show license countdown badge
    const days = status.licenseDaysLeft;
    licenseDaysLeft = days;
    if (licenseBadgeText) licenseBadgeText.textContent = t('license.badge', days);
    if (days <= 7 && licenseBadge) licenseBadge.classList.add('trial-badge-urgent');
    if (licenseBadge) licenseBadge.classList.remove('hidden');
    stopLicensePoller(); // already licensed, no need to poll
    return;
  }

  // Licensed but offline grace exhausted
  if (status.offlineLicenseExpired) {
    showBuyOverlay('offlineLicense');
    startLicensePoller();
    return;
  }

  if (!status.trialExpired) {
    // Trial still active — show trial badge, poll in background in case user purchases
    const days = status.trialDaysLeft;
    trialDaysLeft = days;
    if (trialBadgeText) trialBadgeText.textContent = t('trial.badge', days);
    if (days <= 2 && trialBadge) trialBadge.classList.add('trial-badge-urgent');
    if (trialBadge) trialBadge.classList.remove('hidden');
    startLicensePoller();
    return;
  }

  // Trial expired (genuine) or offline trial grace exhausted — show buy/offline overlay
  showBuyOverlay(status.offlineTrialExpired ? 'offlineTrial' : (status.hadLicense ? 'licenseExpired' : 'expired'));
  startLicensePoller();
}

// ─── Background license poller ────────────────────────────────────────────────
// Polls every 30s while user is in trial or expired state.
// When a license is detected, updates the UI without requiring a manual refresh.
let _licensePollerTimer = null;

function startLicensePoller() {
  if (_licensePollerTimer) return; // already running
  _licensePollerTimer = setInterval(async () => {
    const status = await window.electronAPI.getLicenseStatus();

    if (!status.loggedIn) {
      if (status.suspended) {
        stopLicensePoller();
        if (trialBadge) trialBadge.classList.add('hidden');
        if (licenseBadge) licenseBadge.classList.add('hidden');
        showBuyOverlay('suspended');
      }
      return;
    }

    if (status.licensed) {
      // License active (purchased or reconnected after offline block) — stop polling
      stopLicensePoller();

      const days = status.licenseDaysLeft;
      licenseDaysLeft = days;

      if (licenseBadgeText) licenseBadgeText.textContent = t('license.badge', days);
      if (days <= 7 && licenseBadge) licenseBadge.classList.add('trial-badge-urgent');
      if (licenseBadge) licenseBadge.classList.remove('hidden');
      if (trialBadge) trialBadge.classList.add('hidden');
      if (licenseOverlay) licenseOverlay.classList.add('hidden');
      return;
    }

    // Licensed but offline grace exhausted — show reconnect overlay
    if (status.offlineLicenseExpired) {
      showBuyOverlay('offlineLicense');
      return;
    }

    // Not licensed — update overlay variant (may have just reconnected during offline block)
    if (status.trialExpired) {
      showBuyOverlay(status.offlineTrialExpired ? 'offlineTrial' : (status.hadLicense ? 'licenseExpired' : 'expired'));
    } else {
      // Trial still active (reconnected after offline block while trial was still valid)
      if (licenseOverlay) licenseOverlay.classList.add('hidden');
      const days = status.trialDaysLeft;
      trialDaysLeft = days;
      if (trialBadgeText) trialBadgeText.textContent = t('trial.badge', days);
      if (days <= 2 && trialBadge) trialBadge.classList.add('trial-badge-urgent');
      else if (trialBadge) trialBadge.classList.remove('trial-badge-urgent');
      if (trialBadge) trialBadge.classList.remove('hidden');
    }
  }, 30000); // every 30 seconds
}

function stopLicensePoller() {
  if (_licensePollerTimer) {
    clearInterval(_licensePollerTimer);
    _licensePollerTimer = null;
  }
}

/**
 * Shows the buy/block overlay.
 * mode = 'expired'        → trial ended, show buy buttons
 * mode = 'licenseExpired' → paid license expired, show buy buttons
 * mode = 'offlineTrial'   → offline >1h during trial, hide buy buttons
 * mode = 'offlineLicense' → offline >24h during active license, hide buy buttons
 */
function showBuyOverlay(mode) {
  const overlayTitle  = document.getElementById('overlay-title');
  const overlaySub    = document.getElementById('overlay-sub');
  const overlayIcon   = document.getElementById('overlay-icon');
  const buyControls   = document.getElementById('overlay-buy-controls');
  const overlayLogout = document.getElementById('overlay-logout-btn');

  if (authSection) authSection.classList.add('hidden');
  if (buySection)  buySection.classList.remove('hidden');
  if (licenseOverlay) licenseOverlay.classList.remove('hidden');

  if (mode === 'suspended') {
    if (overlayIcon)   overlayIcon.textContent  = '🚫';
    if (overlayTitle)  overlayTitle.setAttribute('data-i18n', 'overlay.suspendedTitle');
    if (overlayTitle)  overlayTitle.textContent = t('overlay.suspendedTitle');
    if (overlaySub)    overlaySub.setAttribute('data-i18n', 'overlay.suspendedSub');
    if (overlaySub)    overlaySub.textContent   = t('overlay.suspendedSub');
    if (buyControls)   buyControls.classList.add('hidden');
    if (overlayLogout) overlayLogout.classList.remove('hidden');
  } else if (mode === 'offlineTrial') {
    if (overlayIcon)   overlayIcon.textContent  = '📡';
    if (overlayTitle)  overlayTitle.textContent = t('overlay.offlineTitle');
    if (overlaySub)    overlaySub.textContent   = t('overlay.offlineSub');
    if (buyControls)   buyControls.classList.add('hidden');
    if (overlayLogout) overlayLogout.classList.add('hidden');
  } else if (mode === 'offlineLicense') {
    if (overlayIcon)   overlayIcon.textContent  = '📡';
    if (overlayTitle)  overlayTitle.textContent = t('overlay.offlineLicenseTitle');
    if (overlaySub)    overlaySub.textContent   = t('overlay.offlineLicenseSub');
    if (buyControls)   buyControls.classList.add('hidden');
    if (overlayLogout) overlayLogout.classList.add('hidden');
  } else if (mode === 'licenseExpired') {
    if (overlayIcon)   overlayIcon.textContent  = '🔒';
    if (overlayTitle)  overlayTitle.textContent = t('overlay.licenseExpiredTitle');
    if (overlaySub)    overlaySub.textContent   = t('overlay.licenseExpiredSub');
    if (buyControls)   buyControls.classList.remove('hidden');
    if (overlayLogout) overlayLogout.classList.remove('hidden');
    // Fetch live pricing from server
    updateOverlayPricing();
  } else {
    // 'expired' — genuine trial end, show purchase UI
    if (overlayIcon)   overlayIcon.textContent  = '🔒';
    if (overlayTitle)  overlayTitle.textContent = t('overlay.title');
    if (overlaySub)    overlaySub.textContent   = t('overlay.sub');
    if (buyControls)   buyControls.classList.remove('hidden');
    if (overlayLogout) overlayLogout.classList.remove('hidden');
    // Fetch live pricing from server
    updateOverlayPricing();
  }
}

/** Populates the overlay currency dropdown and persists the user's choice. */
function initOverlayCurrency() {
  const select = document.getElementById('overlay-currency-select');
  if (!select) return;
  if (!CURRENCIES[overlayCurrency]) overlayCurrency = detectCurrency();
  select.innerHTML = '';
  Object.keys(CURRENCIES).forEach(code => {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = `${code} ${CURRENCIES[code].symbol.trim()}`;
    select.appendChild(opt);
  });
  select.value = overlayCurrency;
  select.addEventListener('change', async () => {
    overlayCurrency = select.value;
    await window.electronAPI.saveSettings({ currency: overlayCurrency });
    appSettings.currency = overlayCurrency;
    updateOverlayPricing();
  });
}

/** Fetches /pricing and updates the overlay price display dynamically. */
function updateOverlayPricing() {
  const effectiveEl = document.getElementById('overlay-price-effective');
  const originalEl  = document.getElementById('overlay-price-original');
  const badgeEl     = document.getElementById('overlay-promo-badge');
  const noteEl      = document.getElementById('overlay-price-note');
  const voiceLocale = appSettings.voiceLocale || 'id';
  const code        = overlayCurrency || 'IDR';
  const fmtIdr      = n => 'Rp ' + Number(n).toLocaleString('id-ID');

  const applyNote = idrAmount => {
    if (!noteEl) return;
    if (code === 'IDR') { noteEl.classList.add('hidden'); return; }
    const amount = fmtIdr(idrAmount);
    const raw = t('overlay.chargedInIdr', amount);
    noteEl.textContent = typeof raw === 'string' ? raw.replace('{amount}', amount) : String(raw);
    noteEl.classList.remove('hidden');
  };

  window.electronAPI.fetchPricing(code)
    .then(data => {
      if (!data) return;
      const local = data.local || {};
      const eff   = local.effectivePrice != null ? local.effectivePrice : convertStatic(data.effectivePrice, code);
      if (effectiveEl) effectiveEl.textContent = formatMoney(eff, code);
      if (data.promoActive) {
        const orig = local.publishedPrice != null ? local.publishedPrice : convertStatic(data.publishedPrice, code);
        if (originalEl) { originalEl.textContent = formatMoney(orig, code); originalEl.classList.remove('hidden'); }
        if (badgeEl)    { badgeEl.textContent = voiceLocale === 'id' ? data.promoLabelId : data.promoLabelEn; badgeEl.classList.remove('hidden'); }
      } else {
        if (originalEl) originalEl.classList.add('hidden');
        if (badgeEl)    badgeEl.classList.add('hidden');
      }
      applyNote(data.effectivePrice);
    })
    .catch(() => { /* silently keep static fallback */ });
}

function setAuthFeedback(type, msg) {
  if (!authFeedback) return;
  authFeedback.textContent = msg;
  authFeedback.className = 'license-feedback';
  if (type) authFeedback.classList.add(type);
  if (msg) authFeedback.classList.remove('hidden');
  else authFeedback.classList.add('hidden');
}

function setBuyFeedback(type, msg) {
  if (!buyFeedback) return;
  buyFeedback.textContent = msg;
  buyFeedback.className = 'license-feedback';
  if (type) buyFeedback.classList.add(type);
  if (msg) buyFeedback.classList.remove('hidden');
  else buyFeedback.classList.add('hidden');
}

// ─── Tab Navigation ───────────────────────────────────────────────────────────
function isAnyRecording() {
  for (const [, st] of stations) {
    if (st.state === 'recording') return true;
  }
  return false;
}

function showRecordingWarnModal() {
  const modal = document.getElementById('recording-warn-modal');
  if (modal) modal.classList.remove('hidden');
}

function stopAllRecordings() {
  const delegated = appSettings.multiWindow && !stationWindowId;
  for (const [sid, st] of stations) {
    if (st.state !== 'recording') continue;
    logClient(`[${sid}] stop-all requested`);
    if (delegated) pushToStationWindow(sid, { type: 'stop-recording' });
    stopRecording(sid);
  }
  notifyRecordingState();
}

function initRecordingWarnModal() {
  const modal = document.getElementById('recording-warn-modal');
  if (!modal) return;
  const okBtn   = document.getElementById('recording-warn-ok-btn');
  const stopBtn = document.getElementById('recording-warn-stop-btn');
  const backdrop = modal.querySelector('.help-modal-backdrop');
  const close = () => modal.classList.add('hidden');
  if (okBtn)    okBtn.addEventListener('click', close);
  if (stopBtn) {
    stopBtn.addEventListener('click', () => {
      stopAllRecordings();
      close();
      switchTab('settings', true);
    });
  }
  if (backdrop) backdrop.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) close();
  });
}

// Custom in-app delete confirmation modal (replaces native confirm(), whose
// focus-restore behavior after dismissal dropped focus to <body> and made the
// next search input get routed to the barcode scanner instead of the search box).
let deleteConfirmResolver = null;
function initDeleteConfirmModal() {
  const modal = document.getElementById('delete-confirm-modal');
  if (!modal) return;
  const okBtn     = document.getElementById('delete-confirm-ok-btn');
  const cancelBtn = document.getElementById('delete-confirm-cancel-btn');
  const nameEl    = document.getElementById('delete-confirm-name');
  const backdrop  = modal.querySelector('.help-modal-backdrop');
  let sourceEl = null;

  const close = (confirmed) => {
    modal.classList.add('hidden');
    if (!confirmed && sourceEl && sourceEl.isConnected) sourceEl.focus();
    sourceEl = null;
    if (deleteConfirmResolver) {
      const resolve = deleteConfirmResolver;
      deleteConfirmResolver = null;
      resolve(confirmed);
    }
  };

  if (okBtn)     okBtn.addEventListener('click', () => close(true));
  if (cancelBtn) cancelBtn.addEventListener('click', () => close(false));
  if (backdrop)  backdrop.addEventListener('click', () => close(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) close(false);
  });

  // Returns a Promise<boolean> — true if the user confirms the delete.
  // `source` is the delete button that opened the modal; focus returns to it on cancel.
  window.confirmDeleteModal = (filename, source) => {
    if (nameEl) nameEl.textContent = t('rec.confirmDelete', filename);
    sourceEl = source || null;
    modal.classList.remove('hidden');
    if (cancelBtn) cancelBtn.focus();
    return new Promise((resolve) => { deleteConfirmResolver = resolve; });
  };
}

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
}

function switchTab(tabId, force = false) {
  if (tabId === 'settings' && !force && isAnyRecording()) {
    showRecordingWarnModal();
    return;
  }
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) {
    ae.blur();
  }
  document.querySelectorAll('.tab-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tabId)
  );
  document.querySelectorAll('.tab-panel').forEach(p =>
    p.classList.toggle('active', p.id === `tab-${tabId}`)
  );
  // Re-read the folder so recordings added/removed outside the app (e.g. a file
  // deleted from the folder in Explorer) are reflected instead of a stale list.
  if (tabId === 'recordings') loadRecordingsList().catch(() => {});
}

// ─── Settings ─────────────────────────────────────────────────────────────────
async function loadSavedDir() {
  const activeDir = await window.electronAPI.ensureVideosDir();
  if (videosDirDisplay) videosDirDisplay.textContent = activeDir;
  const settings = appSettings;
  if (autoDeleteInput) autoDeleteInput.value = settings.autoDeleteDays || 0;
  updateAutoDeleteStatus(settings.autoDeleteDays || 0, null);
  if (testModeToggle) testModeToggle.checked = !!settings.testMode;

  // Voice settings
  const voiceEnabled = !!settings.voiceEnabled;
  const voiceLocale  = settings.voiceLocale || 'id';
  const voiceSpeed   = parseFloat(settings.voiceSpeed) || 1.0;
  const voiceVolume  = settings.voiceVolume != null ? parseFloat(settings.voiceVolume) : 1.0;
  if (voiceEnabledToggle) voiceEnabledToggle.checked = voiceEnabled;
  if (voiceLocaleSelect)  voiceLocaleSelect.value    = voiceLocale;
  if (voiceSpeedRange)  { voiceSpeedRange.value      = voiceSpeed; }
  if (voiceSpeedLabel)    voiceSpeedLabel.textContent = voiceSpeed.toFixed(1) + '×';
  if (voiceVolumeRange) { voiceVolumeRange.value     = voiceVolume; }
  if (voiceVolumeLabel)   voiceVolumeLabel.textContent = Math.round(voiceVolume * 100) + '%';
  if (voiceOptions)       voiceOptions.classList.toggle('hidden', !voiceEnabled);

  // Record audio setting
  if (recordAudioToggle) recordAudioToggle.checked = !!settings.recordAudio;

  // Camera and resolution settings
  populateDefaultCameraAndResolution();

  // Multi-station settings
  const multiStation = settings.multiStation || false;
  const stationCount = parseInt(settings.stationCount, 10) || 1;
  const multiWindow = settings.multiWindow || false;
  const armedTimeout = parseInt(settings.armedTimeoutSecs, 10) || 15;

  if (multiStationToggle) multiStationToggle.checked = multiStation;
  if (stationCountInput) stationCountInput.value = stationCount;
  if (multiWindowToggle) multiWindowToggle.checked = multiWindow;
  if (armedTimeoutInput) armedTimeoutInput.value = armedTimeout;

  toggleMultiStationUI(multiStation);
  renderStationConfigArea(stationCount, settings);
  if (localeSelect && settings.locale) localeSelect.value = settings.locale;
}

function toggleMultiStationUI(enabled) {
  const multiStationOptions = document.getElementById('multi-station-options');
  if (multiStationOptions) {
    multiStationOptions.classList.toggle('hidden', !enabled);
  }
}

function renderStationConfigArea(count, settings) {
  if (!stationConfigArea) return;
  const stationsCfg = settings.stations || [];
  stationConfigArea.innerHTML = `<h4 class="station-config-title" data-i18n="settings.stationConfigTitle">${t('settings.stationConfigTitle')}</h4>`;

  for (let i = 1; i <= count; i++) {
    const sid = `station${i}`;
    const saved = stationsCfg.find(s => s.id === sid) || {};
    const row = document.createElement('div');
    row.className = 'station-config-row';
    row.innerHTML = `
      <div class="station-config-num">S${i}</div>
      <div class="station-config-fields">
        <input type="text" class="station-label-input" id="cfg-label-${sid}"
          placeholder="${t('settings.stationLabel', i)}"
          value="${saved.label || `Station ${i}`}" />
        <div class="camera-select-wrap">
          <select class="station-camera-select" id="cfg-cam-${sid}">
            <option value="">${t('settings.cameraNotAssigned')}</option>
          </select>
          <button type="button" class="camera-tool-btn camera-preview-btn" data-camera-for="${sid}"
            title="${t('settings.cameraPreviewTitle')}" data-i18n-title="settings.cameraPreviewTitle">&#128065;</button>
          <button type="button" class="camera-tool-btn camera-rename-btn" data-camera-for="${sid}"
            title="${t('settings.cameraRenameTitle')}" data-i18n-title="settings.cameraRenameTitle">&#9998;</button>
        </div>
        <select class="station-camera-select station-resolution-select" id="cfg-res-${sid}">
          <option value="">${t('settings.resolutionDefault')}</option>
        </select>
      </div>
    `;
    stationConfigArea.appendChild(row);
  }
  // Trigger camera enum to populate dropdowns
  navigator.mediaDevices.enumerateDevices().then(devices => {
    populateCameraDropdowns(devices.filter(d => d.kind === 'videoinput'));
    // Restore saved device selections and populate resolution dropdowns
    stationsCfg.forEach(sc => {
      const camSel = document.getElementById(`cfg-cam-${sc.id}`);
      if (camSel && sc.cameraDeviceId) {
        camSel.value = sc.cameraDeviceId;
        const resSel = document.getElementById(`cfg-res-${sc.id}`);
        if (resSel) populateResolutionSelect(resSel, sc.cameraDeviceId, sc.cameraResolution);
      }
    });
    // Saved selections were restored after the dropdowns were built
    updateCameraUsageMarkers();
    syncCameraToolButtons();
  }).catch(() => {});
  // Wire camera select change to repopulate resolution dropdown
  document.querySelectorAll('.station-camera-select[id^="cfg-cam-"]').forEach(sel => {
    sel.addEventListener('change', () => {
      const sid = sel.id.replace('cfg-cam-', '');
      const resSel = document.getElementById(`cfg-res-${sid}`);
      if (resSel) populateResolutionSelect(resSel, sel.value, null);
      updateCameraUsageMarkers();
      syncCameraToolButtons();
    });
  });
  // Preview / rename buttons identify the physical camera behind a deviceId
  document.querySelectorAll('#station-config-area .camera-preview-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.cameraFor;
      const camSel = document.getElementById(`cfg-cam-${sid}`);
      if (!camSel || !camSel.value) return;
      openCameraPreview(camSel.value, cameraDisplayLabel(camSel.value));
    });
  });
  document.querySelectorAll('#station-config-area .camera-rename-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.cameraFor;
      const camSel = document.getElementById(`cfg-cam-${sid}`);
      if (!camSel || !camSel.value) return;
      openCameraRename(camSel.value, cameraDisplayLabel(camSel.value));
    });
  });

  // Station labels may have changed; refresh the scanner pairing rows too.
  updateScannerSettingsStatus();
}

if (multiStationToggle) {
  multiStationToggle.addEventListener('change', async () => {
    toggleMultiStationUI(multiStationToggle.checked);
    await window.electronAPI.saveSettings({ multiStation: multiStationToggle.checked });
    appSettings = await window.electronAPI.getSettings();

    // Rebuild stations to match new mode
    stations.forEach((st) => {
      if (st.stream) st.stream.getTracks().forEach(tr => tr.stop());
      stopStationTimer(st.id);
    });
    stations.clear();
    if (stationsGrid) stationsGrid.innerHTML = '';
    if (dashboardView) dashboardView.innerHTML = '';
    await initStations();
  });
}

if (stationCountInput) {
  stationCountInput.addEventListener('change', () => {
    let val = parseInt(stationCountInput.value, 10);
    if (isNaN(val) || val < 1) val = 1;
    if (val > MAX_STATIONS) val = MAX_STATIONS;
    stationCountInput.value = val;
    renderStationConfigArea(val, appSettings);
  });
}

if (saveStationsBtn) {
  saveStationsBtn.addEventListener('click', async () => {
    const multiStation = multiStationToggle ? multiStationToggle.checked : false;
    const stationCount = stationCountInput ? parseInt(stationCountInput.value, 10) || 1 : 1;
    const multiWindow = multiWindowToggle ? multiWindowToggle.checked : false;
    const armedTimeoutSecs = armedTimeoutInput ? parseInt(armedTimeoutInput.value, 10) || 15 : 15;

    const stations_cfg = [];
    for (let i = 1; i <= stationCount; i++) {
      const sid = `station${i}`;
      const labelEl = document.getElementById(`cfg-label-${sid}`);
      const camEl = document.getElementById(`cfg-cam-${sid}`);
      const resEl = document.getElementById(`cfg-res-${sid}`);
      stations_cfg.push({
        id: sid,
        label: labelEl ? labelEl.value.trim() || `Station ${i}` : `Station ${i}`,
        cameraDeviceId: camEl ? camEl.value || null : null,
        cameraResolution: resEl ? resEl.value || null : null,
      });
    }

    await window.electronAPI.saveSettings({
      multiStation, stationCount, multiWindow, armedTimeoutSecs, stations: stations_cfg
    });
    appSettings = await window.electronAPI.getSettings();
    updateScannerSettingsStatus();

    if (saveStationsStatus) {
      saveStationsStatus.textContent = t('settings.stationsSaved');
      saveStationsStatus.classList.remove('hidden');
      setTimeout(() => saveStationsStatus.classList.add('hidden'), 2500);
    }

    // Re-init stations to apply new config
    stations.forEach((st) => {
      if (st.stream) st.stream.getTracks().forEach(tr => tr.stop());
      stopStationTimer(st.id);
    });
    stations.clear();
    if (stationsGrid) stationsGrid.innerHTML = '';
    if (dashboardView) dashboardView.innerHTML = '';
    await initStations();
  });
}

if (printStationQrBtn) {
  printStationQrBtn.addEventListener('click', async () => {
    // Read live DOM values so Print QR reflects unsaved changes without needing Save first
    const stationCount = parseInt(stationCountInput ? stationCountInput.value : 1, 10) || 1;
    const stationsData = [];
    for (let i = 1; i <= stationCount; i++) {
      const sid = `station${i}`;
      const labelInput = document.getElementById(`cfg-label-${sid}`);
      const label = (labelInput && labelInput.value.trim()) || `Station ${i}`;
      stationsData.push({ id: sid, label, num: i });
    }
    const multiStationOn = multiStationToggle ? multiStationToggle.checked : (appSettings.multiStation || false);
    await window.electronAPI.openPrintStations(stationsData, multiStationOn);
  });
}

if (testModeToggle) {
  testModeToggle.addEventListener('change', async () => {
    await window.electronAPI.saveSettings({ testMode: testModeToggle.checked });
    await applyTestMode(testModeToggle.checked);
  });
}

if (voiceEnabledToggle) {
  voiceEnabledToggle.addEventListener('change', async () => {
    const enabled = voiceEnabledToggle.checked;
    await window.electronAPI.saveSettings({ voiceEnabled: enabled });
    appSettings.voiceEnabled = enabled;
    if (voiceOptions) voiceOptions.classList.toggle('hidden', !enabled);
  });
}

if (recordAudioToggle) {
  recordAudioToggle.addEventListener('change', async () => {
    const enabled = recordAudioToggle.checked;
    await window.electronAPI.saveSettings({ recordAudio: enabled });
    appSettings.recordAudio = enabled;
    // Re-init cameras to apply the new audio constraint immediately
    await reinitStationCameras();
  });
}

if (defaultResolutionSel) {
  defaultResolutionSel.addEventListener('change', async () => {
    const val = defaultResolutionSel.value || null;
    await window.electronAPI.saveSettings({ defaultResolution: val });
    appSettings.defaultResolution = val;
    // Re-init cameras to apply the new resolution
    await reinitStationCameras();
  });
}

if (defaultCameraSel) {
  defaultCameraSel.addEventListener('change', async () => {
    const val = defaultCameraSel.value || null;
    await window.electronAPI.saveSettings({ defaultCameraDeviceId: val });
    appSettings.defaultCameraDeviceId = val;
    syncDefaultCameraButtons();
    // Re-populate resolution dropdown for the new camera
    populateDefaultCameraAndResolution();
    // Re-init cameras to apply the new camera
    await reinitStationCameras();
  });
}

// ─── Camera preview / rename dialogs ─────────────────────────────────────────
if (defaultCameraPreviewBtn) {
  defaultCameraPreviewBtn.addEventListener('click', () => {
    const deviceId = defaultCameraSel ? defaultCameraSel.value : '';
    if (!deviceId) return;
    openCameraPreview(deviceId, cameraDisplayLabel(deviceId));
  });
}

if (defaultCameraRenameBtn) {
  defaultCameraRenameBtn.addEventListener('click', () => {
    const deviceId = defaultCameraSel ? defaultCameraSel.value : '';
    if (!deviceId) return;
    openCameraRename(deviceId, cameraDisplayLabel(deviceId));
  });
}

if (cameraPreviewCloseBtn) {
  cameraPreviewCloseBtn.addEventListener('click', closeCameraPreview);
}
if (cameraPreviewModal) {
  const backdrop = cameraPreviewModal.querySelector('.help-modal-backdrop');
  if (backdrop) backdrop.addEventListener('click', closeCameraPreview);
}

if (cameraRenameSaveBtn) {
  cameraRenameSaveBtn.addEventListener('click', () => {
    saveCameraAlias(cameraRenameInput ? cameraRenameInput.value : '');
  });
}
if (cameraRenameClearBtn) {
  cameraRenameClearBtn.addEventListener('click', () => saveCameraAlias(''));
}
if (cameraRenameCancelBtn) {
  cameraRenameCancelBtn.addEventListener('click', closeCameraRename);
}
if (cameraRenameCloseBtn) {
  cameraRenameCloseBtn.addEventListener('click', closeCameraRename);
}
if (cameraRenameModal) {
  const backdrop = cameraRenameModal.querySelector('.help-modal-backdrop');
  if (backdrop) backdrop.addEventListener('click', closeCameraRename);
}
if (cameraRenameInput) {
  cameraRenameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveCameraAlias(cameraRenameInput.value);
    }
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (cameraPreviewModal && !cameraPreviewModal.classList.contains('hidden')) closeCameraPreview();
  if (cameraRenameModal && !cameraRenameModal.classList.contains('hidden')) closeCameraRename();
});

// Keep camera lists fresh when cameras are plugged in or removed
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter(d => d.kind === 'videoinput');
      populateCameraDropdowns(videoDevices);
      populateDefaultCameraDropdown(videoDevices);
    } catch (_) {}
  });
}

if (voiceLocaleSelect) {
  voiceLocaleSelect.addEventListener('change', async () => {
    const locale = voiceLocaleSelect.value;
    await window.electronAPI.saveSettings({ voiceLocale: locale });
    appSettings.voiceLocale = locale;
  });
}

if (voiceSpeedRange) {
  voiceSpeedRange.addEventListener('input', () => {
    const speed = parseFloat(voiceSpeedRange.value);
    if (voiceSpeedLabel) voiceSpeedLabel.textContent = speed.toFixed(1) + '×';
  });
  voiceSpeedRange.addEventListener('change', async () => {
    const speed = parseFloat(voiceSpeedRange.value);
    await window.electronAPI.saveSettings({ voiceSpeed: speed });
    appSettings.voiceSpeed = speed;
  });
}

if (voiceVolumeRange) {
  voiceVolumeRange.addEventListener('input', () => {
    const vol = parseFloat(voiceVolumeRange.value);
    if (voiceVolumeLabel) voiceVolumeLabel.textContent = Math.round(vol * 100) + '%';
  });
  voiceVolumeRange.addEventListener('change', async () => {
    const vol = parseFloat(voiceVolumeRange.value);
    await window.electronAPI.saveSettings({ voiceVolume: vol });
    appSettings.voiceVolume = vol;
  });
}

if (voiceTestBtn) {
  voiceTestBtn.addEventListener('click', () => {
    // Read live DOM values so the test reflects unsaved changes immediately
    const locale  = (voiceLocaleSelect  ? voiceLocaleSelect.value  : null) || appSettings.voiceLocale || 'id';
    const speed   = parseFloat(voiceSpeedRange  ? voiceSpeedRange.value  : appSettings.voiceSpeed)  || 1.0;
    const volume  = parseFloat(voiceVolumeRange ? voiceVolumeRange.value : appSettings.voiceVolume);
    const multiStation = appSettings.multiStation || false;
    const path = multiStation
      ? `voices/${locale}/station1-recording.mp3`
      : `voices/${locale}/generic-recording.mp3`;
    if (_currentVoiceAudio) { _currentVoiceAudio.pause(); _currentVoiceAudio = null; }
    const audio = new Audio(path);
    audio.playbackRate = speed;
    audio.volume = isNaN(volume) ? 1.0 : volume;
    _currentVoiceAudio = audio;
    audio.play().catch(() => {});
  });
}

async function applyTestMode(enabled) {
  stations.forEach((st) => {
    // Cancel any in-flight / late-adopting real camera request before switching.
    st.cameraInitSeq = (st.cameraInitSeq || 0) + 1;
    if (st.stream) {
      st.stream.getTracks().forEach(tr => tr.stop());
      st.stream = null;
    }
    if (st.elements && st.elements.cameraError) {
      st.elements.cameraError.classList.add('hidden');
      st.elements.cameraError.textContent = '';
    }
  });

  if (enabled) {
    stations.forEach((st) => {
      st.stream = createFakeStream();
      if (st.elements.video) st.elements.video.srcObject = st.stream;
    });
    if (testModePanelEl) testModePanelEl.classList.remove('hidden');
  } else {
    if (testModePanelEl) testModePanelEl.classList.add('hidden');
    // Hide station test row when test mode is off
    if (testStationRow) testStationRow.classList.add('hidden');
    for (const [sid] of stations) {
      await initStationCamera(sid);
    }
    return;
  }

  // Re-render station buttons to reflect current station count
  const multiStation = appSettings.multiStation || false;
  const stationCount = parseInt(appSettings.stationCount, 10) || 1;
  renderTestStationButtons(stationCount, multiStation);
}

if (saveAutoDeleteBtn) {
  saveAutoDeleteBtn.addEventListener('click', async () => {
    const days = parseInt(autoDeleteInput.value, 10);
    if (isNaN(days) || days < 0) { autoDeleteInput.value = 0; return; }
    await window.electronAPI.saveSettings({ autoDeleteDays: days });
    const result = await window.electronAPI.deleteOldRecordings();
    updateAutoDeleteStatus(days, result);
    await loadRecordingsList();
  });
}

function updateAutoDeleteStatus(days, result) {
  if (!autoDeleteStatus) return;
  autoDeleteStatus.classList.remove('hidden', 'success', 'info');
  if (!days || days <= 0) {
    autoDeleteStatus.textContent = t('settings.autoDeleteDisabled');
    autoDeleteStatus.classList.add('info');
  } else if (result === null) {
    autoDeleteStatus.textContent = t('settings.autoDeleteEnabled', days);
    autoDeleteStatus.classList.add('info');
  } else {
    autoDeleteStatus.textContent = t('settings.autoDeleteSaved', result.deleted, days);
    autoDeleteStatus.classList.add('success');
  }
}

if (pickDirBtn) {
  pickDirBtn.addEventListener('click', async () => {
    const chosen = await window.electronAPI.pickVideosDir();
    if (chosen) {
      if (videosDirDisplay) videosDirDisplay.textContent = chosen;
      await loadRecordingsList();
    }
  });
}

// ─── App Version & Updates ────────────────────────────────────────────────────
const appVersionDisplay = document.getElementById('app-version-display');
const checkUpdateBtn    = document.getElementById('check-update-btn');
const updateStatusEl    = document.getElementById('update-status');
const updateProgressEl  = document.getElementById('update-progress');
const updateProgressBarEl  = document.getElementById('update-progress-bar');
const updateProgressTextEl = document.getElementById('update-progress-text');

function setUpdateStatus(text, type) {
  if (!updateStatusEl) return;
  updateStatusEl.classList.remove('hidden', 'success', 'info', 'error');
  updateStatusEl.textContent = text;
  if (type) updateStatusEl.classList.add(type);
}

function showUpdateProgress(indeterminate) {
  if (!updateProgressEl) return;
  updateProgressEl.classList.remove('hidden', 'indeterminate');
  if (indeterminate) updateProgressEl.classList.add('indeterminate');
}

function setUpdateProgress(percent) {
  if (!updateProgressEl || !updateProgressBarEl) return;
  updateProgressEl.classList.remove('hidden', 'indeterminate');
  const pct = Math.max(0, Math.min(100, Math.round(percent || 0)));
  updateProgressBarEl.style.width = pct + '%';
  if (updateProgressTextEl) updateProgressTextEl.textContent = pct + '%';
}

function hideUpdateProgress() {
  if (updateProgressEl) updateProgressEl.classList.add('hidden');
  if (updateProgressBarEl) updateProgressBarEl.style.width = '0%';
}

// Display version on load
if (appVersionDisplay) {
  window.electronAPI.getAppVersion().then(v => {
    appVersionDisplay.textContent = `v${v}`;
  });
}

// When running as a Microsoft Store MSIX, the Store manages updates — hide the
// manual check button and show a static info message instead.
if (window.electronAPI.isWindowsStore && window.electronAPI.isWindowsStore()) {
  if (checkUpdateBtn) checkUpdateBtn.style.display = 'none';
  setUpdateStatus(t('settings.updateManagedByStore'), 'info');
}

// Manual "Check for Updates" button
if (checkUpdateBtn) {
  checkUpdateBtn.addEventListener('click', async () => {
    checkUpdateBtn.disabled = true;
    hideUpdateProgress();
    setUpdateStatus(t('settings.updateChecking'), 'info');
    try {
      const result = await window.electronAPI.checkForUpdates();
      checkUpdateBtn.disabled = false;
      // Use the structured result returned by the IPC handler directly —
      // avoids the old fragile 4-second timeout heuristic that caused false
      // "already up to date" messages when the check took longer than 4 s.
      if (result && result.isUpdateAvailable) {
        setUpdateStatus(t('settings.updateAvailable', result.version), 'info');
        showUpdateProgress(true);
      } else {
        setUpdateStatus(t('settings.updateNotAvailable'), 'success');
        hideUpdateProgress();
      }
    } catch (_) {
      checkUpdateBtn.disabled = false;
      setUpdateStatus(t('settings.updateError'), 'error');
      hideUpdateProgress();
    }
  });
}

// Push events from main process
if (window.electronAPI.onUpdateAvailable) {
  window.electronAPI.onUpdateAvailable((info) => {
    if (checkUpdateBtn) checkUpdateBtn.disabled = false;
    setUpdateStatus(t('settings.updateAvailable', info.version), 'info');
    showUpdateProgress(true);
  });
}

if (window.electronAPI.onUpdateDownloadProgress) {
  window.electronAPI.onUpdateDownloadProgress((progress) => {
    setUpdateProgress(progress.percent);
  });
}

if (window.electronAPI.onUpdateDownloaded) {
  window.electronAPI.onUpdateDownloaded((info) => {
    if (checkUpdateBtn) checkUpdateBtn.disabled = false;
    setUpdateStatus(t('settings.updateReady', info.version), 'success');
    hideUpdateProgress();
  });
}

if (window.electronAPI.onUpdateNotAvailable) {
  window.electronAPI.onUpdateNotAvailable(() => {
    if (checkUpdateBtn) checkUpdateBtn.disabled = false;
    setUpdateStatus(t('settings.updateNotAvailable'), 'success');
    hideUpdateProgress();
  });
}

if (window.electronAPI.onUpdateError) {
  window.electronAPI.onUpdateError((msg) => {
    if (checkUpdateBtn) checkUpdateBtn.disabled = false;
    setUpdateStatus(msg ? t('settings.updateErrorDetail', msg) : t('settings.updateError'), 'error');
    hideUpdateProgress();
  });
}

// ─── QR Code (manual) ─────────────────────────────────────────────────────────
if (printQrBtn) {
  printQrBtn.addEventListener('click', async () => {
    const multiStationOn = multiStationToggle ? multiStationToggle.checked : (appSettings.multiStation || false);
    await window.electronAPI.openPrintStations([], multiStationOn);
  });
}

// ─── Search & Playback ────────────────────────────────────────────────────────
if (searchBtn) searchBtn.addEventListener('click', doSearch);
if (searchInput) {
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  searchInput.addEventListener('input', () => {
    if (searchClearBtn) searchClearBtn.classList.toggle('hidden', searchInput.value === '');
  });
}
if (searchClearBtn) {
  searchClearBtn.addEventListener('click', () => {
    searchInput.value = '';
    searchClearBtn.classList.add('hidden');
    if (searchResults) searchResults.classList.add('hidden');
    if (playbackSection) playbackSection.classList.add('hidden');
    if (searchError) searchError.classList.add('hidden');
    if (resultsList) resultsList.innerHTML = '';
    searchInput.focus();
  });
}

async function doSearch() {
  const code = searchInput.value.trim();
  if (searchError) searchError.classList.add('hidden');
  if (searchResults) searchResults.classList.add('hidden');
  if (playbackSection) playbackSection.classList.add('hidden');
  if (resultsList) resultsList.innerHTML = '';

  if (!code) {
    if (searchError) { searchError.textContent = t('search.enterCode'); searchError.classList.remove('hidden'); }
    return;
  }

  try {
    const results = await window.electronAPI.searchVideo(code);
    if (results.length === 0) {
      if (searchError) { searchError.textContent = t('search.noResults', code); searchError.classList.remove('hidden'); }
      return;
    }
    results.forEach((item) => {
      const li = document.createElement('li');
      const sizeKb = (item.size / 1024).toFixed(1);
      const date = new Date(item.modified).toLocaleString();
      li.innerHTML = `
        <div class="res-info">
          <span class="file-name">${item.filename}</span>
          <span class="file-meta">${sizeKb} KB &nbsp;&middot;&nbsp; ${date}</span>
        </div>
        <div class="res-actions">
          <button class="play-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.play')}</button>
          <button class="delete-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.delete')}</button>
        </div>
      `;
      resultsList.appendChild(li);
    });
    resultsList.querySelectorAll('.play-btn').forEach(btn => {
      btn.addEventListener('click', () => playVideo(btn.dataset.path, btn.dataset.name));
    });
    resultsList.querySelectorAll('.delete-btn').forEach(btn => {
btn.addEventListener('click', async () => {
        if (!(await window.confirmDeleteModal(btn.dataset.name, btn))) return;
        const result = await window.electronAPI.deleteVideo(btn.dataset.path);
        if (result.success) {
          if (currentPlayingPath === btn.dataset.path) stopPlayback();
          await loadRecordingsList();
          await doSearch();
          // Deleting removes the focused delete button, so focus falls to <body>.
          // Without this, the next waybill typed/scanned is caught by the global
          // barcode keydown handler and routed as a scan instead of a search.
          // select() makes the next scan/type replace the previous code.
          if (searchInput) { searchInput.focus(); searchInput.select(); }
        } else {
          if (searchError) { searchError.textContent = t('rec.deleteFailed', result.error); searchError.classList.remove('hidden'); }
        }
      });
    });
    if (searchResults) searchResults.classList.remove('hidden');
  } catch (err) {
    if (searchError) { searchError.textContent = t('search.searchError', err.message); searchError.classList.remove('hidden'); }
  }
}

async function playVideo(filePath, filename) {
  try {
    const resolvedPath = await window.electronAPI.readVideo(filePath);
    if (!resolvedPath) {
      if (searchError) { searchError.textContent = t('search.cantReadVideo'); searchError.classList.remove('hidden'); }
      return;
    }
    // Revoke any previous blob URL to free memory
    if (playbackVideo.src && playbackVideo.src.startsWith('blob:')) URL.revokeObjectURL(playbackVideo.src);
    // Use a file:// URL so the browser streams directly from disk — avoids loading the
    // entire file into memory (which caused hangs / OOM errors with large recordings).
    playbackVideo.src = 'file://' + resolvedPath.replace(/\\/g, '/');
    if (playingFilename) playingFilename.textContent = filename;
    currentPlayingPath = filePath;
    if (saveAsStatus) saveAsStatus.classList.add('hidden');
    if (playbackSection) playbackSection.classList.remove('hidden');
    playbackVideo.play();
  } catch (err) {
    if (searchError) { searchError.textContent = t('search.playbackError', err.message); searchError.classList.remove('hidden'); }
  }
}

// Release the handle the <video> element keeps on the played file. On Windows a
// loaded file can stay locked, which makes Explorer refuse to delete/rename the
// recording until the app is restarted.
function stopPlayback() {
  if (playbackVideo) {
    try {
      playbackVideo.pause();
      playbackVideo.removeAttribute('src');
      playbackVideo.load();
    } catch (_) {}
  }
  currentPlayingPath = null;
  if (playbackSection) playbackSection.classList.add('hidden');
}

// Don't keep the file open after playback finishes (see stopPlayback above).
if (playbackVideo) {
  playbackVideo.addEventListener('ended', () => {
    try {
      playbackVideo.removeAttribute('src');
      playbackVideo.load();
    } catch (_) {}
  });
}

if (saveAsBtn) {
  saveAsBtn.addEventListener('click', async () => {
    if (!currentPlayingPath) return;
    const defaultName = currentPlayingPath.split(/[\\/]/).pop();
    if (saveAsStatus) { saveAsStatus.classList.remove('hidden', 'success', 'error'); saveAsStatus.textContent = t('search.converting'); }
    saveAsBtn.disabled = true;
    const result = await window.electronAPI.saveVideoAs({ srcPath: currentPlayingPath, defaultName });
    saveAsBtn.disabled = false;
    if (result.canceled) {
      if (saveAsStatus) saveAsStatus.classList.add('hidden');
    } else if (result.error) {
      if (saveAsStatus) { saveAsStatus.textContent = t('search.saveError', result.error); saveAsStatus.classList.add('error'); }
    } else {
      if (saveAsStatus) { saveAsStatus.textContent = t('search.savedTo', result.filePath); saveAsStatus.classList.add('success'); }
    }
  });
}

// ─── Recordings List ──────────────────────────────────────────────────────────
function matchesDateFilter(item, dateStr) {
  const d = new Date(item.modified);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}` === dateStr;
}

function attachRecListEvents(listEl) {
  listEl.querySelectorAll('.rec-play-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchTab('search');
      playVideo(btn.dataset.path, btn.dataset.name);
    });
  });
  listEl.querySelectorAll('.rec-delete-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!(await window.confirmDeleteModal(btn.dataset.name, btn))) return;
      const result = await window.electronAPI.deleteVideo(btn.dataset.path);
      if (result.success) {
        if (currentPlayingPath === btn.dataset.path) stopPlayback();
        await loadRecordingsList();
      } else {
        logClient(`[rec] delete failed for ${btn.dataset.name}: ${result.error}`);
        console.error(t('rec.deleteFailed', result.error));
      }
    });
  });
}

if (recDateFilter) {
  recDateFilter.addEventListener('change', () => {
    if (recResetFilterBtn) recResetFilterBtn.classList.remove('hidden');
    renderStandardRecordingsList();
  });
}
if (recResetFilterBtn) {
  recResetFilterBtn.addEventListener('click', () => {
    if (recDateFilter) recDateFilter.value = '';
    recResetFilterBtn.classList.add('hidden');
    if (recFilterCount) recFilterCount.classList.add('hidden');
    renderStandardRecordingsList();
  });
}
if (recStationFilter) {
  recStationFilter.addEventListener('change', () => renderStandardRecordingsList());
}

if (manualDateFilter) {
  manualDateFilter.addEventListener('change', () => {
    if (manualResetFilterBtn) manualResetFilterBtn.classList.remove('hidden');
    renderManualRecordingsList();
  });
}
if (manualResetFilterBtn) {
  manualResetFilterBtn.addEventListener('click', () => {
    if (manualDateFilter) manualDateFilter.value = '';
    manualResetFilterBtn.classList.add('hidden');
    if (manualFilterCount) manualFilterCount.classList.add('hidden');
    renderManualRecordingsList();
  });
}
if (manualStationFilter) {
  manualStationFilter.addEventListener('change', () => renderManualRecordingsList());
}

async function loadRecordingsList() {
  try {
    allRecordings = await window.electronAPI.listAllVideos();
    updateStationFilterOptions();
    renderRecordingsList();
  } catch (err) {
    console.error('Failed to load recordings list:', err);
  }
}

function updateStationFilterOptions() {
  const stationIds = [...new Set(allRecordings.map(r => r.stationId).filter(Boolean))].sort();
  [recStationFilter, manualStationFilter].forEach(sel => {
    if (!sel) return;
    const current = sel.value;
    while (sel.options.length > 1) sel.remove(1);
    stationIds.forEach(sid => {
      const opt = document.createElement('option');
      opt.value = sid;
      const num = parseInt(sid.replace('station', ''), 10);
      const settings = appSettings;
      const cfg = (settings.stations || []).find(s => s.id === sid);
      opt.textContent = cfg ? cfg.label : `Station ${num}`;
      sel.appendChild(opt);
    });
    if (current) sel.value = current;
  });
}

function renderRecordingsList() {
  renderStandardRecordingsList();
  renderManualRecordingsList();
}

function renderStandardRecordingsList() {
  if (!recordingsListEl) return;
  const source = allRecordings.filter(r => !r.isManual);
  const selectedDate = recDateFilter ? recDateFilter.value : '';
  const selectedStation = recStationFilter ? recStationFilter.value : '';
  let filtered = selectedDate ? source.filter(item => matchesDateFilter(item, selectedDate)) : source;
  if (selectedStation) filtered = filtered.filter(item => item.stationId === selectedStation);

  if (selectedDate || selectedStation) {
    if (recFilterCount) { recFilterCount.textContent = t('rec.filterCount', filtered.length); recFilterCount.classList.remove('hidden'); }
  } else {
    if (recFilterCount) recFilterCount.classList.add('hidden');
  }

  recordingsListEl.innerHTML = '';
  if (filtered.length === 0) {
    if (noRecordingsEl) { noRecordingsEl.textContent = (selectedDate || selectedStation) ? t('rec.noRecordingsOnDate') : t('rec.noRecordings'); noRecordingsEl.classList.remove('hidden'); }
    return;
  }
  if (noRecordingsEl) noRecordingsEl.classList.add('hidden');

  filtered.forEach(item => {
    const li = document.createElement('li');
    const sizeKb = (item.size / 1024).toFixed(1);
    const date = new Date(item.modified).toLocaleString();
    const stationLabel = item.stationId ? `<span class="rec-station-tag">${item.stationId.replace('station', 'S')}</span>` : '';
    li.innerHTML = `
      <div class="rec-info">
        <span class="rec-code">${stationLabel}${item.shippingCode}</span>
        <span class="rec-filename">${item.filename}</span>
        <span class="rec-meta">${sizeKb} KB &nbsp;·&nbsp; ${date}</span>
      </div>
      <div class="rec-actions">
        <button class="rec-play-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.play')}</button>
        <button class="rec-delete-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.delete')}</button>
      </div>
    `;
    recordingsListEl.appendChild(li);
  });
  attachRecListEvents(recordingsListEl);
}

function renderManualRecordingsList() {
  if (!manualRecordingsListEl) return;
  const source = allRecordings.filter(r => r.isManual);
  const selectedDate = manualDateFilter ? manualDateFilter.value : '';
  const selectedStation = manualStationFilter ? manualStationFilter.value : '';
  let filtered = selectedDate ? source.filter(item => matchesDateFilter(item, selectedDate)) : source;
  if (selectedStation) filtered = filtered.filter(item => item.stationId === selectedStation);

  if (selectedDate || selectedStation) {
    if (manualFilterCount) { manualFilterCount.textContent = t('rec.filterCount', filtered.length); manualFilterCount.classList.remove('hidden'); }
  } else {
    if (manualFilterCount) manualFilterCount.classList.add('hidden');
  }

  manualRecordingsListEl.innerHTML = '';
  if (filtered.length === 0) {
    if (noManualRecordingsEl) { noManualRecordingsEl.textContent = (selectedDate || selectedStation) ? t('rec.noManualRecordingsOnDate') : t('rec.noManualRecordings'); noManualRecordingsEl.classList.remove('hidden'); }
    return;
  }
  if (noManualRecordingsEl) noManualRecordingsEl.classList.add('hidden');

  filtered.forEach(item => {
    const li = document.createElement('li');
    const sizeKb = (item.size / 1024).toFixed(1);
    const date = new Date(item.modified).toLocaleString();
    const displayCode = formatManualCode(item.shippingCode);
    const stationLabel = item.stationId ? `<span class="rec-station-tag">${item.stationId.replace('station', 'S')}</span>` : '';
    li.innerHTML = `
      <div class="rec-info">
        <span class="rec-code manual-code">${stationLabel}${displayCode}</span>
        <span class="rec-filename">${item.filename}</span>
        <span class="rec-meta">${sizeKb} KB &nbsp;·&nbsp; ${date}</span>
      </div>
      <div class="rec-actions">
        <button class="rec-play-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.play')}</button>
        <button class="rec-delete-btn" data-path="${item.filePath}" data-name="${item.filename}">${t('rec.delete')}</button>
      </div>
    `;
    manualRecordingsListEl.appendChild(li);
  });
  attachRecListEvents(manualRecordingsListEl);
}
