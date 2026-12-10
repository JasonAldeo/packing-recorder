# Scanner Probe

Dev-only tool to find out whether the PC can tell its USB barcode scanners apart
— the piece needed for per-station scanner routing without scanning a station QR
before every package.

It registers Windows **Raw Input** for keyboards and prints, for every completed
barcode (terminated by Enter), the **device interface path** of the physical
device that typed it. Each new device is labelled `D1`, `D2`, …

## Run

```
powershell -ExecutionPolicy Bypass -File .\run.ps1
powershell -ExecutionPolicy Bypass -File .\run.ps1 --debug
powershell -ExecutionPolicy Bypass -File .\run.ps1 --list
```

- `--list` prints every keyboard device Windows reports, with its path, and
  exits. Useful to see the scanner without scanning anything.
- `--debug` also writes `keys.txt` with every raw key event.

or compile once and run the exe:

```
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /platform:x64 /out:ScannerProbe.exe ScannerProbe.cs
.\ScannerProbe.exe
```

Smoke test (auto-exit after 5 s, no scanner needed):

```
powershell -ExecutionPolicy Bypass -File .\run.ps1 --seconds=5
```

Stop with `Ctrl+C`. The probe only observes input; it does not block the app.

### Output files

Written in the folder `run.ps1` starts from (the tool folder). If you run the
exe directly, they are written to the current directory.

- **`devices.txt`** — one line per physical device:
  `D1<TAB><first barcode><TAB><full device path>`. This file is UTF-8, so use
  it when the console shows `?` characters in the path.
- **`keys.txt`** — only with `--debug`. Every raw key event with VKey, MakeCode,
  Flags, shift state and the mapped character. Use it to diagnose missing or
  wrong characters (e.g. a barcode losing its first letter).

## Test plan (works with a single scanner)

1. Scan `STATION:1` with the scanner 5–10 times. Confirm it always prints the
   same `D#` and the same path.
2. Unplug the scanner and plug it back into the **same USB port**. Scan again —
   is the path identical?
3. Move it to a **different USB port**. Scan again — does the path change?
   (If the scanner has a serial number, it should not. If it has none, the path
   is tied to the port.)
4. Close the probe, reopen it, scan again — the path should still match.
5. Use a **normal USB keyboard** as a stand-in for a second scanner: type
   `STATION:2` + Enter. It must show up as a different `D#` than the scanner.
   This proves multi-device routing works even with one scanner on hand.
6. Optionally scan a real waybill on both devices and confirm each keeps its own
   `D#`.

## Reading the device path

Example:

```
\\?\HID#VID_0581&PID_011C&MI_00#7&f8736ed&0&0000#{884b96c3-56ef-11d1-bc8c-00a0c91405dd}
```

- `VID_0581&PID_011C` — the USB model (identical for identical scanners).
- `MI_00` — the HID interface. One physical device can expose several keyboard
  interfaces (the example machine has two `K` entries with the same VID/PID).
  Pair on the path that actually emits keystrokes; the probe shows that path.
- `7&f8736ed&0&0000` — the port-derived instance. Scanners without a USB serial
  number get this part, so their identity is tied to the USB port. If a scanner
  reports a serial number, it appears in the path instead and the identity
  survives moving to another port.

## What the results mean

- Different devices → different `D#` and different paths: the pairing wizard is
  feasible.
- Path contains `VID_xxxx&PID_xxxx` and either a serial or a port segment
  (`&0&0000`). Serial-bearing scanners keep the same identity on any port;
  serial-less ones are tied to their USB port, so the client should label the
  ports and not move them.
- If the path changes on every replug even on the same port, per-device pairing
  is not viable with these scanners — use scanner prefix/suffix or USB-COM mode
  instead.

## Notes / limitations

- Windows only. US keyboard layout assumed (Indonesian keyboards are US layout).
- The probe listens for all keyboards, including the normal one; typing then
  pressing Enter will print a line too.
- If the very first scan loses its first character, wait until the "Scanner probe
  running" text is fully printed before scanning. `--debug` shows whether the
  key event arrived; if it did not, the scanner sent it before the probe was
  listening.
- This is a diagnostic tool, not part of the Electron app. It is not included in
  the installer (`electron-builder` only bundles the files listed in
  `package.json`).
