// Scanner Probe — identifies which physical keyboard/HID device sent each barcode.
//
// Windows only. Uses the Raw Input API so every keystroke is tagged with the
// device interface path of the device that produced it. That is the piece the
// browser/Electron layer cannot see.
//
// Build (no Visual Studio needed):
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe ^
//       /platform:x64 /out:ScannerProbe.exe ScannerProbe.cs
//
// Run:
//   ScannerProbe.exe
//   ScannerProbe.exe --seconds=5      (auto-exit, for a quick smoke test)
//
// Then scan a barcode (e.g. STATION:1) with each scanner. Every device gets a
// D# label the first time it is seen, and each completed barcode is printed
// with the D# that sent it.
//
// Notes:
//  - US keyboard layout assumed (Indonesian keyboards are US layout).
//  - The probe does NOT block normal input; it only observes.
//  - The device path contains VID/PID and, for serial-less devices, the USB
//    port path. Scanners that report a serial number keep the same path on any
//    port; serial-less ones are tied to the port they were paired on.

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ScannerProbe
{
    internal static class Program
    {
        private const int WM_INPUT = 0x00FF;
        private const int WM_QUIT = 0x0012;
        private const uint RID_INPUT = 0x10000003;
        private const uint RIDI_DEVICENAME = 0x20000007;
        private const uint RIDEV_INPUTSINK = 0x00000100;
        private const ushort HID_USAGE_PAGE_GENERIC = 0x01;
        private const ushort HID_USAGE_GENERIC_KEYBOARD = 0x06;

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

        [StructLayout(LayoutKind.Sequential)]
        private struct RAWINPUTDEVICELIST
        {
            public IntPtr hDevice;
            public uint dwType;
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

        [DllImport("user32.dll")]
        private static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        private static WndProcDelegate _wndProc;
        private static IntPtr _hwnd;
        private static uint _mainThreadId;
        private static Timer _autoExitTimer;

        private static readonly Dictionary<string, int> _deviceIds = new Dictionary<string, int>();
        private static readonly Dictionary<string, StringBuilder> _buffers = new Dictionary<string, StringBuilder>();
        private static readonly Dictionary<string, bool> _shiftStates = new Dictionary<string, bool>();
        private static bool _debug;
        private static string _devicesFile;
        private static string _keysFile;

        [STAThread]
        private static void Main(string[] args)
        {
            _mainThreadId = GetCurrentThreadId();

            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            int autoExitSeconds = 0;
            bool listOnly = false;
            foreach (string arg in args)
            {
                if (arg.StartsWith("--seconds=", StringComparison.OrdinalIgnoreCase))
                {
                    int.TryParse(arg.Substring("--seconds=".Length), out autoExitSeconds);
                }
                else if (arg.Equals("--debug", StringComparison.OrdinalIgnoreCase))
                {
                    _debug = true;
                }
                else if (arg.Equals("--list", StringComparison.OrdinalIgnoreCase))
                {
                    listOnly = true;
                }
            }

            _devicesFile = Path.Combine(Environment.CurrentDirectory, "devices.txt");
            _keysFile = Path.Combine(Environment.CurrentDirectory, "keys.txt");
            try
            {
                File.WriteAllText(_devicesFile,
                    "# Device paths seen by the scanner probe. Each D# is one physical device." + Environment.NewLine,
                    Encoding.UTF8);
                if (_debug)
                {
                    File.WriteAllText(_keysFile,
                        "# Raw key events (only written with --debug)." + Environment.NewLine,
                        Encoding.UTF8);
                }
            }
            catch { }

            if (listOnly)
            {
                ListKeyboardDevices();
                return;
            }

            _wndProc = WndProc;

            WNDCLASSEX wc = new WNDCLASSEX();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc);
            wc.hInstance = GetModuleHandle(null);
            wc.lpszClassName = "ScannerProbeWndClass";

            if (RegisterClassEx(ref wc) == 0)
            {
                Console.WriteLine("RegisterClassEx failed, error " + Marshal.GetLastWin32Error());
                return;
            }

            _hwnd = CreateWindowEx(0, "ScannerProbeWndClass", "ScannerProbe", 0,
                0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
            if (_hwnd == IntPtr.Zero)
            {
                Console.WriteLine("CreateWindowEx failed, error " + Marshal.GetLastWin32Error());
                return;
            }

            RAWINPUTDEVICE[] devices = new RAWINPUTDEVICE[1];
            devices[0].usUsagePage = HID_USAGE_PAGE_GENERIC;
            devices[0].usUsage = HID_USAGE_GENERIC_KEYBOARD;
            devices[0].dwFlags = RIDEV_INPUTSINK;
            devices[0].hwndTarget = _hwnd;

            if (!RegisterRawInputDevices(devices, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE))))
            {
                Console.WriteLine("RegisterRawInputDevices failed, error " + Marshal.GetLastWin32Error());
                return;
            }

            Console.WriteLine("Scanner probe running.");
            Console.WriteLine("Scan a barcode with each scanner (for example STATION:1).");
            Console.WriteLine("Each physical device is labelled D1, D2, ... on first use.");
            Console.WriteLine("Press Ctrl+C to stop.");
            Console.WriteLine();

            if (autoExitSeconds > 0)
            {
                _autoExitTimer = new Timer(delegate
                {
                    PostThreadMessage(_mainThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                }, null, autoExitSeconds * 1000, Timeout.Infinite);
            }

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }

            GC.KeepAlive(_autoExitTimer);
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
                    if (_debug) LogKey(path, kb, keyUp, shift, '\0', false, "SHIFT");
                    return;
                }

                if (keyUp)
                {
                    if (_debug) LogKey(path, kb, true, shift, '\0', false, "");
                    return;
                }

                if (kb.VKey == 0x0D) // Enter
                {
                    if (_debug) LogKey(path, kb, false, shift, '\0', false, "ENTER");
                    Flush(path);
                    return;
                }

                if (kb.VKey == 0x08) // Backspace
                {
                    StringBuilder existing;
                    if (_buffers.TryGetValue(path, out existing) && existing.Length > 0)
                    {
                        existing.Length = existing.Length - 1;
                    }
                    if (_debug) LogKey(path, kb, false, shift, '\0', false, "BACKSPACE");
                    return;
                }

                char c;
                bool mapped = TryMapKey(kb.VKey, shift, out c);
                if (_debug) LogKey(path, kb, false, shift, c, mapped, "");

                if (mapped)
                {
                    StringBuilder b;
                    if (!_buffers.TryGetValue(path, out b))
                    {
                        b = new StringBuilder();
                        _buffers[path] = b;
                    }
                    b.Append(c);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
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

        private static void ListKeyboardDevices()
        {
            uint size = (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICELIST));
            uint count = 0;
            GetRawInputDeviceList(IntPtr.Zero, ref count, size);
            if (count == 0)
            {
                Console.WriteLine("No raw input devices found.");
                return;
            }

            IntPtr p = Marshal.AllocHGlobal((int)(count * size));
            try
            {
                uint n = count;
                uint result = GetRawInputDeviceList(p, ref n, size);
                if (result == uint.MaxValue)
                {
                    Console.WriteLine("GetRawInputDeviceList failed, error " + Marshal.GetLastWin32Error());
                    return;
                }

                int k = 0;
                for (uint i = 0; i < n; i++)
                {
                    RAWINPUTDEVICELIST d = (RAWINPUTDEVICELIST)Marshal.PtrToStructure(
                        new IntPtr(p.ToInt64() + i * size), typeof(RAWINPUTDEVICELIST));
                    if (d.dwType != 1) continue; // RIM_TYPEKEYBOARD
                    k++;
                    string path = GetDevicePath(d.hDevice);
                    Console.WriteLine("K" + k + ": " + Escape(path));
                    try
                    {
                        File.AppendAllText(_devicesFile,
                            "K" + k + "\t-\t" + Escape(path) + Environment.NewLine, Encoding.UTF8);
                    }
                    catch { }
                }
                if (k == 0) Console.WriteLine("No keyboard devices found.");
            }
            finally
            {
                Marshal.FreeHGlobal(p);
            }
        }

        private static void Flush(string path)
        {
            StringBuilder b;
            if (!_buffers.TryGetValue(path, out b)) return;

            string code = b.ToString();
            b.Length = 0;
            if (code.Length == 0) return;

            bool isNew = !_deviceIds.ContainsKey(path);
            int id = GetOrCreateDeviceId(path);

            if (isNew)
            {
                string escaped = Escape(path);
                Console.WriteLine();
                Console.WriteLine("NEW DEVICE D" + id + ":");
                Console.WriteLine("  " + escaped);
                Console.WriteLine();
                try
                {
                    File.AppendAllText(_devicesFile,
                        "D" + id + "\t" + code + "\t" + escaped + Environment.NewLine,
                        Encoding.UTF8);
                }
                catch { }
            }

            Console.WriteLine("[D" + id + "] " + code + "   (" + code.Length + " chars)");
        }

        private static int GetOrCreateDeviceId(string path)
        {
            int id;
            if (!_deviceIds.TryGetValue(path, out id))
            {
                id = _deviceIds.Count + 1;
                _deviceIds[path] = id;
            }
            return id;
        }

        // Make device paths safe for a console that may not be able to render
        // every character. Printable ASCII is kept as-is.
        private static string Escape(string value)
        {
            if (value == null) return "(null)";
            StringBuilder sb = new StringBuilder(value.Length);
            foreach (char ch in value)
            {
                if (ch >= 32 && ch <= 126) sb.Append(ch);
                else sb.Append("\\u").Append(((int)ch).ToString("X4"));
            }
            return sb.ToString();
        }

        private static string EscapeChar(char c)
        {
            if (c >= 32 && c <= 126) return "'" + c + "'";
            return "\\u" + ((int)c).ToString("X4");
        }

        private static void LogKey(string path, RAWKEYBOARD kb, bool keyUp, bool shift,
                                   char c, bool mapped, string note)
        {
            try
            {
                int id = GetOrCreateDeviceId(path);
                StringBuilder line = new StringBuilder();
                line.Append(DateTime.Now.ToString("HH:mm:ss.fff"));
                line.Append(" D").Append(id);
                line.Append(" VK=0x").Append(kb.VKey.ToString("X2"));
                line.Append(" MC=0x").Append(kb.MakeCode.ToString("X2"));
                line.Append(" flags=0x").Append(kb.Flags.ToString("X2"));
                line.Append(keyUp ? " up" : " down");
                line.Append(" shift=").Append(shift ? "1" : "0");
                if (mapped) line.Append(" char=").Append(EscapeChar(c));
                if (note.Length > 0) line.Append(' ').Append(note);
                File.AppendAllText(_keysFile, line.ToString() + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        // US keyboard layout mapping — enough for barcode labels.
        private static bool TryMapKey(ushort vk, bool shift, out char c)
        {
            c = '\0';

            if (vk >= 0x30 && vk <= 0x39) // 0-9
            {
                const string normal = "0123456789";
                const string shifted = ")!@#$%^&*(";
                c = (shift ? shifted : normal)[vk - 0x30];
                return true;
            }
            if (vk >= 0x41 && vk <= 0x5A) // A-Z
            {
                c = (char)('a' + (vk - 0x41));
                if (shift) c = char.ToUpper(c);
                return true;
            }
            if (vk >= 0x60 && vk <= 0x69) // Numpad 0-9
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
