# Measures how smooth the Windows desktop is, from outside sxpaint.
#
# One thread waits on the desktop compositor (DwmFlush) again and again and notes
# the time between its frames. Another asks to be woken every millisecond and
# notes how late it is: that is what a busy processor does to every other program.
# A 2 px dot in the corner of the screen changes shade every frame, because the
# compositor has nothing to draw on a still desktop and would look smooth
# however busy the graphics card is. A third thread gives the graphics card a
# tiny job of its own every few milliseconds and times the answer: that is how
# long any other program (a browser, a video, a game) waits for its turn.
#
# Commands on stdin: "begin", "end" (prints one line of JSON), "quit".

$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class Dot : Form {
  [DllImport("gdi32.dll")] static extern IntPtr CreateSolidBrush(int c);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr w);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr w, IntPtr d);
  [DllImport("user32.dll")] static extern int FillRect(IntPtr d, ref RECT r, IntPtr b);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams p = base.CreateParams;
      // Never takes the focus or a click, and stays off the taskbar.
      p.ExStyle |= 0x08000000 | 0x20 | 0x80 | 0x8 | 0x80000;
      return p;
    }
  }
  public static void Shade(IntPtr handle, bool light) {
    IntPtr dc = GetDC(handle), brush = CreateSolidBrush(light ? 0x303030 : 0x202020);
    RECT r = new RECT(); r.R = 2; r.B = 2;
    FillRect(dc, ref r, brush);
    DeleteObject(brush);
    ReleaseDC(handle, dc);
  }
}

/** One small clear of a 64 px texture on the graphics card, timed until the card says it is done. */
public class Card {
  [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int type, IntPtr sw, uint flags, IntPtr levels, uint n, uint sdk, out IntPtr device, IntPtr level, out IntPtr context);
  [StructLayout(LayoutKind.Sequential)] struct Tex { public uint W, H, Mips, Layers, Format, Samples, Quality, Usage, Bind, Cpu, Misc; }
  [StructLayout(LayoutKind.Sequential)] struct Query { public uint Kind, Flags; }
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MakeTex(IntPtr self, ref Tex d, IntPtr data, out IntPtr tex);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MakeView(IntPtr self, IntPtr tex, IntPtr d, out IntPtr view);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MakeQuery(IntPtr self, ref Query d, out IntPtr q);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void ClearView(IntPtr self, IntPtr view, float[] c);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void EndQuery(IntPtr self, IntPtr q);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetData(IntPtr self, IntPtr q, out int data, uint size, uint flags);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void FlushAll(IntPtr self);
  static T Call<T>(IntPtr o, int slot) { return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(o), slot * IntPtr.Size), typeof(T)); }
  IntPtr context, view, query; ClearView clear; EndQuery end; GetData data; FlushAll flush;
  public Card() {
    IntPtr device, tex;
    Check(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0, IntPtr.Zero, 0, 7, out device, IntPtr.Zero, out context));
    Tex t = new Tex(); t.W = t.H = 64; t.Mips = t.Layers = t.Samples = 1; t.Format = 28; t.Bind = 32;
    Check(Call<MakeTex>(device, 5)(device, ref t, IntPtr.Zero, out tex));
    Check(Call<MakeView>(device, 9)(device, tex, IntPtr.Zero, out view));
    Query q = new Query();
    Check(Call<MakeQuery>(device, 24)(device, ref q, out query));
    clear = Call<ClearView>(context, 50); end = Call<EndQuery>(context, 28); data = Call<GetData>(context, 29); flush = Call<FlushAll>(context, 111);
  }
  static void Check(int hr) { if (hr < 0) throw new Exception("Direct3D 11: 0x" + hr.ToString("x")); }
  public void Turn(float shade) {
    clear(context, view, new float[] { shade, shade, shade, 1 });
    end(context, query);
    flush(context);
    int done; long from = Stopwatch.GetTimestamp();
    while (data(context, query, out done, 4, 0) == 1)
      if (Stopwatch.GetTimestamp() - from > Stopwatch.Frequency / 1000) Thread.Sleep(1); else Thread.Yield();
  }
}

public static class Watch {
  [DllImport("dwmapi.dll")] static extern int DwmFlush();
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
  static readonly object gate = new object();
  static List<double> frames = new List<double>(), late = new List<double>(), card = new List<double>();
  static bool on, stop;
  static double started;
  static int failed;
  static IntPtr dot;
  static double Now() { return Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency; }

  static void Frames() {
    double last = Now();
    bool light = false;
    while (!stop) {
      if (dot != IntPtr.Zero) Dot.Shade(dot, light = !light);
      int hr = DwmFlush();
      double t = Now();
      lock (gate) { if (on) { frames.Add(t - last); if (hr != 0) failed++; } }
      last = t;
    }
  }
  static void Timer() {
    while (!stop) {
      double t = Now();
      Thread.Sleep(1);
      double over = Now() - t - 1;
      lock (gate) { if (on) late.Add(Math.Max(0, over)); }
    }
  }
  static void Turns() {
    Card c;
    try { c = new Card(); } catch (Exception e) { Console.Error.WriteLine("no graphics card probe: " + e.Message); return; }
    for (int i = 0; !stop; i++) {
      double t = Now();
      c.Turn((i & 1) * 0.5f);
      double took = Now() - t;
      lock (gate) { if (on) card.Add(took); }
      Thread.Sleep(6);
    }
  }
  static double At(List<double> v, double share) {
    if (v.Count == 0) return 0;
    List<double> s = new List<double>(v); s.Sort();
    return s[Math.Min(s.Count - 1, (int)Math.Floor(share * s.Count))];
  }
  static string N(double v) { return v.ToString("0.0", CultureInfo.InvariantCulture); }

  public static void Run() {
    timeBeginPeriod(1);
    Thread ui = new Thread(delegate() {
      Dot f = new Dot();
      f.FormBorderStyle = FormBorderStyle.None;
      f.ShowInTaskbar = false;
      f.TopMost = true;
      f.StartPosition = FormStartPosition.Manual;
      f.MinimumSize = new Size(1, 1);
      f.Bounds = new Rectangle(Screen.PrimaryScreen.Bounds.Right - 2, 0, 2, 2);
      f.Opacity = 0.99;
      f.Shown += delegate { dot = f.Handle; };
      Application.Run(f);
    });
    ui.SetApartmentState(ApartmentState.STA); ui.IsBackground = true; ui.Start();
    Thread a = new Thread(Frames), b = new Thread(Timer), c = new Thread(Turns);
    a.IsBackground = b.IsBackground = c.IsBackground = true;
    a.Start(); b.Start(); c.Start();
    Console.WriteLine("ready"); Console.Out.Flush();
    string line;
    while ((line = Console.ReadLine()) != null) {
      if (line == "begin") lock (gate) { frames.Clear(); late.Clear(); card.Clear(); failed = 0; started = Now(); on = true; }
      else if (line == "end") {
        lock (gate) {
          on = false;
          double s = (Now() - started) / 1000;
          int over = 0; foreach (double g in frames) if (g > 100) over++;
          Console.WriteLine("{\"seconds\":" + N(s) + ",\"fps\":" + N(frames.Count / s) + ",\"longest\":" + N(At(frames, 1)) + ",\"p99\":" + N(At(frames, 0.99)) +
            ",\"over100\":" + over + ",\"failed\":" + failed + ",\"cardP99\":" + N(At(card, 0.99)) + ",\"cardLongest\":" + N(At(card, 1)) + ",\"timerP99\":" + N(At(late, 0.99)) + ",\"timerLongest\":" + N(At(late, 1)) + "}");
          Console.Out.Flush();
        }
      }
      else if (line == "quit") break;
    }
    stop = true;
    timeEndPeriod(1);
  }
}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, System.Drawing
[Watch]::Run()
