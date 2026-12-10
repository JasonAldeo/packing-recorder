# ScannerBridge

Hidden helper process used by **Settings → Scanner Routing (Beta)** to tell which
physical USB scanner typed a barcode. The browser cannot see that, but Windows
Raw Input can: every keystroke carries the HID device interface path.

## Build

No Visual Studio needed — uses the .NET Framework compiler shipped with Windows:

```
npm run build:scanner-bridge
```

or:

```
powershell -ExecutionPolicy Bypass -File scanner-bridge/build.ps1
```

`ScannerBridge.exe` is generated here, **committed to the repo, and shipped as-is**.
CI does not rebuild it: a rebuild changes the file hash and invalidates the
VirusTotal/Defender result. Only rebuild after changing the helper source:

```
npm run build:scanner-bridge
```

Then verify the new exe on VirusTotal and commit it. `ScannerBridge.exe` is in
`build.files` and `asarUnpack`; `main.js` maps the spawn path from `app.asar` to
`app.asar.unpacked` when packaged.

## Run

`main.js` spawns it hidden (`windowsHide: true`) only when
`settings.scannerRoutingEnabled` is true and multi-window mode is off:

```
ScannerBridge.exe
ScannerBridge.exe --list
```

`--list` prints the keyboard devices and exits (useful for diagnostics).

## Protocol (stdout, one JSON object per line)

```
{"type":"ready"}
{"type":"devices","devices":["\\\\?\\HID#VID_0581&PID_011C&MI_00#7&f8736ed&0&0000#{...}"]}
{"type":"scan","device":"\\\\?\\HID#VID_0581&PID_011C&MI_00#7&f8736ed&0&0000#{...}","code":"JY2531046453"}
{"type":"error","message":"..."}
```

The app maps `device` → station id through `settings.scannerDevices`. Pairing is
done in Settings by scanning `STATION:N` **twice with the same scanner** (the
second scan, at least 700 ms after the first, confirms the device path).

The device list is reported at startup and re-emitted when the keyboard set
changes (the helper checks every 1.5 s). A USB receiver dongle stays enumerated
while the handheld scanner sleeps, so battery-saving 2.4 GHz scanners are not
flagged; a Bluetooth HID that removes itself on sleep would be.

## Antivirus false positives

This helper reads Windows Raw Input, which small unsigned .NET executables can
trigger in ML/heuristic scanners (for example Microsoft
`Trojan:Win32/Wacatac.B!ml`). It does **not** access the network, does not persist
data, and only writes JSON lines to stdout for the parent app.

Mitigations:

- Code-sign `ScannerBridge.exe` and the installer (OV/EV certificate). EV signing
  gives immediate SmartScreen reputation; OV builds it over time.
- Submit false positives to Microsoft (WDSI file submission, "incorrectly
  detected") and to any vendor that flags it. Include the SHA256 and a link to
  this source.
- Keep the feature opt-in (off by default) so the helper only runs when enabled.
- `tools/scanner-probe` is a dev diagnostic, **not shipped** in the installer;
  never distribute its exe.

## Behaviour / constraints

- Only **fast, Enter-terminated sequences of 4+ characters** are emitted, so
  normal typing is ignored. Per-device buffers, shift state handled per device.
- `RIDEV_INPUTSINK` lets the helper receive scans even when not focused; the app
  (`main.js`) only forwards them while its main window is focused and no text
  field is active.
- The device path is tied to the **USB port** when the scanner has no serial
  number (`#7&...&0&0000#`). Same port = same path across replug; a different
  port is a different device path and needs re-pairing.
- Windows only. US keyboard layout assumed.
- The helper only observes input; it does not block the keyboard.
