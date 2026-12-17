// SuperAgent Link: the employees' hands on Windows software (desktop-mcp.mjs).
//
// PowerShell compiles this once (Add-Type) and feeds it one request per line: base64 of a UTF-8 JSON object with an
// "op". It answers one line the same way. Everything is Windows' own: window lists and focus (user32), pictures of a
// window (PrintWindow, so a covered window is still seen), what is on it (UI Automation: buttons, boxes and their
// words) and the mouse and keyboard (SendInput, typing any language as Unicode). Nothing depends on Codex, Claude or
// any other desktop app being open.
//
// Coordinates: the process is per-monitor DPI aware, so every number is a physical pixel. The employee sees a window
// as a picture at most 1280 pixels on its long side; x and y it gives are in that picture, measured from the window's
// visible top-left corner, and are scaled back here.
//
// The screen itself is a target too: "screen" is every monitor together, "primary" the main one, "screen:2" the
// second. "screens" lists them, "move" puts the mouse somewhere without clicking, and a picture can be taken of one
// part at full detail ("zoom"). desktop-mcp.mjs offers those only when the person turned full screen control on.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace SuperAgentDesktop
{
    public static class Helper
    {
        const int PictureEdge = 1280;
        const int ReadLimit = 400;
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        static readonly Dictionary<int, AutomationElement> Refs = new Dictionary<int, AutomationElement>();
        static IntPtr refsWindow = IntPtr.Zero;

        public static void Init()
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { SetProcessDPIAware(); } catch { } }
        }

        public static string Run(string line)
        {
            try
            {
                var request = Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(Convert.FromBase64String(line)));
                var result = Dispatch(request);
                return Pack(new Dictionary<string, object> { { "ok", true }, { "result", result } });
            }
            catch (Exception error)
            {
                var inner = error is System.Reflection.TargetInvocationException && error.InnerException != null ? error.InnerException : error;
                return Pack(new Dictionary<string, object> { { "ok", false }, { "error", inner.Message } });
            }
        }

        static string Pack(object value) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(Json.Serialize(value))); }

        static object Dispatch(Dictionary<string, object> r)
        {
            switch (Str(r, "op"))
            {
                case "windows": return ListWindows(Str(r, "filter"));
                case "open": return Open(Str(r, "app"), Num(r, "waitMs", 15000));
                case "focus": { var t = Resolve(Str(r, "window")); Activate(t.Handle); return Describe(t.Handle); }
                case "shot": return Shot(r);
                case "screens": return Screens();
                case "move": return Move(r);
                case "read": return Read(Str(r, "window"), Str(r, "filter"));
                case "click": return Click(r);
                case "type": return TypeText(r);
                case "key": return Keys(Str(r, "window"), Str(r, "keys"), (int)Num(r, "repeat", 1));
                case "scroll": return Scroll(r);
                case "drag": return Drag(r);
                default: throw new ArgumentException("Unknown op.");
            }
        }

        // ---------- arguments ----------

        static string Str(Dictionary<string, object> r, string key)
        {
            object v; return r.TryGetValue(key, out v) && v != null ? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) : "";
        }
        static double Num(Dictionary<string, object> r, string key, double fallback)
        {
            object v; if (!r.TryGetValue(key, out v) || v == null || (v is string && (string)v == "")) return fallback;
            return Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture);
        }
        static bool Has(Dictionary<string, object> r, string key) { object v; return r.TryGetValue(key, out v) && v != null && !(v is string && (string)v == ""); }
        static bool Bool(Dictionary<string, object> r, string key) { object v; return r.TryGetValue(key, out v) && v is bool && (bool)v; }

        // ---------- windows ----------

        class Target
        {
            public IntPtr Handle;          // zero: the screen (all of it, or one monitor)
            public string Name;            // for the screen: "screen", "primary" or "screen:2"
            public Rectangle Area;         // visible bounds on screen, physical pixels
            public double Scale;           // picture pixels per screen pixel
        }

        static double ScaleFor(Rectangle area) { return Math.Min(1.0, (double)PictureEdge / Math.Max(1, Math.Max(area.Width, area.Height))); }

        static Rectangle Frame(IntPtr h)
        {
            RECT r;
            if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left) return r.ToRectangle();
            GetWindowRect(h, out r);
            return r.ToRectangle();
        }

        static readonly Dictionary<uint, string> ProcessNames = new Dictionary<uint, string>();
        static string ProcessName(uint pid)
        {
            string name;
            if (ProcessNames.TryGetValue(pid, out name)) return name;
            try { name = Process.GetProcessById((int)pid).ProcessName; } catch { name = ""; }
            ProcessNames[pid] = name;
            return name;
        }

        static string Title(IntPtr h)
        {
            int n = GetWindowTextLength(h);
            if (n <= 0) return "";
            var sb = new StringBuilder(n + 1);
            GetWindowText(h, sb, sb.Capacity);
            return sb.ToString();
        }

        static bool Listed(IntPtr h)
        {
            if (!IsWindowVisible(h)) return false;
            int cloaked;
            if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return false;
            long ex = GetWindowLongPtr(h, -20).ToInt64();
            if ((ex & 0x80) != 0) return false; // tool windows (floating palettes, tray helpers)
            if (Title(h).Length == 0) return false;
            var f = Frame(h);
            return IsIconic(h) || (f.Width > 1 && f.Height > 1);
        }

        static List<IntPtr> TopWindows()
        {
            var list = new List<IntPtr>();
            EnumWindows((h, l) => { if (Listed(h)) list.Add(h); return true; }, IntPtr.Zero);
            return list;
        }

        static Dictionary<string, object> Describe(IntPtr h)
        {
            uint pid; GetWindowThreadProcessId(h, out pid);
            var f = Frame(h);
            var d = new Dictionary<string, object> {
                { "window", h.ToInt64().ToString() }, { "title", Title(h) }, { "app", ProcessName(pid) }, { "pid", (long)pid },
                { "width", f.Width }, { "height", f.Height },
            };
            if (IsIconic(h)) d["minimized"] = true;
            if (Root(GetForegroundWindow()) == Root(h)) d["inFront"] = true;
            return d;
        }

        static object ListWindows(string filter)
        {
            var all = TopWindows().Select(Describe).ToList();
            if (filter.Length > 0)
                all = all.Where(d => Contains((string)d["title"], filter) || Contains((string)d["app"], filter)).ToList();
            return new Dictionary<string, object> { { "windows", all } };
        }

        static bool Contains(string text, string part) { return text.IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0; }

        static IntPtr Root(IntPtr h) { return h == IntPtr.Zero ? h : GetAncestor(h, 3); }

        static Target Resolve(string window)
        {
            var monitor = ScreenTarget(window.Trim());
            if (monitor != null) return monitor;
            IntPtr h = IntPtr.Zero;
            long id;
            if (window.Length == 0) h = GetForegroundWindow();
            else if (long.TryParse(window, out id) && IsWindow(new IntPtr(id))) h = new IntPtr(id);
            else
            {
                var top = TopWindows();
                Func<IntPtr, string> app = w => { uint pid; GetWindowThreadProcessId(w, out pid); return ProcessName(pid); };
                h = top.FirstOrDefault(w => Title(w).Equals(window, StringComparison.OrdinalIgnoreCase));
                if (h == IntPtr.Zero) h = top.FirstOrDefault(w => app(w).Equals(window, StringComparison.OrdinalIgnoreCase));
                if (h == IntPtr.Zero) h = top.FirstOrDefault(w => Contains(Title(w), window));
                if (h == IntPtr.Zero) h = top.FirstOrDefault(w => Contains(app(w), window));
                if (h == IntPtr.Zero)
                    throw new ArgumentException("No open window matches \"" + window + "\". Open windows: "
                        + string.Join("; ", top.Take(20).Select(w => Title(w) + " (" + app(w) + ")"))
                        + ". Use desktop_open to start the program, or desktop_windows to list windows.");
            }
            if (h == IntPtr.Zero) throw new ArgumentException("No window is in front. Name the window.");
            var area = Frame(h);
            return new Target { Handle = h, Area = area, Scale = ScaleFor(area) };
        }

        /// The monitors, the main one first, then left to right and top to bottom: "screen:1" is always the main one.
        static List<System.Windows.Forms.Screen> Monitors()
        {
            return System.Windows.Forms.Screen.AllScreens
                .OrderBy(s => s.Primary ? 0 : 1).ThenBy(s => s.Bounds.Left).ThenBy(s => s.Bounds.Top).ToList();
        }

        static readonly System.Text.RegularExpressions.Regex MonitorName = new System.Text.RegularExpressions.Regex(
            "^(?:screen|display|monitor|屏幕|显示器)\\s*[:#]?\\s*(\\d+)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        static readonly HashSet<string> PrimaryNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "primary", "main", "主屏幕", "主屏", "主显示器" };

        /// "screen" (every monitor together), "primary", or "screen:2"; null when the words name a window instead.
        static Target ScreenTarget(string window)
        {
            if (window.Equals("screen", StringComparison.OrdinalIgnoreCase))
            {
                var v = System.Windows.Forms.SystemInformation.VirtualScreen;
                return new Target { Handle = IntPtr.Zero, Area = v, Scale = ScaleFor(v), Name = "screen" };
            }
            if (PrimaryNames.Contains(window))
            {
                var b = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
                return new Target { Handle = IntPtr.Zero, Area = b, Scale = ScaleFor(b), Name = "primary" };
            }
            var m = MonitorName.Match(window);
            if (!m.Success) return null;
            var all = Monitors();
            int n;
            if (!int.TryParse(m.Groups[1].Value, out n) || n < 1 || n > all.Count)
                throw new ArgumentException("This computer has " + all.Count + " screen" + (all.Count == 1 ? "" : "s") + ": use screen:1" + (all.Count > 1 ? " to screen:" + all.Count : "") + " (screen:1 is the main one), or \"screen\" for all of them together.");
            var area = all[n - 1].Bounds;
            return new Target { Handle = IntPtr.Zero, Area = area, Scale = ScaleFor(area), Name = "screen:" + n };
        }

        /// Every monitor, with the size of its picture, and where the mouse is now.
        static object Screens()
        {
            var all = Monitors();
            var list = new List<object>();
            POINT p; bool known = GetCursorPos(out p);
            Dictionary<string, object> mouse = null;
            for (int i = 0; i < all.Count; i++)
            {
                var b = all[i].Bounds;
                double scale = ScaleFor(b);
                list.Add(new Dictionary<string, object> {
                    { "screen", "screen:" + (i + 1) }, { "primary", all[i].Primary },
                    { "left", b.Left }, { "top", b.Top }, { "width", b.Width }, { "height", b.Height },
                    { "picture", new Dictionary<string, object> { { "width", (int)Math.Round(b.Width * scale) }, { "height", (int)Math.Round(b.Height * scale) } } },
                });
                if (known && mouse == null && b.Contains(p.X, p.Y))
                    mouse = new Dictionary<string, object> { { "screen", "screen:" + (i + 1) }, { "x", (int)Math.Round((p.X - b.Left) * scale) }, { "y", (int)Math.Round((p.Y - b.Top) * scale) } };
            }
            var result = new Dictionary<string, object> { { "screens", list } };
            if (mouse != null) result["mouse"] = mouse;
            return result;
        }

        static void Activate(IntPtr h)
        {
            if (h == IntPtr.Zero) return;
            if (IsIconic(h)) { ShowWindow(h, 9); Thread.Sleep(250); }
            if (Root(GetForegroundWindow()) == Root(h)) return;
            // Windows only lets the program the person used last bring a window forward. A tapped Alt key counts as
            // using it; failing that, borrow the input of the window in front for a moment.
            SendKeys(new[] { Key(0x12, false), Key(0x12, true) });
            SetForegroundWindow(h);
            if (Root(GetForegroundWindow()) != Root(h))
            {
                uint ignored;
                uint front = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
                uint me = GetCurrentThreadId();
                AttachThreadInput(me, front, true);
                BringWindowToTop(h);
                SetForegroundWindow(h);
                AttachThreadInput(me, front, false);
            }
            for (int i = 0; i < 10 && Root(GetForegroundWindow()) != Root(h); i++) Thread.Sleep(50);
            if (Root(GetForegroundWindow()) != Root(h))
                throw new InvalidOperationException("Windows would not bring \"" + Title(h) + "\" to the front. The screen may be locked, or another program is holding the focus.");
            Thread.Sleep(120);
        }

        // ---------- opening a program ----------

        static object Open(string app, double waitMs)
        {
            if (app.Trim().Length == 0) throw new ArgumentException("Name the program to open, for example notepad, 微信 or WeChat, or give its full path.");
            app = app.Trim();
            var before = new HashSet<IntPtr>(TopWindows());
            string how;
            Process started = null;
            string shortcut = File.Exists(app) || Directory.Exists(app) ? null : FindShortcut(app);
            try
            {
                if (shortcut != null) { started = Process.Start(new ProcessStartInfo(shortcut) { UseShellExecute = true }); how = "start menu: " + Path.GetFileNameWithoutExtension(shortcut); }
                else { started = Process.Start(new ProcessStartInfo(app) { UseShellExecute = true }); how = "started: " + app; }
            }
            catch (Exception error)
            {
                // Already running with its window hidden (in the tray, for example) and no shortcut: show what is there.
                var running = TopWindows().FirstOrDefault(w => Contains(Title(w), app) || Contains(ProcessName(Pid(w)), app));
                if (running != IntPtr.Zero) { Activate(running); return new Dictionary<string, object> { { "opened", Describe(running) }, { "how", "already open" } }; }
                throw new ArgumentException("Could not open \"" + app + "\": " + error.Message + ". Give the program's name as in the Start menu, or its full path.");
            }
            int startedPid = -1;
            try { if (started != null) startedPid = started.Id; } catch { }
            var watch = Stopwatch.StartNew();
            IntPtr found = IntPtr.Zero;
            while (watch.ElapsedMilliseconds < waitMs)
            {
                Thread.Sleep(300);
                var now = TopWindows();
                found = now.FirstOrDefault(w => !before.Contains(w) && (startedPid < 0 || Pid(w) == startedPid));
                if (found == IntPtr.Zero) found = now.FirstOrDefault(w => !before.Contains(w));
                if (found == IntPtr.Zero && watch.ElapsedMilliseconds > 1500)
                {
                    // A program that was already running often just shows its old window again.
                    var front = Root(GetForegroundWindow());
                    if (front != IntPtr.Zero && Listed(front) && (Contains(Title(front), app) || Contains(ProcessName(Pid(front)), app)
                        || (shortcut != null && Contains(Title(front), Path.GetFileNameWithoutExtension(shortcut))))) found = front;
                }
                if (found != IntPtr.Zero) break;
            }
            if (found == IntPtr.Zero)
                return new Dictionary<string, object> { { "how", how }, { "note", "The program started but no new window appeared yet. It may still be loading, sit in the tray, or ask to sign in. Look with desktop_windows or desktop_screenshot(window: \"screen\")." } };
            Thread.Sleep(400);
            try { Activate(found); } catch { }
            return new Dictionary<string, object> { { "opened", Describe(found) }, { "how", how } };
        }

        static uint Pid(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }

        static string FindShortcut(string app)
        {
            var roots = new[] {
                Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu),
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            };
            var links = new List<string>();
            foreach (var root in roots)
            {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                try { links.AddRange(Directory.GetFiles(root, "*.lnk", SearchOption.AllDirectories)); } catch { }
            }
            Func<string, string> name = p => Path.GetFileNameWithoutExtension(p);
            var hit = links.FirstOrDefault(p => name(p).Equals(app, StringComparison.OrdinalIgnoreCase));
            if (hit == null) hit = links.Where(p => Contains(name(p), app) && !Contains(name(p), "uninstall") && !name(p).Contains("卸载"))
                .OrderBy(p => name(p).Length).FirstOrDefault();
            return hit;
        }

        // ---------- pictures ----------

        static object Shot(Dictionary<string, object> r)
        {
            string path = Str(r, "path");
            var t = Resolve(Str(r, "window"));
            Bitmap picture;
            string note = null;
            bool fromScreen = t.Handle == IntPtr.Zero;
            if (fromScreen) picture = CaptureScreen(t.Area);
            else
            {
                if (IsIconic(t.Handle)) { ShowWindow(t.Handle, 9); Thread.Sleep(400); t = Resolve(t.Handle.ToInt64().ToString()); }
                picture = CaptureWindow(t.Handle, t.Area);
                if (picture == null || Blank(picture))
                {
                    if (picture != null) picture.Dispose();
                    Activate(t.Handle);
                    t = Resolve(t.Handle.ToInt64().ToString());
                    picture = CaptureScreen(t.Area);
                    fromScreen = true;
                    note = "Taken from the screen, with the window brought to the front.";
                }
            }
            // Where the mouse is, in this picture; on a picture of the screen the pointer is drawn as well.
            POINT mouse; Point? pointer = null;
            if (GetCursorPos(out mouse) && t.Area.Contains(mouse.X, mouse.Y))
            {
                pointer = ToPicture(t, mouse.X, mouse.Y);
                if (fromScreen) DrawPointer(picture, mouse.X - t.Area.Left, mouse.Y - t.Area.Top);
            }
            Dictionary<string, object> zoomed = null;
            if (Has(r, "zoomWidth") && Has(r, "zoomHeight"))
            {
                // One part of the picture at full detail: small words, a crowded toolbar. For looking only.
                var from = ToScreen(t, Num(r, "zoomX", 0), Num(r, "zoomY", 0));
                var crop = new Rectangle(from.X - t.Area.Left, from.Y - t.Area.Top,
                    Math.Max(1, (int)Math.Round(Num(r, "zoomWidth", 0) / t.Scale)), Math.Max(1, (int)Math.Round(Num(r, "zoomHeight", 0) / t.Scale)));
                crop.Intersect(new Rectangle(0, 0, picture.Width, picture.Height));
                if (crop.Width < 1 || crop.Height < 1) throw new ArgumentException("The part to zoom into is outside the picture. Give zoom x, y, width and height in the picture's own pixels.");
                var part = picture.Clone(crop, PixelFormat.Format24bppRgb);
                picture.Dispose();
                picture = part;
                zoomed = new Dictionary<string, object> {
                    { "x", (int)Math.Round(crop.Left * t.Scale) }, { "y", (int)Math.Round(crop.Top * t.Scale) },
                    { "width", (int)Math.Round(crop.Width * t.Scale) }, { "height", (int)Math.Round(crop.Height * t.Scale) } };
            }
            double shrink = zoomed == null ? t.Scale : ScaleFor(new Rectangle(0, 0, picture.Width, picture.Height));
            using (picture)
            {
                int w = Math.Max(1, (int)Math.Round(picture.Width * shrink)), h = Math.Max(1, (int)Math.Round(picture.Height * shrink));
                using (var small = new Bitmap(w, h, PixelFormat.Format24bppRgb))
                {
                    using (var g = Graphics.FromImage(small))
                    {
                        g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                        g.DrawImage(picture, 0, 0, w, h);
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path)));
                    small.Save(path, ImageFormat.Png);
                }
                var result = t.Handle == IntPtr.Zero
                    ? new Dictionary<string, object> { { "window", t.Name ?? "screen" } }
                    : Describe(t.Handle);
                result["picture"] = new Dictionary<string, object> { { "width", w }, { "height", h } };
                if (zoomed != null)
                {
                    result["zoom"] = zoomed;
                    string zoomNote = "This is one part, enlarged for reading. x and y for clicking still come from the whole picture: this part starts at x " + zoomed["x"] + ", y " + zoomed["y"] + " there and is " + zoomed["width"] + " × " + zoomed["height"] + ".";
                    note = note == null ? zoomNote : note + " " + zoomNote;
                }
                else if (pointer.HasValue) result["mouse"] = new Dictionary<string, object> { { "x", pointer.Value.X }, { "y", pointer.Value.Y } };
                if (note != null) result["note"] = note;
                return result;
            }
        }

        static Bitmap CaptureWindow(IntPtr h, Rectangle area)
        {
            RECT whole; GetWindowRect(h, out whole);
            var full = whole.ToRectangle();
            if (full.Width <= 0 || full.Height <= 0) return null;
            using (var bmp = new Bitmap(full.Width, full.Height, PixelFormat.Format32bppArgb))
            {
                bool ok;
                using (var g = Graphics.FromImage(bmp))
                {
                    var dc = g.GetHdc();
                    ok = PrintWindow(h, dc, 2); // PW_RENDERFULLCONTENT: browsers, Electron and Qt windows draw too
                    g.ReleaseHdc(dc);
                }
                if (!ok) return null;
                var crop = new Rectangle(area.Left - full.Left, area.Top - full.Top, area.Width, area.Height);
                crop.Intersect(new Rectangle(0, 0, bmp.Width, bmp.Height));
                if (crop.Width <= 0 || crop.Height <= 0) return null;
                return bmp.Clone(crop, PixelFormat.Format24bppRgb);
            }
        }

        static Bitmap CaptureScreen(Rectangle area)
        {
            var bmp = new Bitmap(Math.Max(1, area.Width), Math.Max(1, area.Height), PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(area.Left, area.Top, 0, 0, bmp.Size);
            return bmp;
        }

        /// The mouse pointer as the person sees it (a screen capture leaves it out), at x, y of the capture.
        static void DrawPointer(Bitmap picture, int x, int y)
        {
            try
            {
                var info = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
                if (!GetCursorInfo(ref info) || (info.flags & 1) == 0 || info.hCursor == IntPtr.Zero) return;
                using (var g = Graphics.FromImage(picture))
                using (var cursor = new System.Windows.Forms.Cursor(info.hCursor))
                    cursor.Draw(g, new Rectangle(x - cursor.HotSpot.X, y - cursor.HotSpot.Y, cursor.Size.Width, cursor.Size.Height));
            }
            catch { }
        }

        /// A window that would not draw itself comes back black (or see-through); a plain white page is not blank.
        static bool Blank(Bitmap b)
        {
            var middle = b.GetPixel(b.Width / 2, b.Height / 2);
            if (middle.A != 0 && (middle.R > 8 || middle.G > 8 || middle.B > 8)) return false;
            var first = middle.ToArgb();
            for (int i = 1; i < 12; i++)
                for (int j = 1; j < 12; j++)
                    if (b.GetPixel(b.Width * i / 12, b.Height * j / 12).ToArgb() != first) return false;
            return true;
        }

        // ---------- what is on a window ----------

        static object Read(string window, string filter)
        {
            var t = Resolve(window);
            if (t.Handle == IntPtr.Zero) throw new ArgumentException("Name a window to read; the whole screen has no list of controls. Use desktop_screenshot for it.");
            if (IsIconic(t.Handle)) { ShowWindow(t.Handle, 9); Thread.Sleep(400); t = Resolve(t.Handle.ToInt64().ToString()); }
            var found = new List<AutomationElement>();
            bool complete = Walk(AutomationElement.FromHandle(t.Handle), found, 7000);
            Refs.Clear();
            refsWindow = t.Handle;
            var items = new List<object>();
            int n = 0;
            foreach (var el in found)
            {
                Dictionary<string, object> d;
                try { d = Item(el, t); } catch { continue; }
                if (d == null) continue;
                if (filter.Length > 0 && !Contains((string)d["name"], filter) && !(d.ContainsKey("value") && Contains((string)d["value"], filter))) continue;
                n++;
                Refs[n] = el;
                d["ref"] = n;
                items.Add(d);
            }
            var result = Describe(t.Handle);
            result["controls"] = items;
            if (!complete) result["note"] = "This window has more controls than were read; pass filter to look for one by its words.";
            if (items.Count < 3 && filter.Length == 0) result["hint"] = "This program shows few controls to Windows (common for WeChat, games and custom-drawn apps). Work from desktop_screenshot: click with x and y from the picture, type with desktop_type, use keys such as ctrl+f.";
            return result;
        }

        static bool Walk(AutomationElement root, List<AutomationElement> found, int budgetMs)
        {
            bool complete = true;
            var worker = new Thread(() =>
            {
                var watch = Stopwatch.StartNew();
                var walker = TreeWalker.ControlViewWalker;
                var stack = new Stack<KeyValuePair<AutomationElement, int>>();
                stack.Push(new KeyValuePair<AutomationElement, int>(root, 0));
                while (stack.Count > 0)
                {
                    if (found.Count >= ReadLimit * 3 || watch.ElapsedMilliseconds > budgetMs) { complete = false; break; }
                    var top = stack.Pop();
                    if (top.Value > 0) lock (found) found.Add(top.Key);
                    if (top.Value >= 30) continue;
                    var children = new List<AutomationElement>();
                    try
                    {
                        for (var c = walker.GetFirstChild(top.Key); c != null; c = walker.GetNextSibling(c)) children.Add(c);
                    }
                    catch { }
                    for (int i = children.Count - 1; i >= 0; i--) stack.Push(new KeyValuePair<AutomationElement, int>(children[i], top.Value + 1));
                }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(budgetMs + 1500)) complete = false;
            lock (found) { var copy = found.ToList(); found.Clear(); found.AddRange(copy); }
            return complete && found.Count < ReadLimit * 3;
        }

        static readonly HashSet<string> Useful = new HashSet<string> {
            "Button", "Edit", "Document", "ComboBox", "CheckBox", "RadioButton", "ListItem", "MenuItem", "TabItem",
            "Hyperlink", "TreeItem", "DataItem", "SplitButton", "Spinner", "Slider", "MenuBar", "Menu", "List", "Tab",
        };

        static Dictionary<string, object> Item(AutomationElement el, Target t)
        {
            var c = el.Current;
            string type = c.ControlType.ProgrammaticName.Replace("ControlType.", "");
            string name = (c.Name ?? "").Trim();
            if (name.Length == 0 && !Useful.Contains(type)) return null;
            if (type == "Text" && name.Length == 0) return null;
            var r = c.BoundingRectangle;
            if (r.IsEmpty || r.Width < 1 || r.Height < 1) return null;
            var d = new Dictionary<string, object> { { "type", type }, { "name", name.Length > 120 ? name.Substring(0, 120) + "…" : name } };
            var p = ToPicture(t, r.Left + r.Width / 2, r.Top + r.Height / 2);
            d["x"] = p.X; d["y"] = p.Y;
            if (!c.IsEnabled) d["disabled"] = true;
            if (c.IsOffscreen) d["offscreen"] = true;
            if (c.HasKeyboardFocus) d["focused"] = true;
            if (!c.IsPassword)
            {
                object vp;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
                {
                    string value = ((ValuePattern)vp).Current.Value ?? "";
                    if (value.Length > 0 && value != name) d["value"] = value.Length > 300 ? value.Substring(0, 300) + "…" : value;
                }
                else if (type == "Document" || type == "Edit")
                {
                    string text = TextOf(el);
                    if (text.Length > 0) d["value"] = text;
                }
            }
            else d["password"] = true;
            object tp;
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out tp)) d["checked"] = ((TogglePattern)tp).Current.ToggleState == ToggleState.On;
            return d;
        }

        /// The words in a text box or document that has no single value (Notepad, Word, rich-text boxes).
        static string TextOf(AutomationElement el)
        {
            object tp;
            try
            {
                if (!el.TryGetCurrentPattern(TextPattern.Pattern, out tp)) return "";
                string text = ((TextPattern)tp).DocumentRange.GetText(2000) ?? "";
                return text.Length > 1000 ? text.Substring(0, 1000) + "…" : text;
            }
            catch { return ""; }
        }

        static Point ToPicture(Target t, double screenX, double screenY)
        {
            return new Point((int)Math.Round((screenX - t.Area.Left) * t.Scale), (int)Math.Round((screenY - t.Area.Top) * t.Scale));
        }

        static Point ToScreen(Target t, double x, double y)
        {
            if (x < 0 || y < 0 || x > t.Area.Width * t.Scale + 1 || y > t.Area.Height * t.Scale + 1)
                throw new ArgumentException("x " + x + ", y " + y + " is outside the window's picture (" + Math.Round(t.Area.Width * t.Scale) + " × " + Math.Round(t.Area.Height * t.Scale) + "). Take desktop_screenshot again and use its coordinates.");
            return new Point((int)Math.Round(t.Area.Left + x / t.Scale), (int)Math.Round(t.Area.Top + y / t.Scale));
        }

        /// The control the employee named: a ref from the last desktop_read of this window, or its words (exact first).
        static AutomationElement Find(Target t, Dictionary<string, object> r)
        {
            if (Has(r, "ref"))
            {
                int id = (int)Num(r, "ref", 0);
                AutomationElement el;
                if (refsWindow != t.Handle || !Refs.TryGetValue(id, out el))
                    throw new ArgumentException("ref " + id + " is not from the last desktop_read of this window. Read it again.");
                return el;
            }
            string name = Str(r, "name").Trim();
            if (name.Length == 0) return null;
            var found = new List<AutomationElement>();
            Walk(AutomationElement.FromHandle(t.Handle), found, 6000);
            Func<AutomationElement, string> named = e => { try { return (e.Current.Name ?? "").Trim(); } catch { return ""; } };
            Func<AutomationElement, bool> visible = e => { try { return !e.Current.IsOffscreen && !e.Current.BoundingRectangle.IsEmpty; } catch { return false; } };
            var exact = found.Where(e => named(e) == name).ToList();
            if (exact.Count == 0) exact = found.Where(e => named(e).Equals(name, StringComparison.OrdinalIgnoreCase)).ToList();
            var hit = exact.FirstOrDefault(visible) ?? exact.FirstOrDefault();
            if (hit == null)
            {
                var near = found.Where(e => Contains(named(e), name)).OrderBy(e => named(e).Length).ToList();
                hit = near.FirstOrDefault(visible) ?? near.FirstOrDefault();
            }
            if (hit == null)
                throw new ArgumentException("No control named \"" + name + "\" in \"" + Title(t.Handle) + "\". Read the window with desktop_read, or click by x and y from desktop_screenshot.");
            return hit;
        }

        // ---------- mouse ----------

        static object Click(Dictionary<string, object> r)
        {
            var t = Resolve(Str(r, "window"));
            string button = Str(r, "button").ToLowerInvariant();
            if (button.Length == 0) button = "left";
            int clicks = Bool(r, "double") ? 2 : 1;
            Activate(t.Handle);
            if (t.Handle != IntPtr.Zero) t = Resolve(t.Handle.ToInt64().ToString());
            var el = t.Handle == IntPtr.Zero ? null : Find(t, r);
            Point at;
            string what;
            if (el != null)
            {
                var c = el.Current;
                what = c.Name;
                var b = c.BoundingRectangle;
                if (c.IsOffscreen || b.IsEmpty)
                {
                    // Scrolled away or folded: ask the control itself.
                    if (button == "left" && Invoke(el)) return new Dictionary<string, object> { { "clicked", what }, { "how", "pressed through Windows (it was out of view)" } };
                    throw new InvalidOperationException("\"" + what + "\" is out of view. Scroll to it with desktop_scroll first.");
                }
                at = new Point((int)Math.Round(b.Left + b.Width / 2), (int)Math.Round(b.Top + b.Height / 2));
            }
            else
            {
                if (!Has(r, "x") || !Has(r, "y")) throw new ArgumentException("Say what to click: name (its words), ref (from desktop_read), or x and y (from desktop_screenshot).");
                at = ToScreen(t, Num(r, "x", 0), Num(r, "y", 0));
                what = "x " + Num(r, "x", 0) + ", y " + Num(r, "y", 0);
            }
            var result = new Dictionary<string, object> { { "clicked", what } };
            var under = Root(WindowFromPoint(new POINT { X = at.X, Y = at.Y }));
            if (t.Handle != IntPtr.Zero && under != IntPtr.Zero && under != Root(t.Handle) && Pid(under) != Pid(t.Handle))
                result["note"] = "Another window (\"" + Title(under) + "\") was over that spot; the click went to it. Take a screenshot to see.";
            // Keys held during the click: ctrl to pick several, shift to pick a range.
            var held = Str(r, "hold").Split('+').Select(p => p.Trim()).Where(p => p.Length > 0).Select(VirtualKey).ToList();
            if (held.Count > 0) { SendKeys(held.Select(vk => Key(vk, false)).ToArray()); Thread.Sleep(40); }
            try { MouseClick(at, button, clicks); }
            finally { if (held.Count > 0) { held.Reverse(); SendKeys(held.Select(vk => Key(vk, true)).ToArray()); } }
            Thread.Sleep(250);
            return result;
        }

        /// The mouse goes to a spot and stays, nothing pressed: a menu that opens under the pointer, a tooltip.
        static object Move(Dictionary<string, object> r)
        {
            var t = Resolve(Str(r, "window"));
            Activate(t.Handle);
            if (t.Handle != IntPtr.Zero) t = Resolve(t.Handle.ToInt64().ToString());
            if (!Has(r, "x") || !Has(r, "y")) throw new ArgumentException("Say where to move the mouse: x and y from desktop_screenshot.");
            var to = ToScreen(t, Num(r, "x", 0), Num(r, "y", 0));
            POINT from;
            if (!GetCursorPos(out from)) { from.X = to.X; from.Y = to.Y; }
            // In steps, as a hand would: programs that watch the pointer travel (hover menus, drawing tools) notice.
            for (int i = 1; i <= 10; i++)
            {
                SetCursorPos(from.X + (to.X - from.X) * i / 10, from.Y + (to.Y - from.Y) * i / 10);
                Thread.Sleep(15);
            }
            SetCursorPos(to.X, to.Y);
            SendMouse(0x0001, 0);
            Thread.Sleep(Math.Max(0, Math.Min(5000, (int)Num(r, "waitMs", 400))));
            return new Dictionary<string, object> { { "moved", new Dictionary<string, object> { { "x", Num(r, "x", 0) }, { "y", Num(r, "y", 0) } } } };
        }

        static bool Invoke(AutomationElement el)
        {
            object p;
            try
            {
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return true; }
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); return true; }
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); return true; }
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) { ((ExpandCollapsePattern)p).Expand(); return true; }
            }
            catch { }
            return false;
        }

        static void MouseClick(Point at, string button, int clicks)
        {
            SetCursorPos(at.X, at.Y);
            Thread.Sleep(60);
            uint down = 0x0002, up = 0x0004;
            if (button == "right") { down = 0x0008; up = 0x0010; }
            else if (button == "middle") { down = 0x0020; up = 0x0040; }
            for (int i = 0; i < clicks; i++)
            {
                SendMouse(down, 0); Thread.Sleep(30); SendMouse(up, 0);
                if (i + 1 < clicks) Thread.Sleep(80);
            }
        }

        static object Scroll(Dictionary<string, object> r)
        {
            var t = Resolve(Str(r, "window"));
            Activate(t.Handle);
            if (t.Handle != IntPtr.Zero) t = Resolve(t.Handle.ToInt64().ToString());
            Point at = Has(r, "x") && Has(r, "y") ? ToScreen(t, Num(r, "x", 0), Num(r, "y", 0))
                : new Point(t.Area.Left + t.Area.Width / 2, t.Area.Top + t.Area.Height / 2);
            string direction = Str(r, "direction").ToLowerInvariant();
            if (direction.Length == 0) direction = "down";
            int amount = Math.Max(1, Math.Min(30, (int)Num(r, "amount", 3)));
            SetCursorPos(at.X, at.Y);
            Thread.Sleep(60);
            for (int i = 0; i < amount; i++)
            {
                if (direction == "up") SendMouse(0x0800, 120);
                else if (direction == "down") SendMouse(0x0800, -120);
                else if (direction == "left") SendMouse(0x1000, -120);
                else if (direction == "right") SendMouse(0x1000, 120);
                else throw new ArgumentException("direction is up, down, left or right.");
                Thread.Sleep(40);
            }
            Thread.Sleep(200);
            return new Dictionary<string, object> { { "scrolled", direction }, { "amount", amount } };
        }

        static object Drag(Dictionary<string, object> r)
        {
            var t = Resolve(Str(r, "window"));
            Activate(t.Handle);
            if (t.Handle != IntPtr.Zero) t = Resolve(t.Handle.ToInt64().ToString());
            var from = ToScreen(t, Num(r, "fromX", 0), Num(r, "fromY", 0));
            var to = ToScreen(t, Num(r, "toX", 0), Num(r, "toY", 0));
            SetCursorPos(from.X, from.Y); Thread.Sleep(80);
            SendMouse(0x0002, 0); Thread.Sleep(120);
            for (int i = 1; i <= 12; i++)
            {
                SetCursorPos(from.X + (to.X - from.X) * i / 12, from.Y + (to.Y - from.Y) * i / 12);
                Thread.Sleep(25);
            }
            Thread.Sleep(80);
            SendMouse(0x0004, 0);
            Thread.Sleep(200);
            return new Dictionary<string, object> { { "dragged", true } };
        }

        // ---------- keyboard ----------

        static object TypeText(Dictionary<string, object> r)
        {
            var t = Resolve(Str(r, "window"));
            string text = Str(r, "text");
            Activate(t.Handle);
            if (t.Handle != IntPtr.Zero) t = Resolve(t.Handle.ToInt64().ToString());
            AutomationElement el = t.Handle == IntPtr.Zero ? null : Find(t, r);
            if (el != null)
            {
                var b = el.Current.BoundingRectangle;
                if (!el.Current.IsOffscreen && !b.IsEmpty) MouseClick(new Point((int)(b.Left + b.Width / 2), (int)(b.Top + b.Height / 2)), "left", 1);
                else { try { el.SetFocus(); } catch { } }
                Thread.Sleep(150);
            }
            else if (Has(r, "x") && Has(r, "y"))
            {
                MouseClick(ToScreen(t, Num(r, "x", 0), Num(r, "y", 0)), "left", 1);
                Thread.Sleep(150);
            }
            if (Bool(r, "replace")) { Press("ctrl+a"); Thread.Sleep(60); Press("delete"); Thread.Sleep(60); }
            bool paste = Bool(r, "paste") || text.Length > 400;
            if (paste) Paste(text);
            else
            {
                var lines = text.Replace("\r\n", "\n").Split('\n');
                for (int i = 0; i < lines.Length; i++)
                {
                    if (i > 0) Press(Bool(r, "shiftEnter") ? "shift+enter" : "enter");
                    TypeUnicode(lines[i]);
                }
            }
            if (Bool(r, "enter")) { Thread.Sleep(120); Press("enter"); }
            Thread.Sleep(200);
            var result = new Dictionary<string, object> { { "typed", text.Length }, { "how", paste ? "pasted" : "typed" } };
            if (el != null)
            {
                object vp;
                try
                {
                    if (!el.Current.IsPassword && el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
                    {
                        string now = ((ValuePattern)vp).Current.Value ?? "";
                        result["value"] = now.Length > 300 ? now.Substring(0, 300) + "…" : now;
                    }
                    else if (!el.Current.IsPassword)
                    {
                        string now = TextOf(el);
                        if (now.Length > 0) result["value"] = now;
                    }
                }
                catch { }
            }
            return result;
        }

        static void TypeUnicode(string text)
        {
            var inputs = new List<INPUT>();
            foreach (char ch in text)
            {
                if (ch == '\t') { Press("tab"); continue; }
                inputs.Add(Unicode(ch, false));
                inputs.Add(Unicode(ch, true));
                if (inputs.Count >= 64) { SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT))); inputs.Clear(); Thread.Sleep(10); }
            }
            if (inputs.Count > 0) SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        static void Paste(string text)
        {
            string saved = null;
            Exception failed = null;
            var worker = new Thread(() =>
            {
                try
                {
                    if (System.Windows.Forms.Clipboard.ContainsText()) saved = System.Windows.Forms.Clipboard.GetText();
                    System.Windows.Forms.Clipboard.SetText(text.Length == 0 ? " " : text);
                }
                catch (Exception e) { failed = e; }
            });
            worker.SetApartmentState(ApartmentState.STA);
            worker.Start(); worker.Join();
            if (failed != null) { TypeUnicode(text); return; }
            Press("ctrl+v");
            Thread.Sleep(300);
            var restore = new Thread(() =>
            {
                try { if (saved != null) System.Windows.Forms.Clipboard.SetText(saved); else System.Windows.Forms.Clipboard.Clear(); } catch { }
            });
            restore.SetApartmentState(ApartmentState.STA);
            restore.Start(); restore.Join();
        }

        static object Keys(string window, string keys, int repeat)
        {
            if (keys.Trim().Length == 0) throw new ArgumentException("Give keys, for example enter, ctrl+f, alt+tab or \"ctrl+a delete\".");
            var t = Resolve(window);
            Activate(t.Handle);
            repeat = Math.Max(1, Math.Min(50, repeat));
            for (int i = 0; i < repeat; i++)
                foreach (var chord in keys.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)) { Press(chord); Thread.Sleep(60); }
            Thread.Sleep(200);
            return new Dictionary<string, object> { { "pressed", keys }, { "times", repeat } };
        }

        static readonly Dictionary<string, ushort> Named = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
            { "ctrl", 0x11 }, { "control", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "win", 0x5B }, { "windows", 0x5B }, { "cmd", 0x5B },
            { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "esc", 0x1B }, { "escape", 0x1B }, { "space", 0x20 },
            { "backspace", 0x08 }, { "delete", 0x2E }, { "del", 0x2E }, { "insert", 0x2D }, { "home", 0x24 }, { "end", 0x23 },
            { "pageup", 0x21 }, { "pagedown", 0x22 }, { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
            { "capslock", 0x14 }, { "printscreen", 0x2C }, { "menu", 0x5D }, { "apps", 0x5D },
            { "plus", 0xBB }, { "minus", 0xBD }, { "comma", 0xBC }, { "period", 0xBE },
        };

        static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5D };

        static ushort VirtualKey(string name)
        {
            ushort vk;
            if (Named.TryGetValue(name, out vk)) return vk;
            if (name.Length > 1 && (name[0] == 'f' || name[0] == 'F'))
            {
                int n;
                if (int.TryParse(name.Substring(1), out n) && n >= 1 && n <= 24) return (ushort)(0x70 + n - 1);
            }
            if (name.Length == 1)
            {
                char c = char.ToUpperInvariant(name[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return c;
                short scan = VkKeyScan(name[0]);
                if (scan != -1) return (ushort)(scan & 0xFF);
            }
            throw new ArgumentException("Unknown key \"" + name + "\". Use names such as ctrl, shift, alt, win, enter, tab, esc, backspace, delete, up, down, pageup, f5, a, 1.");
        }

        static void Press(string chord)
        {
            var parts = chord.Split('+').Select(p => p.Trim()).Where(p => p.Length > 0).ToList();
            if (chord.EndsWith("++")) parts.Add("plus");
            var vks = parts.Select(VirtualKey).ToList();
            var inputs = new List<INPUT>();
            foreach (var vk in vks) inputs.Add(Key(vk, false));
            for (int i = vks.Count - 1; i >= 0; i--) inputs.Add(Key(vks[i], true));
            SendKeys(inputs.ToArray());
        }

        static void SendKeys(INPUT[] inputs) { SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }

        static INPUT Key(ushort vk, bool up)
        {
            uint flags = (up ? 0x0002u : 0u) | (Extended.Contains(vk) ? 0x0001u : 0u);
            return new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, wScan = (ushort)MapVirtualKey(vk, 0), dwFlags = flags } } };
        }

        static INPUT Unicode(char ch, bool up)
        {
            return new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = 0x0004u | (up ? 0x0002u : 0u) } } };
        }

        static void SendMouse(uint flags, int data)
        {
            var input = new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = flags, mouseData = data } } };
            SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
        }

        // ---------- Windows ----------

        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left, Top, Right, Bottom; public Rectangle ToRectangle() { return Rectangle.FromLTRB(Left, Top, Right, Bottom); } }
        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize, flags; public IntPtr hCursor; public POINT ptScreenPos; }
        [StructLayout(LayoutKind.Sequential)]
        struct MOUSEINPUT { public int dx, dy; public int mouseData; public uint dwFlags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        struct HARDWAREINPUT { public uint uMsg; public ushort wParamL, wParamH; }
        [StructLayout(LayoutKind.Explicit)]
        struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
        [StructLayout(LayoutKind.Sequential)]
        struct INPUT { public uint type; public InputUnion u; }

        delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int index);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScan(char ch);
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    }
}
