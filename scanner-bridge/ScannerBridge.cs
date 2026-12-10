// ScannerBridge — hidden helper process for per-station scanner routing.
//
// Windows only. Reads Raw Input, assembles barcode scans per physical device,
// and writes one JSON object per line to stdout:
//
//   {"type":"ready"}
//   {"type":"devices","devices":["\\\\?\\HID#...", ...]}
//   {"type":"scan","device":"\\\\?\\HID#...","code":"JY2531046453"}
//   {"type":"error","message":"..."}
//
// Electron spawns this with windowsHide:true and reads stdout. It does not
// block normal keyboard input; it only observes it.
//
// Build (no Visual Studio):
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo ^
//       /target:exe /platform:x64 /out:ScannerBridge.exe ScannerBridge.cs
//
// The barcode assembly mirrors the renderer's rules: printable keys accumulate
// per device, a gap longer than IDLE_RESET_MS starts a new sequence, and Enter
// ends it. Only fast, plausible-length sequences are emitted so normal typing
// and Enter are not treated as scans.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ScannerBridge
{
    internal static class Program
    {
        private const int WM_INPUT = 0x00FF;
        private const uint RID_INPUT = 0x10000003;
        private const uint RIDI_DEVICENAME = 0x20000007;
        private const uint RIDEV_INPUTSINK = 0x00000100;
        private const ushort HID_USAGE_PAGE_GENERIC = 0x01;
        private const ushort HID_USAGE_GENERIC_KEYBOARD = 0x06;

        private const int MIN_BARCODE_LENGTH = 4;
        private const double IDLE_RESET_MS = 1000.0;
        private const double MAX_SCAN_MS = 2500.0;
        private const double MAX_AVG_GAP_MS = 150.0;
        private const double MAX_GAP_MS = 600.0;

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTDEVICE
        {
            public ushort usUsagePage;
            public ushort usUsage;
            public uint dwFlags;
            public IntPtr hwndTarget;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTHEADER
        {
            public uint dwType;
            public uint dwSize;
            public IntPtr hDevice;
            public IntPtr wParam;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWKEYBOARD
        {
            public ushort MakeCode;
            public ushort Flags;
            public ushort Reserved;
            public ushort VKey;
            public uint Message;
            public uint ExtraInformation;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTDEVICELIST
        {
            public IntPtr hDevice;
            public uint dwType;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WNDCLASSEX
        {
            public uint cbSize;
            public uint style;
            public IntPtr lpfnWndProc;
            public int cbClsExtra;
            public int cbWndExtra;
            public IntPtr hInstance;
            public IntPtr hIcon;
            public IntPtr hCursor;
            public IntPtr hbrBackground;
            public string lpszMenuName;
            public string lpszClassName;
            public IntPtr hIconSm;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int ptX;
            public int ptY;
        }

        private delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern ushort RegisterClassEx(ref WNDCLASSEX lpwcx);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr CreateWindowEx(
            uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
            int x, int y, int nWidth, int nHeight,
            IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);

        [DllImport("user32.dll")]
        private static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterRawInputDevices(
            RAWINPUTDEVICE[] pRawInputDevices, uint uiNumDevices, uint cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint GetRawInputData(
            IntPtr hRawInput, uint uiCommand, IntPtr pData, ref uint pcbSize, uint cbSizeHeader);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetRawInputDeviceInfo(
            IntPtr hDevice, uint uiCommand, IntPtr pData, ref uint pcbSize);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint GetRawInputDeviceList(
            IntPtr pRawInputDeviceList, ref uint puiNumDevices, uint cbSize);

        [DllImport("user32.dll")]
        private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        private static extern bool TranslateMessage(ref MSG lpMsg);

        [DllImport("user32.dll")]
        private static extern IntPtr DispatchMessage(ref MSG lpMsg);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        private class ScanBuffer
        {
            public readonly StringBuilder Text = new StringBuilder();
            public bool Active;
            public double FirstMs;
            public double LastMs;
            public int Count;
            public double SumGap;
            public double MaxGap;
        }

        private static WndProcDelegate _wndProc;
        private static IntPtr _hwnd;
        private static StreamWriter _stdout;
        private static Timer _deviceWatch;
        private static string _lastDeviceSignature = "";
        private static readonly Dictionary<string, ScanBuffer> _buffers = new Dictionary<string, ScanBuffer>();
        private static readonly Dictionary<string, bool> _shiftStates = new Dictionary<string, bool>();

        [STAThread]
        private static void Main(string[] args)
        {
            _stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            _stdout.AutoFlush = true;

            bool listOnly = false;
            foreach (string arg in args)
            {
                if (arg.Equals("--list", StringComparison.OrdinalIgnoreCase)) listOnly = true;
            }

            if (listOnly)
            {
                EmitDevices();
                return;
            }

            _wndProc = WndProc;

            WNDCLASSEX wc = new WNDCLASSEX();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc);
            wc.hInstance = GetModuleHandle(null);
            wc.lpszClassName = "PackingRecorderScannerBridge";

            if (RegisterClassEx(ref wc) == 0)
            {
                EmitError("RegisterClassEx failed: " + Marshal.GetLastWin32Error());
                return;
            }

            _hwnd = CreateWindowEx(0, "PackingRecorderScannerBridge", "ScannerBridge", 0,
                0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
            if (_hwnd == IntPtr.Zero)
            {
                EmitError("CreateWindowEx failed: " + Marshal.GetLastWin32Error());
                return;
            }

            RAWINPUTDEVICE[] devices = new RAWINPUTDEVICE[1];
            devices[0].usUsagePage = HID_USAGE_PAGE_GENERIC;
            devices[0].usUsage = HID_USAGE_GENERIC_KEYBOARD;
            devices[0].dwFlags = RIDEV_INPUTSINK;
            devices[0].hwndTarget = _hwnd;

            if (!RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE))))
            {
                EmitError("RegisterRawInputDevices failed: " + Marshal.GetLastWin32Error());
                return;
            }

            Emit("{\"type\":\"ready\"}");
            EmitDevices();
            _lastDeviceSignature = DeviceSignature(GetKeyboardDevicePaths());

            // Re-emit the device list when a keyboard/scanner is plugged in or
            // removed so the app can flag a missing paired scanner without a
            // restart. USB dongles stay enumerated while the handheld sleeps,
            // so this does not fire for battery-saving wireless scanners.
            _deviceWatch = new Timer(WatchDevices, null, 1500, 1500);

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
        }

        private static IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            if (msg == WM_INPUT)
            {
                HandleRawInput(lParam);
                return IntPtr.Zero;
            }
            return DefWindowProc(hWnd, msg, wParam, lParam);
        }

        private static void HandleRawInput(IntPtr lParam)
        {
            uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
            uint size = 0;
            GetRawInputData(lParam, RID_INPUT, IntPtr.Zero, ref size, headerSize);
            if (size == 0) return;

            IntPtr buffer = Marshal.AllocHGlobal((int)size);
            try
            {
                uint read = size;
                if (GetRawInputData(lParam, RID_INPUT, buffer, ref read, headerSize) != size) return;

                RAWINPUTHEADER header = (RAWINPUTHEADER)Marshal.PtrToStructure(buffer, typeof(RAWINPUTHEADER));
                if (header.dwType != 1) return; // RIM_TYPEKEYBOARD

                IntPtr keyboardPtr = new IntPtr(buffer.ToInt64() + Marshal.SizeOf(typeof(RAWINPUTHEADER)));
                RAWKEYBOARD kb = (RAWKEYBOARD)Marshal.PtrToStructure(keyboardPtr, typeof(RAWKEYBOARD));

                string path = GetDevicePath(header.hDevice);
                bool keyUp = (kb.Flags & 0x01) != 0;

                bool shift;
                _shiftStates.TryGetValue(path, out shift);

                if (kb.VKey == 0x10 || kb.VKey == 0xA0 || kb.VKey == 0xA1) // Shift
                {
                    _shiftStates[path] = !keyUp;
                    return;
                }

                if (keyUp) return;

                ScanBuffer b;
                if (!_buffers.TryGetValue(path, out b))
                {
                    b = new ScanBuffer();
                    _buffers[path] = b;
                }

                double now = NowMs();

                if (kb.VKey == 0x0D) // Enter ends the barcode
                {
                    FinishScan(path, b, now);
                    return;
                }

                if (kb.VKey == 0x08) // Backspace removes the last character
                {
                    if (b.Text.Length > 0) b.Text.Length = b.Text.Length - 1;
                    return;
                }

                char c;
                if (!TryMapKey(kb.VKey, shift, out c)) return;

                double gap = b.Active ? now - b.LastMs : 0;
                if (!b.Active || gap > IDLE_RESET_MS)
                {
                    b.Text.Length = 0;
                    b.Count = 0;
                    b.SumGap = 0;
                    b.MaxGap = 0;
                    b.FirstMs = now;
                    b.Active = true;
                }
                else
                {
                    b.Count++;
                    b.SumGap += gap;
                    if (gap > b.MaxGap) b.MaxGap = gap;
                }

                if (b.Count == 0) b.Count = 1;
                b.LastMs = now;
                b.Text.Append(c);
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        private static void FinishScan(string path, ScanBuffer b, double now)
        {
            if (b.Active && b.Text.Length >= MIN_BARCODE_LENGTH)
            {
                double total = now - b.FirstMs;
                double avgGap = b.Count > 1 ? b.SumGap / (b.Count - 1) : 0;
                bool fast = total <= MAX_SCAN_MS && b.MaxGap <= MAX_GAP_MS &&
                            (b.Count < 3 || avgGap <= MAX_AVG_GAP_MS);
                if (fast)
                {
                    EmitScan(path, b.Text.ToString());
                }
            }

            b.Text.Length = 0;
            b.Count = 0;
            b.SumGap = 0;
            b.MaxGap = 0;
            b.Active = false;
        }

        private static double NowMs()
        {
            return Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
        }

        private static string GetDevicePath(IntPtr hDevice)
        {
            uint chars = 0;
            GetRawInputDeviceInfo(hDevice, RIDI_DEVICENAME, IntPtr.Zero, ref chars);
            if (chars == 0) return "(unknown device)";

            IntPtr p = Marshal.AllocHGlobal((int)chars * 2);
            try
            {
                uint size = chars;
                uint result = GetRawInputDeviceInfo(hDevice, RIDI_DEVICENAME, p, ref size);
                if (result == 0 || result == uint.MaxValue) return "(unknown device)";
                return Marshal.PtrToStringUni(p);
            }
            finally
            {
                Marshal.FreeHGlobal(p);
            }
        }

        private static List<string> GetKeyboardDevicePaths()
        {
            List<string> paths = new List<string>();
            uint size = (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICELIST));
            uint count = 0;
            GetRawInputDeviceList(IntPtr.Zero, ref count, size);
            if (count == 0) return paths;

            IntPtr p = Marshal.AllocHGlobal((int)(count * size));
            try
            {
                uint n = count;
                if (GetRawInputDeviceList(p, ref n, size) == uint.MaxValue) return paths;
                for (uint i = 0; i < n; i++)
                {
                    RAWINPUTDEVICELIST d = (RAWINPUTDEVICELIST)Marshal.PtrToStructure(
                        new IntPtr(p.ToInt64() + i * size), typeof(RAWINPUTDEVICELIST));
                    if (d.dwType != 1) continue; // keyboard
                    paths.Add(GetDevicePath(d.hDevice));
                }
            }
            finally
            {
                Marshal.FreeHGlobal(p);
            }
            return paths;
        }

        private static void EmitDevices()
        {
            List<string> paths = GetKeyboardDevicePaths();
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"type\":\"devices\",\"devices\":[");
            for (int i = 0; i < paths.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(JsonEscape(paths[i])).Append('"');
            }
            sb.Append("]}");
            Emit(sb.ToString());
        }

        private static void EmitScan(string device, string code)
        {
            Emit("{\"type\":\"scan\",\"device\":\"" + JsonEscape(device) + "\",\"code\":\"" + JsonEscape(code) + "\"}");
        }

        private static void EmitError(string message)
        {
            Emit("{\"type\":\"error\",\"message\":\"" + JsonEscape(message) + "\"}");
        }

        private static void Emit(string line)
        {
            try
            {
                lock (_stdout)
                {
                    _stdout.WriteLine(line);
                    _stdout.Flush();
                }
            }
            catch { }
        }

        private static void WatchDevices(object state)
        {
            try
            {
                List<string> paths = GetKeyboardDevicePaths();
                string signature = DeviceSignature(paths);
                if (signature == _lastDeviceSignature) return;
                _lastDeviceSignature = signature;
                EmitDevices();
            }
            catch { }
        }

        private static string DeviceSignature(List<string> paths)
        {
            return string.Join("|", paths);
        }

        private static string JsonEscape(string value)
        {
            if (value == null) return "";
            StringBuilder sb = new StringBuilder(value.Length + 8);
            foreach (char ch in value)
            {
                switch (ch)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (ch < 32) sb.Append("\\u").Append(((int)ch).ToString("X4"));
                        else sb.Append(ch);
                        break;
                }
            }
            return sb.ToString();
        }

        // US keyboard layout mapping — enough for barcode labels.
        private static bool TryMapKey(ushort vk, bool shift, out char c)
        {
            c = '\0';

            if (vk >= 0x30 && vk <= 0x39)
            {
                const string normal = "0123456789";
                const string shifted = ")!@#$%^&*(";
                c = (shift ? shifted : normal)[vk - 0x30];
                return true;
            }
            if (vk >= 0x41 && vk <= 0x5A)
            {
                c = (char)('a' + (vk - 0x41));
                if (shift) c = char.ToUpper(c);
                return true;
            }
            if (vk >= 0x60 && vk <= 0x69)
            {
                c = (char)('0' + (vk - 0x60));
                return true;
            }

            switch (vk)
            {
                case 0x20: c = ' '; return true;
                case 0xBA: c = shift ? ':' : ';'; return true;
                case 0xBB: c = shift ? '+' : '='; return true;
                case 0xBC: c = shift ? '<' : ','; return true;
                case 0xBD: c = shift ? '_' : '-'; return true;
                case 0xBE: c = shift ? '>' : '.'; return true;
                case 0xBF: c = shift ? '?' : '/'; return true;
                case 0xC0: c = shift ? '~' : '`'; return true;
                case 0xDB: c = shift ? '{' : '['; return true;
                case 0xDC: c = shift ? '|' : '\\'; return true;
                case 0xDD: c = shift ? '}' : ']'; return true;
                case 0xDE: c = shift ? '"' : '\''; return true;
                case 0x6A: c = '*'; return true;
                case 0x6B: c = '+'; return true;
                case 0x6D: c = '-'; return true;
                case 0x6E: c = '.'; return true;
                case 0x6F: c = '/'; return true;
            }
            return false;
        }
    }
}
