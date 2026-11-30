// DoraMonitorTray — tiny Windows tray host for the packaged DoraMonitor.exe.
//
// Double-clicking this (winexe, no console window) does one of:
//   - backend already healthy  -> just opens the dashboard and exits
//   - otherwise                -> starts DoraMonitor.exe hidden (no console
//                                 window), shows a tray icon with
//                                 打开看板 / 重启服务 / 退出, and keeps it
//                                 running in the background.
//
// Build: csc /target:winexe /win32icon:assets\doramonitor.ico trayhost.cs

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace DoraMonitorTray
{
    internal static class Program
    {
        private static NotifyIcon tray;
        private static Process child;
        private static readonly string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
        private static readonly string backend = Path.Combine(exeDir, "DoraMonitor.exe");
        private static int port = 3847;
        private static ToolStripMenuItem restartItem;
        private static WindowsFormsSynchronizationContext sync;

        private static string Url { get { return "http://127.0.0.1:" + port + "/"; } }

        // Job Object with KILL_ON_JOB_CLOSE: the backend dies with the tray
        // host even when the host is force-killed (Task Manager, `taskkill /F`).
        private static IntPtr jobHandle = IntPtr.Zero;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public IntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount, WriteOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherOperationCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private static void PutChildInKillOnCloseJob(Process p)
        {
            try
            {
                jobHandle = CreateJobObject(IntPtr.Zero, null);
                if (jobHandle == IntPtr.Zero) return;
                var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(len);
                Marshal.StructureToPtr(info, ptr, false);
                bool ok = SetInformationJobObject(jobHandle, JobObjectExtendedLimitInformation, ptr, (uint)len);
                Marshal.FreeHGlobal(ptr);
                if (ok) AssignProcessToJobObject(jobHandle, p.Handle);
            }
            catch { /* job objects unavailable — graceful Quit() still kills */ }
        }

        /** Kill leftover backends from a previously force-killed tray host. */
        private static void KillOrphans()
        {
            try
            {
                foreach (var p in Process.GetProcessesByName("DoraMonitor"))
                {
                    try
                    {
                        if (string.Equals(p.MainModule.FileName, backend, StringComparison.OrdinalIgnoreCase))
                            p.Kill();
                    }
                    catch { /* race: already exited or no access */ }
                }
            }
            catch { /* enumeration unavailable */ }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            foreach (var a in args)
            {
                if (a.StartsWith("--port=")) int.TryParse(a.Substring(7), out port);
            }

            // Single tray instance per port: a second double-click just opens
            // the dashboard (or exits when the backend is up).
            bool created;
            using (var mutex = new Mutex(true, "DoraMonitorTray-" + port, out created))
            {
                if (!created) { OpenDashboard(); return; }
            }

            if (!File.Exists(backend))
            {
                MessageBox.Show("未找到 " + backend, "DoraMonitor", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            sync = new WindowsFormsSynchronizationContext();

            if (IsHealthy())
            {
                // Something (e.g. the dev server) already serves this port.
                OpenDashboard();
                return;
            }

            KillOrphans();
            StartChild();

            Application.EnableVisualStyles();
            tray = new NotifyIcon
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
                Visible = true,
                Text = "DoraMonitor — " + Url,
            };
            tray.DoubleClick += delegate { OpenDashboard(); };

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开看板", null, delegate { OpenDashboard(); });
            restartItem = new ToolStripMenuItem("重启服务", null, delegate { RestartChild(); });
            menu.Items.Add(restartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { Quit(); });
            tray.ContextMenuStrip = menu;

            Application.ApplicationExit += delegate { KillChild(); tray.Visible = false; };

            // Wait for the backend in the background, then greet.
            ThreadPool.QueueUserWorkItem(delegate
            {
                var ok = WaitForHealth(20000);
                sync.Post(delegate
                {
                    tray.ShowBalloonTip(2500, "DoraMonitor",
                        ok ? "已在后台运行：" + Url : "服务启动中…（若长时间无响应请用「重启服务」）",
                        ok ? ToolTipIcon.Info : ToolTipIcon.Warning);
                }, null);
            });

            Application.Run(new ApplicationContext());
        }

        private static void StartChild()
        {
            var psi = new ProcessStartInfo
            {
                FileName = backend,
                WorkingDirectory = exeDir,
                UseShellExecute = false,
                CreateNoWindow = true, // console-subsystem child without a console
            };
            child = Process.Start(psi);
            if (child != null)
            {
                PutChildInKillOnCloseJob(child);
                child.EnableRaisingEvents = true;
                child.Exited += delegate
                {
                    sync.Post(delegate
                    {
                        tray.ShowBalloonTip(3000, "DoraMonitor", "后端进程已退出（可在托盘菜单重启服务）", ToolTipIcon.Warning);
                    }, null);
                };
            }
        }

        private static void RestartChild()
        {
            KillChild();
            // The port can linger in TIME_WAIT; the child retries its own bind,
            // so just start it — it exits with a clear message on EADDRINUSE.
            StartChild();
        }

        private static void KillChild()
        {
            try
            {
                if (child != null && !child.HasExited) child.Kill();
            }
            catch { /* already gone */ }
            child = null;
            if (jobHandle != IntPtr.Zero)
            {
                try { CloseHandle(jobHandle); } catch { /* ignore */ }
                jobHandle = IntPtr.Zero;
            }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static void Quit()
        {
            KillChild();
            Application.Exit();
        }

        private static void OpenDashboard()
        {
            try { Process.Start(Url); } catch { /* no default browser */ }
        }

        private static bool IsHealthy()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(Url + "api/health");
                req.Timeout = 1200;
                using (var res = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(res.GetResponseStream()))
                {
                    return sr.ReadToEnd().Contains("\"ok\":true");
                }
            }
            catch { return false; }
        }

        private static bool WaitForHealth(int timeoutMs)
        {
            var until = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < until)
            {
                if (IsHealthy()) return true;
                Thread.Sleep(400);
            }
            return IsHealthy();
        }
    }
}
