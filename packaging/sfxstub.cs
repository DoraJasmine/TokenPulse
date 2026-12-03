// DoraMonitor single-file self-extracting stub (Windows).
//
// One distributable file: this tiny GUI-subsystem stub + the packaged
// DoraMonitor.exe appended after it (see scripts/dist.js for the layout):
//
//   [sfx stub][payload: pkg-built DoraMonitor.exe][4-byte payload length][marker]
//
//   - double-click (no args): extract backend to %LocalAppData%\DoraMonitor
//     (cached per version), start it HIDDEN, show a tray icon
//     (打开看板/重启服务/退出 + balloon), keep it alive via a kill-on-close
//     Job Object, clean orphans from a previously killed session.
//   - args (e.g. `DoraMonitor.exe status --range today`): extract, allocate a
//     console, run the backend attached to it and stream its output as UTF-8
//     (WriteConsoleW, no codepage issues), propagate the exit code.
//
// Build: csc /target:winexe /win32icon:assets\doramonitor.ico sfxstub.cs

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace DoraMonitorSfx
{
    internal static class Program
    {
        private const string Marker = "DMPKG-END-9f3a1c";
        private const int MarkerLen = 16; // Marker padded/truncated to 16 bytes
        private static readonly byte[] MarkerBytes = Encoding.ASCII.GetBytes(Marker.PadRight(MarkerLen, '.').Substring(0, MarkerLen));

        private static int port = 3847;
        private static string Url { get { return "http://127.0.0.1:" + port + "/"; } }

        private static readonly string cacheDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DoraMonitor", "bin");
        private static string backendPath;

        private static Mutex singleton;
        private static EventWaitHandle showEvent;
        private static NotifyIcon tray;
        private static Process child;
        private static IntPtr jobHandle = IntPtr.Zero;
        private static WindowsFormsSynchronizationContext sync;

        [STAThread]
        private static int Main(string[] args)
        {
            foreach (var a in args)
            {
                if (a.StartsWith("--port=")) int.TryParse(a.Substring(7), out port);
            }

            string version;
            byte[] payload;
            if (!TryReadSelf(out payload, out version))
            {
                MessageBox.Show("单文件载荷损坏，请重新构建或下载。", "DoraMonitor",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            backendPath = Path.Combine(cacheDir, "DoraMonitor.exe");
            try { ExtractBackend(payload, version); }
            catch (Exception ex)
            {
                MessageBox.Show("解包失败：" + ex.Message, "DoraMonitor",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            if (args.Length > 0) return RunCli(args);
            return RunTray();
        }

        // ------------------------------------------------------------ payload

        private static bool TryReadSelf(out byte[] payload, out string version)
        {
            payload = null;
            version = null;
            try
            {
                var self = System.Reflection.Assembly.GetExecutingAssembly().Location;
                long size = new FileInfo(self).Length;
                // tail = [4-byte payload length][16-byte marker]
                if (size < MarkerLen + 4 + 1024) return false;
                using (var fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    fs.Seek(-(MarkerLen + 4), SeekOrigin.End);
                    var tail = new byte[MarkerLen + 4];
                    ReadFully(fs, tail, 0, tail.Length);
                    for (int i = 0; i < MarkerLen; i++)
                        if (tail[4 + i] != MarkerBytes[i]) return false;
                    int len = BitConverter.ToInt32(tail, 0);
                    if (len <= 0 || len > size - MarkerLen - 4) return false;
                    long payloadStart = size - MarkerLen - 4 - len;
                    // Layout: [stub][4-byte version length + version utf8][payload][tail]
                    fs.Seek(payloadStart, SeekOrigin.Begin);
                    var head = new byte[4];
                    ReadFully(fs, head, 0, 4);
                    int vlen = BitConverter.ToInt32(head, 0);
                    if (vlen < 0 || vlen > 256 || 4 + vlen > len) return false;
                    var vbytes = new byte[vlen];
                    ReadFully(fs, vbytes, 0, vlen);
                    version = Encoding.UTF8.GetString(vbytes);
                    payload = new byte[len - 4 - vlen];
                    ReadFully(fs, payload, 0, payload.Length);
                    return payload.Length > 0;
                }
            }
            catch { return false; }
        }

        private static void ReadFully(Stream s, byte[] buf, int off, int count)
        {
            while (count > 0)
            {
                int n = s.Read(buf, off, count);
                if (n <= 0) throw new EndOfStreamException();
                off += n;
                count -= n;
            }
        }

        /** Extract the embedded backend when missing or version-mismatched. */
        private static void ExtractBackend(byte[] payload, string version)
        {
            Directory.CreateDirectory(cacheDir);
            string marker = Path.Combine(cacheDir, "version.txt");
            bool fresh = File.Exists(backendPath) && File.Exists(marker)
                && File.ReadAllText(marker).Trim() == version;
            if (fresh) return;

            // Replace: kill any running backend from the old copy first.
            KillMatchingBackend();

            string tmp = backendPath + ".tmp";
            File.WriteAllBytes(tmp, payload);
            if (File.Exists(backendPath)) File.Delete(backendPath);
            File.Move(tmp, backendPath);
            File.WriteAllText(marker, version);
        }

        // ------------------------------------------------------------ tray mode

        private static int RunTray()
        {
            // Keep the mutex alive for the whole process: disposing it right away
            // (as before) made the "already running" check useless.
            bool created;
            singleton = new Mutex(true, "DoraMonitorTray-" + port, out created);
            if (!created)
            {
                // A tray is already running: ask it to show a notice. Opening the
                // browser here would pop Edge's "elevated instance" prompt whenever
                // an elevated Edge window exists.
                try { EventWaitHandle.OpenExisting("DoraMonitorShow-" + port).Set(); }
                catch { /* the running tray is gone; nothing to show */ }
                return 0;
            }

            if (IsHealthy())
            {
                // Something already serves this port (dev server, another copy).
                OpenDashboard();
                return 0;
            }

            KillMatchingBackend();
            StartChild(null);

            Application.EnableVisualStyles();
            sync = new WindowsFormsSynchronizationContext();
            tray = new NotifyIcon
            {
                Icon = Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location),
                Visible = true,
                Text = "DoraMonitor — " + Url,
            };
            tray.DoubleClick += delegate { OpenDashboard(); };

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开看板", null, delegate { OpenDashboard(); });
            menu.Items.Add("重启服务", null, delegate { RestartChild(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { Quit(); });
            tray.ContextMenuStrip = menu;

            Application.ApplicationExit += delegate { KillChild(); tray.Visible = false; };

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

            // Second launches signal this event (see above) instead of opening a browser.
            showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "DoraMonitorShow-" + port);
            ThreadPool.QueueUserWorkItem(delegate
            {
                while (showEvent.WaitOne())
                {
                    sync.Post(delegate
                    {
                        tray.ShowBalloonTip(2500, "DoraMonitor",
                            "DoraMonitor 已在后台运行。双击托盘图标可打开看板。",
                            ToolTipIcon.Info);
                    }, null);
                }
            });

            Application.Run(new ApplicationContext());
            return 0;
        }

        // ------------------------------------------------------------ cli mode

        private static int RunCli(string[] args)
        {
            AllocConsole();
            IntPtr con = GetStdHandle(-11); // STD_OUTPUT_HANDLE

            var psi = new ProcessStartInfo
            {
                FileName = backendPath,
                WorkingDirectory = cacheDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            foreach (var a in args) psi.Arguments += (psi.Arguments.Length > 0 ? " " : "") + Quote(a);

            using (var proc = Process.Start(psi))
            {
                PutInKillOnCloseJob(proc);
                var decoder = Encoding.UTF8.GetDecoder();
                Pump(proc.StandardOutput.BaseStream, con, decoder);
                Pump(proc.StandardError.BaseStream, con, decoder);
                proc.WaitForExit();
                return proc.ExitCode;
            }
        }

        private static string Quote(string a)
        {
            return a.IndexOfAny(new[] { ' ', '\t' }) >= 0 ? "\"" + a + "\"" : a;
        }

        private static void Pump(Stream s, IntPtr con, Decoder decoder)
        {
            var buf = new byte[4096];
            var chars = new char[4096];
            int n;
            while ((n = s.Read(buf, 0, buf.Length)) > 0)
            {
                int total = decoder.GetChars(buf, 0, n, chars, 0);
                int written;
                if (total > 0) WriteConsoleW(con, chars, total, out written, IntPtr.Zero);
            }
        }

        // ------------------------------------------------------------ backend mgmt

        private static void StartChild(string extraArgs)
        {
            var psi = new ProcessStartInfo
            {
                FileName = backendPath,
                WorkingDirectory = cacheDir,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            if (!string.IsNullOrEmpty(extraArgs)) psi.Arguments = extraArgs;
            child = Process.Start(psi);
            if (child != null)
            {
                PutInKillOnCloseJob(child);
                child.EnableRaisingEvents = true;
                child.Exited += delegate
                {
                    if (sync == null || tray == null) return;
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
            StartChild(null);
        }

        private static void KillChild()
        {
            try { if (child != null && !child.HasExited) child.Kill(); } catch { /* gone */ }
            child = null;
            CloseJob();
        }

        private static void Quit()
        {
            KillChild();
            Application.Exit();
        }

        private static void KillMatchingBackend()
        {
            try
            {
                foreach (var p in Process.GetProcessesByName("DoraMonitor"))
                {
                    try
                    {
                        if (string.Equals(p.MainModule.FileName, backendPath, StringComparison.OrdinalIgnoreCase))
                            p.Kill();
                    }
                    catch { /* race: exited already */ }
                }
            }
            catch { /* enumeration unavailable */ }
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

        // ------------------------------------------------------------ win32

        // Job Object with KILL_ON_JOB_CLOSE: the backend dies with the stub
        // even when the stub is force-killed (Task Manager, taskkill /F).
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AllocConsole();
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool WriteConsoleW(IntPtr hConsoleOutput, char[] lpBuffer, int nNumberOfCharsToWrite, out int lpNumberOfCharsWritten, IntPtr lpReserved);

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

        private static void PutInKillOnCloseJob(Process p)
        {
            try
            {
                CloseJob();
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
            catch { /* graceful kill paths still work */ }
        }

        private static void CloseJob()
        {
            if (jobHandle == IntPtr.Zero) return;
            try { CloseHandle(jobHandle); } catch { /* ignore */ }
            jobHandle = IntPtr.Zero;
        }
    }
}
