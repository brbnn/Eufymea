using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.NetworkInformation;
using System.Threading;
using System.Windows.Forms;

internal sealed class EufymeaTray : ApplicationContext
{
    readonly NotifyIcon icon = new NotifyIcon();
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 5000 };
    readonly ToolStripItem open, start, stop, quit;
    readonly bool test;
    Process child;
    readonly string root = AppDomain.CurrentDomain.BaseDirectory;

    EufymeaTray(bool selfTest)
    {
        test = selfTest;
        icon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        open = menu.Items.Add("Open Eufymea", null, (s,e) => Process.Start("http://127.0.0.1:4173/"));
        start = menu.Items.Add("Start", null, (s,e) => StartServer());
        stop = menu.Items.Add("Stop", null, (s,e) => StopServer());
        quit = menu.Items.Add("Quit Eufymea", null, (s,e) => { StopServer(); ExitThread(); });
        icon.ContextMenuStrip = menu;
        icon.DoubleClick += (s,e) => { if (open.Enabled) open.PerformClick(); };
        timer.Tick += (s,e) => StartServer();
        icon.Text = "Eufymea";
        icon.Visible = !test;
        StartServer();
    }

    void StartServer()
    {
        if (child != null && !child.HasExited) return;
        StopServer();
        try {
            if (!test) foreach (var endpoint in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                if (endpoint.Port == 4173 || endpoint.Port == 4174)
                    throw new InvalidOperationException("A server is already using an Eufymea port. It was left running.");
            var launch = new ProcessStartInfo("node.exe", test ? "-e \"process.stdin.resume()\"" :
                    "--import tsx apps/backend/src/server.ts --tray-owned") {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
            };
            launch.EnvironmentVariables["HOST"] = "127.0.0.1";
            launch.EnvironmentVariables["PORT"] = "4173";
            child = Process.Start(launch);
            start.Enabled = false; stop.Enabled = open.Enabled = true;
            icon.Text = "Eufymea - server started";
            timer.Start();
        } catch (Exception e) {
            if (test) throw;
            icon.Text = "Eufymea - could not start";
            icon.ShowBalloonTip(5000, "Eufymea", e.Message, ToolTipIcon.Error);
        }
    }

    void StopServer()
    {
        timer.Stop();
        if (child != null) {
            if (!child.HasExited) {
                child.StandardInput.Close();
                if (!child.WaitForExit(12000) && !child.HasExited) { child.Kill(); child.WaitForExit(); }
            }
            child.Dispose(); child = null;
        }
        open.Enabled = stop.Enabled = false; start.Enabled = true;
        icon.Text = "Eufymea - stopped";
    }

    void CheckControls()
    {
        int before = child.Id;
        child.Kill(); child.WaitForExit();
        var clock = Stopwatch.StartNew();
        while (child.Id == before && clock.ElapsedMilliseconds < 10000) { Application.DoEvents(); Thread.Sleep(50); }
        if (child.Id == before || child.HasExited) throw new Exception("Recovery failed");
        stop.PerformClick();
        if (timer.Enabled || child != null || !start.Enabled) throw new Exception("Stop failed");
        start.PerformClick();
        if (child == null || child.HasExited) throw new Exception("Start failed");
        quit.PerformClick();
        if (timer.Enabled || child != null) throw new Exception("Quit failed");
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { StopServer(); icon.Visible = false; var art = icon.Icon; icon.Dispose(); if (art != null) art.Dispose(); timer.Dispose(); menu.Dispose(); }
        base.Dispose(disposing);
    }

    [STAThread]
    static int Main(string[] args)
    {
        bool test = args.Length == 1 && args[0] == "--self-test";
        bool created;
        using (var guard = new Mutex(false, test ? @"Local\EufymeaTray-True" : @"Local\EufymeaTray-False", out created)) {
            if (!created) return test ? 1 : 0;
            try {
                using (var tray = new EufymeaTray(test)) {
                    if (test) tray.CheckControls(); else Application.Run(tray);
                }
                return 0;
            } catch (Exception e) {
                if (!test) MessageBox.Show(e.Message, "Eufymea", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }
}
