# AGENTS.md

## Two independent Node projects

This repo has two separate `package.json` files that must be managed independently:

- `/` — Electron desktop app (Windows x64 only)
- `license-server/` — Express/PostgreSQL server deployed to Railway

`npm install` in root does **not** install `license-server/` dependencies. Run it separately there.

## Developer commands

### Electron app (root)
```
npm start       # launch app (electron .)  — no watch/hot-reload
npm run build:scanner-bridge  # rebuild ScannerBridge.exe only after changing its .cs
npm run dist    # build Windows installer (electron-builder --win --x64) → dist/
```

### License server (license-server/)
```
npm start       # node server.js
npm run dev     # node --watch server.js
```

There are **no lint, typecheck, or test scripts** in either project.

## Releasing a new version

Releases are fully automated via GitHub Actions (`.github/workflows/release.yml`). Push a version tag to trigger the pipeline:

```
git tag v2.1.0
git push origin v2.1.0
```

The workflow will:
1. Run `npm version <tag> --no-git-tag-version` to sync `package.json` version with the tag
2. Build the **NSIS installer only** with `electron-builder --win nsis --x64 -p never` (the `appx`/MSIX target is deliberately skipped — it is built locally, see below)
3. Upload `dist/PackingRecorder-Setup.exe` + `dist/latest.yml` to a GitHub Release
4. POST the new version to the Railway license server via `POST /set-version` (notifies the website)

**Do not manually bump `package.json` version before tagging** — the CI does it automatically from the tag name.

## release.py (local tag push / MSIX build)

`release.py` wraps the tag push and the local MSIX build:

```
python release.py            # interactive menu
python release.py 2          # or --tag   → create + push a version tag only
python release.py 1          # or --both  → build MSIX locally, then tag
python release.py 3          # or --msix  → build MSIX locally only
python release.py --tag --version v6.3.2
```

- With no `--version`, the patch is auto-incremented from the latest git tag.
- Preflight requires `main`, a clean **tracked** tree, and `HEAD == origin/main`. Untracked files are ignored (only reported). `--force` skips the checks.
- The MSIX (`dist/Packing Recorder <ver>.appx`) is a purely local artifact: CI does not build it and does not attach it to the GitHub Release. Upload it manually if it must be published.

### Required secrets
| Secret | Where set | Purpose |
|---|---|---|
| `VERSION_UPDATE_TOKEN` | GitHub Actions + Railway env var | Authenticates CI → Railway version update |
| `GITHUB_TOKEN` | Auto-provided by GitHub | Publishing the GitHub Release |

Both `VERSION_UPDATE_TOKEN` values (GitHub secret and Railway env var) must be identical.

## Auto-update (electron-updater)

- Uses `electron-updater` (package: `electron-updater ^6.x`).
- On startup, `autoUpdater.checkForUpdates()` runs silently after a 3 s delay.
- `update-available` → renderer receives `update-available` IPC event (Settings shows "Downloading…").
- `update-downloaded` → native dialog prompts user to restart and install.
- Manual check available via "Check for Updates" button in Settings tab.
- `electron-updater` compares the running version (from `package.json` at build time) against `latest.yml` hosted on the GitHub release. **Both must be in sync** — the CI handles this automatically.
- `autoUpdater.autoDownload = true`, `autoUpdater.autoInstallOnAppQuit = false`.
- Errors are logged silently — users are never disrupted by a failed update check.

### preload.js update APIs
```
getAppVersion()           → string
checkForUpdates()         → void
onUpdateAvailable(cb)     → push event, cb receives { version, ... }
onUpdateDownloaded(cb)    → push event, cb receives { version, ... }
```

## Architecture — Electron app

- **Context isolation ON, nodeIntegration OFF.** All Node/Electron APIs are accessed only via `window.electronAPI` (defined in `preload.js` via `contextBridge`). Never `require()` anything in renderer code.
- Recording is written to disk in chunks via IPC: `begin-video-write` → repeated `write-video-chunk` → `end-video-write`. Do not pass a full video buffer over IPC in one call.
- Recording pipeline: the overlay canvas stream (+ camera audio track) is recorded with a single `MediaRecorder` using `video/mp4` (H.264+AAC) when the browser supports it — on machines with a hardware H.264 encoder this keeps encoding off the CPU. Chunks are streamed to a temp file and renamed to the final file on `end-video-write` (MediaRecorder produces a complete file, so there is **no mux step**). If `MediaRecorder` doesn't support `video/mp4`, it falls back to VP8/WebM. MP4 recordings are fragmented MP4 and play in the in-app player and modern VLC.
- Requires Electron 32+ (Chromium 128+) for `MediaRecorder` `video/mp4`; the project pins Electron ^43. CI builds with Node 22.
- WebM → MP4 export re-encodes with `ffmpeg-static` (VP8/VP9 can't be copied into MP4; uses `-c:v libx264 -c:a aac`, with `-fflags +genpts -r 30` to fix Chrome MediaRecorder WebM timestamp quirks). For MP4 recordings, "Save as" is effectively a file copy via `-c copy -movflags faststart`. The binary is explicitly listed in `electron-builder` files — do not remove it.
- `LICENSE_SERVER_URL` is hardcoded at `main.js:12` as `https://packing-recorder-production.up.railway.app`.
- Runtime data (license, settings, videos) lives in `app.getPath('userData')` (e.g. `%APPDATA%\Packing Recorder\`), not in the repo directory.
- Machine ID on Windows reads `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`; license validation is machine-locked.
- License is re-validated at most once per 24 hours; cached validation enables offline use within that window.
- `i18n.js` must be loaded before `renderer.js` in `index.html`. Translation values can be strings **or functions** (for interpolation) — check before using directly.
- Manual scan code is the hardcoded string `'MANUALSCAN'`; those files are prefixed `MANUAL_`.
- Shipping code filenames are sanitized with `/[^a-zA-Z0-9_\-]/g` → `_`; timestamp appended on collision.

## Build files

The `electron-builder` `files` array in `package.json` must include all files the app needs at runtime:
```
main.js, preload.js, renderer.js, index.html, i18n.js,
print-stations.html, styles.css, videos/, node_modules/ffmpeg-static/**
```
Do not remove `i18n.js` or `print-stations.html` — both are required at runtime.

## Print QR codes

- **Station QR codes + Manual Scan QR:** both use `print-stations.html` opened via `window.electronAPI.openPrintStations(stationsData, multiStation)`. The `multiStation` flag is forwarded by the main process as the `multi=1|0` query param.
- Passing an **empty array** (`[]`) to `openPrintStations` opens only the Manual Scan page.
- `print-stations.html` always appends the Manual Scan page at the end regardless of the stations array.
- The Manual Scan instructions are **mode-dependent**: with multi-station on they say "first scan your station QR to activate it"; with multi-station off they say to just scan the manual code to start/stop (single-station mode needs no station QR — `routeBarcode` sends `MANUALSCAN` straight to `station1`).
- Each page also renders a **Code 128B 1D barcode** directly below the QR code (`appendBarcode()` / `code128Widths()` in `print-stations.html`), encoding the identical value (`STATION:X` / `MANUALSCAN`) so 1D laser scanners and phone cameras work too. It is drawn inline as SVG — no extra dependency and no IPC call; the pattern table and checksum follow ISO/IEC 15417 (quiet zone ≥ 10 modules).
- Barcode sizing matters: it renders at **3 px per module** (462 px / 122 mm wide, 96 px / 25 mm tall, 0.79 mm module) because thinner modules read fine on paper but fail when scanned **off the screen** by a camera. Keep the integer module width if you restyle it.
- The old inline print approach (`window.print()` from renderer) has been removed.

## Multi-station architecture

- **`MAX_STATIONS = 6`** — maximum 6 stations. Grid layout is dynamic: 1 station = 1 col, 2–4 = 2 cols, 5–6 = 3 cols (3×2).
- Station state machine: `idle` → `armed` → `recording` → `idle`. Only one station can be `armed` at a time — arming a new station cancels the current armed one.
- Stopping: the station QR works, and so does **re-scanning that station's waybill barcode** — `routeBarcode` finds the recording station via `getRecordingStationByCode()` and routes the code to it, where the exact-match branch stops the recording. This check runs before the armed-station route (an armed station would only reject the code as a duplicate). Stop returns the station to `idle`, it does not re-arm it. The `MIN_RECORDING_MS` (2 s) guard still swallows accidental double reads.
- Manual recordings: re-scanning `MANUALSCAN` in multi-station mode stops the station only when **exactly one** manual recording is in progress and nothing is armed (`getManualRecordingStations()`). An armed station takes precedence (starting a new manual recording); two or more manual recordings are ambiguous and still need the station QR.
- Global warnings: `showGlobalWarning()` writes the single-station `#status-message` **and** the `#global-warning` floating banner (auto-hides after 3.5 s). Grid/dashboard modes hide `#status-message`, so non-station warnings must always go through `showGlobalWarning()` or the operator sees nothing.
- `cancelArm(sid, silent, skipVoice)`: `silent=true` = timeout (quiet); `silent=false` = displaced (flash + voice). `skipVoice=true` lets caller handle combined voice phrase via `speakSequence()`.
- Armed timeout default: 15 s (configurable in Settings). On timeout, station returns to `idle` silently.
- Cancelled flash: `.station-cancelled` class + "CANCELLED"/"BATAL" badge for 1500 ms, then back to `idle`.
- Station QR codes encode `STATION:X` (prefix `STATION_QR_PREFIX = 'STATION:'`). Manual scan code is `'MANUALSCAN'`.
- Recording filenames: `station1_ABC123.mp4` or `station1_ABC123.webm` (station prefix + shipping code).

## Camera selection & identification

- Identical camera models report the **same** `MediaDeviceInfo.label` (e.g. `NYK NEMESIS (0bda:5825)`), so labels alone cannot distinguish them. All dropdowns must therefore go through `buildCameraLabels()` in `renderer.js`, never raw `d.label`.
- `buildCameraLabels()` appends `#1`, `#2`, … only when two devices share a label, and prefixes a user alias when one exists.
- Aliases live in `settings.cameraAliases` (`deviceId → name`), edited through the ✎ button (custom modal — `window.prompt()` is unavailable in Electron) and persisted via `saveSettings`.
- Every camera picker has a 👁 button that opens `#camera-preview-modal` with a live `getUserMedia` feed. This is the only reliable way for an operator to tell identical cameras apart; the stream is always stopped on close.
- `updateCameraUsageMarkers()` appends `— in use by Station N` to cameras already selected elsewhere. The station camera selects are `#cfg-cam-*`; the resolution selects share the `.station-camera-select` class but must never be populated with cameras.
- `initStationCamera()` must **never** fall back to the system default camera when the station has an explicit `cameraDeviceId`. It may retry the same camera without the resolution constraint only. The old fallback (`video: true`) caused the "two stations show the same feed" bug: when the third USB camera failed to open (bandwidth), it silently displayed the already-open default camera. On failure the station shows `#camera-error-<sid>` (grid) / `#camera-error` (single view) plus `showGlobalWarning()`.
- Two stations configured with the same `cameraDeviceId` are refused: the lowest-numbered station keeps the camera and the other shows a "camera also assigned to …" error.
- `cameraFailureKind()` distinguishes `OverconstrainedError` constraint `deviceId` (camera not found — the saved `deviceId` went stale) from a resolution failure, and `NotReadableError` (busy / USB bandwidth).
- Camera open timeout is **15 s** (`CAMERA_OPEN_TIMEOUT_MS`). A timed-out `getUserMedia` request is **left pending** and its stream adopted late if it resolves while that init is still active (slow-waking USB cams); no second request is fired because of a timeout alone. Resolution-relaxed retry happens only for real `resolution`/`busy` errors.
- When Record Audio is on and a combined `{video, audio}` request fails or times out, the app retries **video-only** (after the timeout it runs in the background). If video-only succeeds, the station shows a warning (`status.cameraAudioUnavailable`) and recordings are saved silently (no audio track).
- Camera errors include a **Retry camera** button (`.camera-retry-btn`) calling `initStationCamera(sid)` again; duplicate-camera errors have no retry. `st.cameraInitSeq` invalidates pending/late requests on retry, settings re-init, test-mode toggles, and station rebuilds.
- Camera attempts/failures log to `app.log` via `logClient` (`[camera] stationN: ...`): config (assigned/default, deviceId, resolution, audio on/off), each attempt result with elapsed ms, timeout/late recovery, audio fallback, and failure reason.
- `deviceId` is stable across restarts within the same `userData` profile but **changes if the camera is replugged into a different USB port**, so aliases are best-effort and the numbered label is the fallback.

## Scanner routing (beta)

- Opt-in via **Settings → Scanner Routing (Beta)** (`settings.scannerRoutingEnabled`, default off). Single-window/station-grid mode only for now; `syncScannerBridge()` refuses to start it when `settings.multiWindow` is true.
- `scanner-bridge/ScannerBridge.exe` is a small C# Raw Input helper. Build with `npm run build:scanner-bridge` (uses the Windows `csc.exe`; no Visual Studio). `main.js` spawns it hidden and reads JSON lines from stdout:
  `{"type":"ready"}`, `{"type":"devices","devices":[...]}`, `{"type":"scan","device":"\\\\?\\HID#...","code":"..."}`.
- Raw Input with `RIDEV_INPUTSINK` reports the physical HID **device interface path** per keystroke — information the DOM cannot provide. The helper assembles barcodes per device and emits only fast, plausible-length sequences, so normal typing is ignored.
- Pairing: the operator picks a station in Settings and scans `STATION:N` **twice with the same scanner**. The first scan records the device path; the second (≥700 ms later, same device and code) confirms it. Mismatch resets the flow. The device path is stored in `settings.scannerDevices` (`devicePath → stationId`). When paired, every scan from that device calls `handleCodeForStation(stationId, code)` directly: no station QR, no armed state. Unpaired devices still use `routeBarcode` (the old armed/QR flow). Removing a pairing asks for confirmation (`#scanner-clear-modal`).
- Station and manual control codes are matched **case-insensitively** via `parseStationQrCode()` / `isManualScanCode()`. Some scanners emit the 1D Code 128 station barcode as `station:2` (Caps Lock or a case-conversion setting), which used to fail pairing and normal routing. Waybill codes remain case-sensitive.
- **The device path is tied to the USB port** when the scanner has no USB serial number (`#7&...&0&0000#`). Same port = same path after replug; another port = a new path. Tell users to label the ports and not move scanners. Scanners with a serial keep their identity across ports.
- While the bridge is running it is the **single source of barcode input**: the renderer's DOM `Enter` handler returns early when `scannerBridgeActive` to avoid double handling.
- Raw Input is global, so `main.js` forwards a scan only while **the main window is focused** (`scannerBridgeFocused`) and **no text field is focused** (`scanner-bridge-input-blocked`, reported by the renderer on `focusin`/`focusout`). This mirrors the old in-window keydown behaviour and stops form typing or scans meant for another app from starting recordings.
- Missing paired device: the helper re-enumerates keyboards every 1.5 s and re-emits `devices` when the set changes, so unplug/port moves are detected live. A **USB receiver dongle stays enumerated while the handheld sleeps**, so battery-saving 2.4 GHz wireless scanners do not trigger false warnings; a Bluetooth HID that removes itself on sleep would. `#scanner-missing-modal` lists the missing stations with an OK button (once per missing episode; it resets after all paired scanners are detected again), and each Settings row shows "not detected". A scan from a paired device marks it detected again (self-heal).
- Packaging: `scanner-bridge/ScannerBridge.exe` is **committed** (verified clean by Microsoft/Defender on VirusTotal) and is listed in `build.files` and `asarUnpack`. CI does **not** rebuild it — rebuilding changes the hash and invalidates the VirusTotal result. Rebuild only with `npm run build:scanner-bridge` after changing the helper source, then re-scan on VirusTotal and commit the new exe. In packaged apps the spawn path is mapped from `app.asar` to `app.asar.unpacked`.

## Multi-window mode (dashboard)

Three rendering modes controlled by `settings.multiStation` + `settings.multiWindow`:

| Mode | Condition | Description |
|---|---|---|
| Single-station | `!multiStation` | Classic single view, `#single-station-view` shown |
| Grid | `multiStation && !multiWindow` | All station cards in `#stations-grid`, dynamic column class |
| Dashboard | `multiStation && multiWindow` | `#dashboard-view` shown; station windows opened separately |

### Dashboard / station window IPC protocol

The dashboard is the **single source of truth** for armed state and routing. Station windows are thin clients (camera + recording only).

**Scan relay (station window → dashboard):**
- Station window keydown / test controls call `window.electronAPI.relayScan(code)` instead of routing locally.
- Main process: `relay-scan` handler forwards to `mainWindow.webContents.send('relayed-scan', code)`.
- Dashboard: `onRelayScan` listener calls `routeBarcode(code)` normally.

**Commands (dashboard → station window):**
- Dashboard calls `pushToStationWindow(sid, command)` → `window.electronAPI.sendStationCommand(sid, cmd)`.
- Main process: `send-station-command` forwards to the correct `stationWindows.get(sid)`.
- Station window: `onStationCommand` listener handles:
  - `{ type: 'set-status', state }` — updates visual badge + status bar; handles 1500 ms cancelled flash
  - `{ type: 'start-recording', code }` — calls `startRecording(sid, code)` locally
  - `{ type: 'stop-recording' }` — calls `stopRecording(sid)` locally

**Recording events (station window → dashboard):**
- After `saveStationRecording` completes (or aborts), station window calls `window.electronAPI.notifyDashboard({ type: 'recording-saved'|'recording-aborted', stationId })`.
- Main process: `notify-station-event` forwards to `mainWindow.webContents.send('station-event', payload)`.
- Dashboard: `onStationEvent` listener resets station state to `idle` and updates badge.

**Dashboard stations Map:**
- In dashboard mode, `initStations` populates the `stations` Map with state objects (no stream, no DOM elements) so the armed state machine and `routeBarcode` work correctly. `setStationStatus` updates `#dash-badge-${sid}` elements which are null-safe.
- `delegated = appSettings.multiWindow && !stationWindowId` — when true, `handleCodeForStation` skips local `startRecording`/`stopRecording` and calls `setStationStatus(sid, 'recording'/'idle')` directly.

**Focus:**
- No focus requirement — any open window (station or dashboard) can receive scanner input; station windows relay all scans to the dashboard.

## Voice announcements

- Toggle in Settings (default off). When enabled, shows language (EN/ID, default ID) and speed (0.5×–2.0×, default 1.0×) controls.
- `speak(voiceKey, label)` — single utterance, cancels any in-progress speech first.
- `speakSequence(items)` — queues multiple utterances without cancelling between them. Used when a station is displaced (speaks "Station X cancelled, Station Y waiting" as one sequence).
- Voice locale is **independent of UI locale** — uses `window._i18n.getTranslations(voiceLocale)` directly.
- `voice.stationNum` i18n key is a function `(n) => word` — must be called, not used directly.

## Test mode

- Replaces camera with a simulated fake stream (`createFakeStream()`).
- Test panel shows simulate scan input, simulate manual scan button, and station QR simulation buttons (multi-station only).
- Digit keys require **Ctrl**: `Ctrl+1`–`Ctrl+6` simulate `STATION:X` QR scans — gated behind `testMode && multiStation`. The modifier is mandatory so digits inside a real barcode scan can never arm a station (a waybill containing `1`/`2` used to arm Station 1/2 during a scan when Test Mode was on).
- In station windows, all test controls relay via `relayScan` instead of calling `routeBarcode` locally.
- `initTestControls()` must be called in both `initStations()` (main window) and `initAsStationWindow()` (station windows).

## Architecture — License server

- Requires Node ≥ 18 (uses native `fetch`).
- Requires `DATABASE_URL` (PostgreSQL). Schema is auto-created on startup via `CREATE TABLE IF NOT EXISTS`.
- License keys are `XXXX-XXXX-XXXX-XXXX` format, generated only after Midtrans webhook confirms payment.
- First activation binds a key to a `machineId`; subsequent activation from a different machine is rejected.
- Midtrans webhook URL must be manually set in the Midtrans dashboard.
- `trust proxy` is set for Railway's reverse proxy — do not remove.

### Database tables
| Table | Purpose |
|---|---|
| `users` | Accounts (username, email, password hash, role, machine_id) |
| `licenses` | License periods per user (expires_at) |
| `orders` | Midtrans payment orders |
| `app_meta` | Key/value store for app metadata (currently stores `app_version`) |

### App version endpoints
- `GET /latest-version` — public, returns `{ version }`. Used by the website to display the current version.
- `POST /set-version` — protected by `Authorization: Bearer <VERSION_UPDATE_TOKEN>`. Called by CI after each release to update the stored version. Body: `{ version: "v2.1.0" }`.

## Website (license-server/public/index.html)

- Static HTML served by the Express server from `public/`.
- Bilingual: ID (default) + EN, switched via `localStorage` key `pr_site_lang`.
- All translatable strings are in the `TEXTS` object at the bottom of the file — add new keys to both `TEXTS.id` and `TEXTS.en`.
- Feature cards use SVG icons from `/icons/` directory.
- On page load, fetches `GET /latest-version` and displays the current version below download buttons in the hero and download CTA sections.
- Features grid is **4×2** (`repeat(4, 1fr)`), responsive: 4 cols → 2 cols (≤900px) → 1 col (≤500px).
- Current 8 feature cards: Barcode recording, Search & replay, MP4 export, Multi-station, Offline recordings, Account-based license, Auto-delete, Voice announcements.

## Testing

No automated tests exist. Manual verification uses the built-in **Test Mode** in Settings, which simulates a camera stream and allows triggering barcode scans without hardware.

In multi-station mode, test station QR buttons and digit keys `1`–`6` simulate station QR scans. In multi-window mode, these relay through the dashboard's routing engine regardless of which window has focus.
