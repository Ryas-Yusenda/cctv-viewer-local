using Microsoft.Win32;
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class LocalCctvTray : ApplicationContext
{
    private const int Port = 8000;
    private const string AppName = "Local CCTV";
    private const string MutexName = "Local\\LocalCctvTray-SingleInstance";
    private const string QuitEventName = "Local\\LocalCctvTray-Quit";
    private const string OpenEventName = "Local\\LocalCctvTray-Open";
    private readonly string appDirectory;
    private readonly string backendDirectory;
    private readonly string nodePath;
    private readonly string dataDirectory;
    private readonly string logPath;
    private readonly string pidPath;
    private readonly string appUrl = "http://127.0.0.1:8000";
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem startItem;
    private readonly ToolStripMenuItem stopItem;
    private readonly ToolStripMenuItem autostartItem;
    private readonly Control dispatcher = new Control();
    private Process backend;
    private bool busy;
    private bool exiting;
    private bool disposed;
    private readonly bool openBrowserOnLaunch;
    private readonly EventWaitHandle quitSignal;
    private readonly EventWaitHandle openSignal;
    private readonly System.Windows.Forms.Timer quitTimer;

    private LocalCctvTray(bool openBrowserOnLaunch, EventWaitHandle quitSignal, EventWaitHandle openSignal)
    {
        this.openBrowserOnLaunch = openBrowserOnLaunch;
        this.quitSignal = quitSignal;
        this.openSignal = openSignal;
        appDirectory = AppDomain.CurrentDomain.BaseDirectory;
        backendDirectory = Path.Combine(appDirectory, "backend");
        nodePath = Path.Combine(appDirectory, "node-runtime", "node.exe");
        dataDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "Local CCTV",
            "data");
        logPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "Local CCTV",
            "logs",
            "backend.log");
        pidPath = Path.Combine(dataDirectory, "backend.pid");

        dispatcher.CreateControl();
        startItem = new ToolStripMenuItem("Start Local CCTV", null, async delegate { await StartBackend(); });
        stopItem = new ToolStripMenuItem("Stop Local CCTV", null, async delegate { await StopBackend(); });
        autostartItem = new ToolStripMenuItem("Autostart", null, ToggleAutostart);

        ContextMenuStrip menu = new ContextMenuStrip();
        menu.Items.Add(autostartItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(startItem);
        menu.Items.Add(stopItem);
        menu.Items.Add(new ToolStripMenuItem("Open Local CCTV", null, async delegate { await OpenDashboard(); }));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Show Logs", null, ShowLogs));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Exit", null, async delegate { await ExitApplication(); }));

        Icon icon = LoadTrayIcon();
        tray = new NotifyIcon
        {
            Icon = icon,
            Text = "Local CCTV",
            ContextMenuStrip = menu,
            Visible = true
        };
        tray.DoubleClick += async delegate
        {
            await OpenDashboard();
        };
        menu.Opening += delegate { RefreshMenu(); };
        quitTimer = new System.Windows.Forms.Timer { Interval = 500 };
        quitTimer.Tick += async delegate
        {
            if (quitSignal.WaitOne(0))
            {
                await ExitApplication();
                return;
            }
            if (openSignal.WaitOne(0)) await OpenDashboard();
        };
        quitTimer.Start();
        RefreshMenu();
    }

    [STAThread]
    private static void Main(string[] args)
    {
        if (Array.IndexOf(args, "--quit") >= 0)
        {
            if (!SignalQuitAndWait()) Environment.ExitCode = 1;
            return;
        }
        if (Array.IndexOf(args, "--uninstall") >= 0)
        {
            if (!SignalQuitAndWait() || !StopOrphanedBackend() || !RemoveAutostartValue())
                Environment.ExitCode = 1;
            return;
        }
        bool created;
        using (System.Threading.Mutex mutex = new System.Threading.Mutex(true, MutexName, out created))
        {
            if (!created)
            {
                if (Array.IndexOf(args, "--hidden") < 0)
                {
                    try
                    {
                        using (EventWaitHandle openSignal = EventWaitHandle.OpenExisting(OpenEventName))
                        {
                            openSignal.Set();
                        }
                    }
                    catch (WaitHandleCannotBeOpenedException) { }
                }
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (EventWaitHandle quitSignal = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEventName))
            using (EventWaitHandle openSignal = new EventWaitHandle(false, EventResetMode.AutoReset, OpenEventName))
            {
                LocalCctvTray context = new LocalCctvTray(Array.IndexOf(args, "--hidden") < 0, quitSignal, openSignal);
                Application.Run(context);
            }
        }
    }

    private static bool SignalQuitAndWait()
    {
        try
        {
            using (EventWaitHandle quitSignal = EventWaitHandle.OpenExisting(QuitEventName))
            {
                quitSignal.Set();
            }
        }
        catch (WaitHandleCannotBeOpenedException)
        {
            return true;
        }

        try
        {
            using (System.Threading.Mutex mutex = System.Threading.Mutex.OpenExisting(MutexName))
            {
                if (!mutex.WaitOne(TimeSpan.FromSeconds(20)))
                {
                    MessageBox.Show(
                        "Local CCTV did not stop before uninstall. Close the app from its tray menu and try again.",
                        AppName,
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                    return false;
                }
                mutex.ReleaseMutex();
            }
            return true;
        }
        catch (AbandonedMutexException) { return true; }
        catch (WaitHandleCannotBeOpenedException) { return true; }
    }

    private static bool RemoveAutostartValue()
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (key != null) key.DeleteValue(AppName, false);
            }
            return true;
        }
        catch (UnauthorizedAccessException error)
        {
            MessageBox.Show(error.Message, "Local CCTV", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }
        catch (System.Security.SecurityException error)
        {
            MessageBox.Show(error.Message, "Local CCTV", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }
        catch (IOException error)
        {
            MessageBox.Show(error.Message, "Local CCTV", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }
    }

    private static bool StopOrphanedBackend()
    {
        string appDirectory = AppDomain.CurrentDomain.BaseDirectory;
        string backendDirectory = Path.Combine(appDirectory, "backend");
        string nodePath = Path.Combine(appDirectory, "node-runtime", "node.exe");
        string dataDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "Local CCTV",
            "data");
        string pidPath = Path.Combine(dataDirectory, "backend.pid");
        int processId;
        try
        {
            if (!Int32.TryParse(File.ReadAllText(pidPath).Trim(), out processId))
            {
                MessageBox.Show("The saved backend process ID is invalid. The process was not stopped.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
        }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
        catch (IOException error)
        {
            MessageBox.Show(error.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }
        catch (UnauthorizedAccessException error)
        {
            MessageBox.Show(error.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }

        Process process;
        try { process = Process.GetProcessById(processId); }
        catch (ArgumentException) { return true; }
        using (process)
        {
            if (process.HasExited) return true;
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT ExecutablePath, CommandLine FROM Win32_Process WHERE ProcessId = " + processId))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    bool verified = false;
                    foreach (ManagementObject item in results)
                    {
                        string executable = Convert.ToString(item["ExecutablePath"]);
                        string commandLine = Convert.ToString(item["CommandLine"]);
                        verified = String.Equals(executable, nodePath, StringComparison.OrdinalIgnoreCase)
                            && !String.IsNullOrEmpty(commandLine)
                            && commandLine.IndexOf(Path.Combine(backendDirectory, "src", "server.js"), StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                    if (!verified)
                    {
                        MessageBox.Show("The backend process could not be verified as Local CCTV. It was not stopped.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                        return false;
                    }
                }
            }
            catch (ManagementException error)
            {
                MessageBox.Show("Windows could not verify the backend process." + Environment.NewLine + error.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + Port + "/api/internal/shutdown");
                request.Method = "POST";
                request.Timeout = 2500;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse()) { }
            }
            catch (WebException) { }

            if (process.WaitForExit(10000)) return true;
            MessageBox.Show("The Local CCTV backend did not stop safely. It was not force-terminated.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }
    }

    protected override void ExitThreadCore()
    {
        disposed = true;
        tray.Visible = false;
        tray.Dispose();
        quitTimer.Stop();
        quitTimer.Dispose();
        dispatcher.Dispose();
        if (backend != null) backend.Dispose();
        base.ExitThreadCore();
    }

    private static Icon LoadTrayIcon()
    {
        string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "icon.ico");
        if (File.Exists(path)) return new Icon(path);
        return SystemIcons.Application;
    }

    private void RefreshMenu()
    {
        bool running = backend != null && !backend.HasExited;
        startItem.Enabled = !busy && !running;
        stopItem.Enabled = !busy && running;
        autostartItem.Checked = IsAutostartEnabled();
        tray.Text = running ? "Local CCTV is running" : "Local CCTV is stopped";
    }

    private static bool IsAutostartEnabled()
    {
        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
        {
            return key != null && key.GetValue(AppName) != null;
        }
    }

    private void ToggleAutostart(object sender, EventArgs e)
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
            {
                if (autostartItem.Checked)
                {
                    key.SetValue(AppName, "\"" + Application.ExecutablePath + "\" --hidden");
                }
                else
                {
                    key.DeleteValue(AppName, false);
                }
            }
            RefreshMenu();
        }
        catch (UnauthorizedAccessException error) { ShowError("Could not update the Windows startup setting.", error); }
        catch (IOException error) { ShowError("Could not update the Windows startup setting.", error); }
        catch (System.Security.SecurityException error) { ShowError("Could not update the Windows startup setting.", error); }
    }

    private async Task<bool> EnsureBackend()
    {
        try
        {
            if (backend != null && !backend.HasExited)
            {
                bool healthy = await Task.Run(() => IsHealthyAndOwned(backend.Id));
                if (healthy) return true;
                ShowError("Local CCTV is not ready.", new InvalidOperationException("Check Show Logs and verify ports 8000, 8888, 8889, 9997, and UDP 8189."));
                return false;
            }
            return await StartBackend();
        }
        catch (InvalidOperationException error) { ShowError("Local CCTV is not ready.", error); }
        catch (IOException error) { ShowError("Local CCTV is not ready.", error); }
        catch (UnauthorizedAccessException error) { ShowError("Local CCTV is not ready.", error); }
        return false;
    }

    private async Task OpenDashboard()
    {
        if (!await EnsureBackend()) return;
        try
        {
            OpenChrome();
        }
        catch (FileNotFoundException error)
        {
            ShowError("Could not open Google Chrome.", error);
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            ShowError("Could not open Google Chrome.", error);
        }
    }

    private async Task<bool> StartBackend()
    {
        if (busy) return false;
        if (backend != null && !backend.HasExited) return true;
        if (backend != null)
        {
            backend.Dispose();
            backend = null;
        }
        busy = true;
        RefreshMenu();
        try
        {
            Directory.CreateDirectory(dataDirectory);
            Directory.CreateDirectory(Path.GetDirectoryName(logPath));
            AppendLog("Starting Local CCTV.");
            if (!File.Exists(nodePath)) throw new FileNotFoundException("The bundled Node.js runtime is missing.", nodePath);
            if (!File.Exists(Path.Combine(backendDirectory, "src", "server.js")))
                throw new FileNotFoundException("The Local CCTV backend is missing.", backendDirectory);
            if (!File.Exists(Path.Combine(appDirectory, "mediamtx", "mediamtx.exe")))
                throw new FileNotFoundException("MediaMTX is missing. Reinstall Local CCTV.");

            backend = FindExistingBackend();
            if (backend == null)
            {
                ProcessStartInfo startInfo = new ProcessStartInfo
                {
                    FileName = nodePath,
                    Arguments = "\"" + Path.Combine(backendDirectory, "src", "server.js") + "\"",
                    WorkingDirectory = backendDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                startInfo.EnvironmentVariables["PORT"] = Port.ToString();
                startInfo.EnvironmentVariables["DATA_DIR"] = dataDirectory;
                startInfo.EnvironmentVariables["DATABASE_PATH"] = Path.Combine(dataDirectory, "cameras.sqlite");
                startInfo.EnvironmentVariables["MEDIAMTX_CONFIG"] = Path.Combine(dataDirectory, "mediamtx.yml");
                startInfo.EnvironmentVariables["MEDIAMTX_PATH"] = Path.Combine(appDirectory, "mediamtx", "mediamtx.exe");
                Process child = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
                child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs)
                {
                    if (eventArgs.Data != null) AppendLog(eventArgs.Data);
                };
                child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs)
                {
                    if (eventArgs.Data != null) AppendLog(eventArgs.Data);
                };
                child.Exited += delegate
                {
                    if (!dispatcher.IsDisposed && dispatcher.IsHandleCreated) dispatcher.BeginInvoke((Action)delegate
                    {
                        AppendLog("Local CCTV backend stopped.");
                        RefreshMenu();
                    });
                };
                if (!child.Start())
                {
                    child.Dispose();
                    throw new InvalidOperationException("The Local CCTV backend could not be started.");
                }
                backend = child;
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
            }
            else
            {
                backend.EnableRaisingEvents = true;
                backend.Exited += delegate
                {
                    if (!dispatcher.IsDisposed && dispatcher.IsHandleCreated) dispatcher.BeginInvoke((Action)delegate
                    {
                        AppendLog("Local CCTV backend stopped.");
                        RefreshMenu();
                    });
                };
            }
            RefreshMenu();

            bool healthy = false;
            for (int attempt = 0; attempt < 70; attempt++)
            {
                if (backend.HasExited) throw new InvalidOperationException("The Local CCTV backend stopped during startup. Check Show Logs.");
                if (await Task.Run(() => IsHealthyAndOwned(backend.Id)))
                {
                    healthy = true;
                    break;
                }
                await Task.Delay(500);
            }
            if (!healthy) throw new TimeoutException("Local CCTV did not become ready. Check Show Logs and verify ports 8000, 8888, 8889, 9997, and UDP 8189.");
            AppendLog("Local CCTV is ready.");
            RefreshMenu();
            if (openBrowserOnLaunch)
            {
                try { OpenChrome(); }
                catch (Exception error) { ShowError("Could not open Google Chrome.", error); }
            }
            return true;
        }
        catch (IOException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (UnauthorizedAccessException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (System.Security.SecurityException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (InvalidOperationException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (ArgumentException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (TimeoutException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (ManagementException error) { ShowError("Local CCTV could not be started.", error); return false; }
        catch (System.ComponentModel.Win32Exception error) { ShowError("Local CCTV could not be started.", error); return false; }
        finally
        {
            busy = false;
            RefreshMenu();
        }
    }

    private Process FindExistingBackend()
    {
        try
        {
            int processId;
            if (!Int32.TryParse(File.ReadAllText(pidPath).Trim(), out processId)) return null;
            Process process = Process.GetProcessById(processId);
            if (IsOwnedBackend(processId)) return process;
            process.Dispose();
        }
        catch (FileNotFoundException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (UnauthorizedAccessException error)
        {
            throw new InvalidOperationException("Windows could not read the Local CCTV process ID.", error);
        }
        return null;
    }

    private bool IsHealthyAndOwned(int processId)
    {
        if (!IsOwnedBackend(processId)) return false;
        try
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(appUrl + "/api/health");
            request.Timeout = 1200;
            request.ReadWriteTimeout = 1200;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            using (StreamReader reader = new StreamReader(response.GetResponseStream()))
            {
                string body = reader.ReadToEnd();
                return response.StatusCode == HttpStatusCode.OK
                    && Regex.IsMatch(body, "\"status\"\\s*:\\s*\"ok\"");
            }
        }
        catch (WebException) { return false; }
        catch (IOException) { return false; }
    }

    private bool IsOwnedBackend(int processId)
    {
        string savedProcessId;
        try
        {
            savedProcessId = File.ReadAllText(pidPath).Trim();
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException error)
        {
            throw new InvalidOperationException("Windows could not verify the Local CCTV process ID.", error);
        }
        if (savedProcessId != processId.ToString()) return false;

        try
        {
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ExecutablePath, CommandLine FROM Win32_Process WHERE ProcessId = " + processId))
            using (ManagementObjectCollection results = searcher.Get())
            {
                foreach (ManagementObject item in results)
                {
                    string executable = Convert.ToString(item["ExecutablePath"]);
                    string commandLine = Convert.ToString(item["CommandLine"]);
                    return String.Equals(executable, nodePath, StringComparison.OrdinalIgnoreCase)
                        && !String.IsNullOrEmpty(commandLine)
                        && commandLine.IndexOf(Path.Combine(backendDirectory, "src", "server.js"), StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
        }
        catch (ManagementException error)
        {
            throw new InvalidOperationException("Windows could not verify the Local CCTV backend process.", error);
        }
        return false;
    }

    private async Task StopBackend()
    {
        if (busy || backend == null || backend.HasExited) return;
        busy = true;
        RefreshMenu();
        try
        {
            int processId = backend.Id;
            if (!IsOwnedBackend(processId))
                throw new InvalidOperationException("The backend process could not be verified as Local CCTV. It was not stopped.");

            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(appUrl + "/api/internal/shutdown");
                request.Method = "POST";
                request.Timeout = 2500;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse()) { }
            }
            catch (WebException) { }

            bool stopped = await Task.Run(() => backend.WaitForExit(10000));
            if (!stopped) throw new TimeoutException("Local CCTV did not stop safely. The process was not force-terminated.");
            AppendLog("Local CCTV stopped.");
        }
        catch (InvalidOperationException error) { ShowError("Local CCTV could not be stopped.", error); }
        catch (IOException error) { ShowError("Local CCTV could not be stopped.", error); }
        catch (UnauthorizedAccessException error) { ShowError("Local CCTV could not be stopped.", error); }
        catch (TimeoutException error) { ShowError("Local CCTV could not be stopped.", error); }
        finally
        {
            busy = false;
            RefreshMenu();
        }
    }

    private void OpenChrome()
    {
        string chromePath = FindChrome();
        if (String.IsNullOrEmpty(chromePath))
            throw new FileNotFoundException("Google Chrome was not found. Install Chrome, then choose Open Local CCTV again.");
        Process.Start(new ProcessStartInfo
        {
            FileName = chromePath,
            Arguments = appUrl,
            UseShellExecute = false
        });
    }

    private static string FindChrome()
    {
        string[] registryPaths =
        {
            @"Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"
        };
        RegistryView[] views = { RegistryView.Registry64, RegistryView.Registry32 };
        foreach (RegistryView view in views)
        {
            try
            {
                using (RegistryKey root = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                using (RegistryKey key = root.OpenSubKey(registryPaths[0]))
                {
                    string value = key == null ? null : key.GetValue(null) as string;
                    if (!String.IsNullOrEmpty(value) && File.Exists(value)) return value;
                }
            }
            catch (UnauthorizedAccessException) { }
            catch (System.Security.SecurityException) { }
            catch (IOException) { }
        }

        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string[] candidates =
        {
            Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe")
        };
        foreach (string candidate in candidates)
        {
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private void ShowLogs(object sender, EventArgs e)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(logPath));
            if (!File.Exists(logPath)) File.WriteAllText(logPath, "Local CCTV log\r\n");
            Process.Start(new ProcessStartInfo { FileName = "notepad.exe", Arguments = "\"" + logPath + "\"", UseShellExecute = false });
        }
        catch (IOException error) { ShowError("Could not open the Local CCTV log.", error); }
        catch (UnauthorizedAccessException error) { ShowError("Could not open the Local CCTV log.", error); }
        catch (System.ComponentModel.Win32Exception error) { ShowError("Could not open the Local CCTV log.", error); }
    }

    private void AppendLog(string message)
    {
        try
        {
            lock (logPath)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(logPath));
                File.AppendAllText(logPath, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch (IOException error)
        {
            if (tray != null && !disposed && dispatcher.IsHandleCreated && !dispatcher.IsDisposed)
            {
                dispatcher.BeginInvoke((Action)delegate
                {
                    tray.ShowBalloonTip(5000, AppName, "Could not write the log: " + error.Message, ToolTipIcon.Error);
                });
            }
        }
    }

    private void ShowError(string title, Exception error)
    {
        MessageBox.Show(title + Environment.NewLine + Environment.NewLine + error.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    private async Task ExitApplication()
    {
        if (exiting) return;
        if (backend != null && !backend.HasExited)
        {
            await StopBackend();
            if (!backend.HasExited) return;
        }
        exiting = true;
        ExitThread();
    }
}
