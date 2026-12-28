# Windows' side of watching the game (#711), spoken to by screen-windows.mjs: it stays running, reads one JSON request per line
# and writes one JSON answer per line, until its input closes. It lists the windows and pictures one of them; nothing is written
# to disk and it never copies the screen, only a window's own drawing, so another window over the game is not in the picture.
# ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing, System.Web.Extensions -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public static class HiveScreen
{
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct PLACEMENT { public int Length, Flags, ShowCmd; public POINT Min, Max; public RECT Normal; }
    delegate bool EnumProc(IntPtr h, IntPtr l);
    delegate bool MonitorProc(IntPtr monitor, IntPtr dc, ref RECT r, IntPtr l);

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc proc, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint message, IntPtr w, IntPtr l, uint flags, uint milliseconds, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref PLACEMENT p);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetWindowRect(IntPtr h, int attribute, out RECT value, int size);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);

    // before any call about windows: without it a scaled display gives sizes that cut the picture off
    public static void Aware()
    {
        IntPtr perMonitorV2 = new IntPtr(-4);
        try { SetProcessDpiAwarenessContext(perMonitorV2); SetThreadDpiAwarenessContext(perMonitorV2); }
        catch (EntryPointNotFoundException) { }
    }

    // WTSSessionInfoEx: Level at 0, then SessionId, SessionState and SessionFlags from 8; flags 0 is locked
    static bool Locked()
    {
        IntPtr buffer; int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, -1, 25, out buffer, out bytes)) return false;
        try { return bytes >= 20 && Marshal.ReadInt32(buffer, 0) == 1 && Marshal.ReadInt32(buffer, 16) == 0; }
        finally { WTSFreeMemory(buffer); }
    }

    // on another virtual desktop, or a hidden app: Windows still calls those visible
    static bool Cloaked(IntPtr h)
    {
        int cloaked;
        return DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0;
    }

    static string Title(IntPtr h)
    {
        var s = new StringBuilder(1024);
        GetWindowText(h, s, s.Capacity);
        return s.ToString();
    }

    static string App(IntPtr h)
    {
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return "";
        try
        {
            var name = new StringBuilder(1024);
            int size = name.Capacity;
            return QueryFullProcessImageName(process, 0, name, ref size) ? Path.GetFileNameWithoutExtension(name.ToString()) : "";
        }
        finally { CloseHandle(process); }
    }

    // what is seen of the window: its rectangle without the invisible borders that resize it
    static RECT Frame(IntPtr h)
    {
        RECT r;
        if (DwmGetWindowRect(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
        return r;
    }

    static List<Rectangle> Monitors()
    {
        var all = new List<Rectangle>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr dc, ref RECT r, IntPtr l)
        {
            all.Add(Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom));
            return true;
        }, IntPtr.Zero);
        return all;
    }

    // whether nothing of this window is to be seen: what hangs off every monitor is not, nor what the windows in front cover
    static bool Covered(RECT r, List<Rectangle> monitors, List<Rectangle> front)
    {
        var left = new List<Rectangle>();
        foreach (Rectangle monitor in monitors)
        {
            Rectangle on = Rectangle.Intersect(monitor, Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom));
            if (on.Width > 0 && on.Height > 0) left.Add(on);
        }
        foreach (Rectangle over in front)
        {
            var rest = new List<Rectangle>();
            foreach (Rectangle a in left)
            {
                Rectangle i = Rectangle.Intersect(a, over);
                if (i.Width <= 0 || i.Height <= 0) { rest.Add(a); continue; }
                if (a.Top < i.Top) rest.Add(Rectangle.FromLTRB(a.Left, a.Top, a.Right, i.Top));
                if (i.Bottom < a.Bottom) rest.Add(Rectangle.FromLTRB(a.Left, i.Bottom, a.Right, a.Bottom));
                if (a.Left < i.Left) rest.Add(Rectangle.FromLTRB(a.Left, i.Top, i.Left, i.Bottom));
                if (i.Right < a.Right) rest.Add(Rectangle.FromLTRB(i.Right, i.Top, a.Right, i.Bottom));
            }
            left = rest;
        }
        return left.Count == 0;
    }

    static bool Browser(string app)
    {
        switch (app.ToLowerInvariant()) { case "chrome": case "msedge": case "firefox": case "brave": return true; }
        return false;
    }

    public static string List()
    {
        Aware();
        var windows = new List<object>();
        var front = new List<Rectangle>(); // the solid windows listed so far, which are the ones in front
        var monitors = Monitors();
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h) || Cloaked(h)) return true;
            bool minimized = IsIconic(h);
            RECT r;
            if (minimized)
            {
                var placement = new PLACEMENT();
                placement.Length = Marshal.SizeOf(typeof(PLACEMENT));
                if (!GetWindowPlacement(h, ref placement)) return true;
                r = placement.Normal;
            }
            else r = Frame(h);
            string app = App(h);
            bool covered = !minimized && Covered(r, monitors, front);
            // not the see-through ones (layered or click-through, such as a graphics card's overlay): those hide nothing
            if (!minimized && (GetWindowLong(h, -20) & 0x80020) == 0) front.Add(Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom));
            windows.Add(new { id = h.ToInt64(), app = app, title = Title(h), width = r.Right - r.Left, height = r.Bottom - r.Top, minimized = minimized, covered = covered && Browser(app) });
            return true;
        }, IntPtr.Zero);
        return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(new { locked = Locked(), windows = windows });
    }

    // the handle can by now be another window's, or its browser can show another tab: neither must be pictured
    static void Same(IntPtr h, string app, string title)
    {
        if (!IsWindowVisible(h) || Cloaked(h)) throw new Exception("the window is gone");
        if (IsIconic(h)) throw new Exception("the window was minimized");
        if (IsHungAppWindow(h)) throw new Exception("the window does not respond");
        if (App(h) != app || Title(h) != title) throw new Exception("the window changed");
    }

    // the part of the window that must show something: all that is inside it, but a browser and Discord draw their tabs and bars
    // there even when they have not drawn the page, so for them it is what is below and beside those, however small the window is
    static Rectangle Content(IntPtr h, string app)
    {
        RECT client;
        var corner = new POINT();
        GetClientRect(h, out client);
        ClientToScreen(h, ref corner);
        var inside = new Rectangle(corner.X, corner.Y, client.Right, client.Bottom);
        int top = 0, side = 0;
        switch (app.ToLowerInvariant())
        {
            case "chrome": case "msedge": case "firefox": case "brave": top = 180; side = 60; break;
            case "discord": case "discordptb": case "discordcanary": top = 40; side = 12; break;
        }
        float scale = GetDpiForWindow(h) / 96f;
        int t = (int)(top * scale), s = (int)(side * scale);
        if (top == 0) return inside;
        // nothing left of a window this small: it cannot be told whether the page is drawn
        if (inside.Width - 2 * s < 8 || inside.Height - t - s < 8) return Rectangle.Empty;
        return Rectangle.FromLTRB(inside.Left + s, inside.Top + t, inside.Right - s, inside.Bottom - s);
    }

    // null when something is drawn there; else why the picture is none: all black, or all one colour
    static string Nothing(Bitmap picture, Rectangle area)
    {
        if (area.Width <= 0 || area.Height <= 0) return "the window is too small to tell whether anything is drawn in it";
        BitmapData data = picture.LockBits(area, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try
        {
            var row = new int[area.Width];
            int first = Marshal.ReadInt32(data.Scan0);
            int red = (first >> 16) & 255, green = (first >> 8) & 255, blue = first & 255;
            for (int y = 0; y < area.Height; y++)
            {
                Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), row, 0, row.Length);
                foreach (int p in row)
                    if (Math.Abs(((p >> 16) & 255) - red) > 2 || Math.Abs(((p >> 8) & 255) - green) > 2 || Math.Abs((p & 255) - blue) > 2) return null;
            }
            return red <= 4 && green <= 4 && blue <= 4 ? "the picture came out black" : "the picture came out empty: all one colour";
        }
        finally { picture.UnlockBits(data); }
    }

    public static string Shot(long id, string app, string title, int width, int quality)
    {
        Aware();
        IntPtr h = new IntPtr(id);
        Same(h, app, title);
        // a picture waits for the window's program: one that is busy would hold this helper until it is ended
        IntPtr answered;
        if (SendMessageTimeout(h, 0, IntPtr.Zero, IntPtr.Zero, 2, 1000, out answered) == IntPtr.Zero) throw new Exception("the window does not respond");
        RECT window;
        GetWindowRect(h, out window);
        int w = window.Right - window.Left, ht = window.Bottom - window.Top;
        if (w <= 0 || ht <= 0) throw new Exception("the picture came out empty");
        using (var full = new Bitmap(w, ht, PixelFormat.Format32bppRgb))
        {
            using (Graphics g = Graphics.FromImage(full))
            {
                IntPtr dc = g.GetHdc();
                bool printed;
                // 2: PW_RENDERFULLCONTENT, also what is drawn on the graphics card
                try { printed = PrintWindow(h, dc, 2); }
                finally { g.ReleaseHdc(dc); }
                if (!printed) throw new Exception("Windows could not picture the window");
            }
            Same(h, app, title);

            var whole = new Rectangle(0, 0, w, ht);
            RECT f = Frame(h);
            Rectangle crop = Rectangle.Intersect(whole, Rectangle.FromLTRB(f.Left - window.Left, f.Top - window.Top, f.Right - window.Left, f.Bottom - window.Top));
            if (crop.Width <= 0 || crop.Height <= 0) throw new Exception("the picture came out empty");
            // a failed picture can still have its title bar or tabs, so it is what is inside that must show something
            Rectangle content = Content(h, app);
            content.Offset(-window.Left, -window.Top);
            string nothing = Nothing(full, Rectangle.Intersect(crop, content));
            if (nothing != null) throw new Exception(nothing);

            int height = Math.Max(1, (int)Math.Round(crop.Height * (double)width / crop.Width));
            using (var small = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            {
                using (Graphics g = Graphics.FromImage(small))
                using (var edges = new ImageAttributes())
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    edges.SetWrapMode(WrapMode.TileFlipXY);
                    g.DrawImage(full, new Rectangle(0, 0, width, height), crop.X, crop.Y, crop.Width, crop.Height, GraphicsUnit.Pixel, edges);
                }
                ImageCodecInfo jpeg = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.FormatID == ImageFormat.Jpeg.Guid);
                using (var settings = new EncoderParameters(1))
                using (var bytes = new MemoryStream())
                {
                    settings.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                    small.Save(bytes, jpeg, settings);
                    return "{\"jpeg\":\"" + Convert.ToBase64String(bytes.ToArray()) + "\"}";
                }
            }
        }
    }
}
'@

# UTF-8 both ways: window titles are not ASCII, and the console's own code page would garble them
$utf8 = New-Object System.Text.UTF8Encoding($false)
$requests = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$answers = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$answers.AutoFlush = $true

while ($null -ne ($line = $requests.ReadLine())) {
  $q = $line | ConvertFrom-Json
  try {
    if ($q.op -eq 'list') { $result = [HiveScreen]::List() }
    elseif ($q.op -eq 'shot') { $result = [HiveScreen]::Shot([long]$q.id, [string]$q.app, [string]$q.title, [int]$q.width, [int]$q.quality) }
    else { throw 'no such request' }
    # both are a JSON object: its members follow the request's number
    $answers.WriteLine('{"n":' + [int]$q.n + ',"ok":true,' + $result.Substring(1))
  } catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    $answers.WriteLine((@{ n = [int]$q.n; ok = $false; error = $e.Message } | ConvertTo-Json -Compress))
  }
}
