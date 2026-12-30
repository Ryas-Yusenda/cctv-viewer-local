#![windows_subsystem = "windows"]

use muda::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use std::{
    env,
    ffi::OsString,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::{
    Foundation::{BOOL, HANDLE, HWND},
    System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, OpenMutexW, ReleaseMutex, WaitForSingleObject,
        INFINITE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};
use winit::{
    application::ApplicationHandler,
    event::WindowEvent,
    event_loop::{ActiveEventLoop, EventLoop},
};
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE},
    RegKey,
};

const APP_NAME: &str = "Local CCTV";
const PORT: u16 = 8000;
const MUTEX_NAME: &str = "Local\\LocalCctvTray-SingleInstance";
const QUIT_EVENT_NAME: &str = "Local\\LocalCctvTray-Quit";
const OPEN_EVENT_NAME: &str = "Local\\LocalCctvTray-Open";

#[derive(Debug)]
enum UserEvent {
    Menu(MenuEvent),
    Tray(TrayIconEvent),
}

#[derive(Clone)]
struct Paths {
    app: PathBuf,
    backend: PathBuf,
    mediamtx: PathBuf,
    data: PathBuf,
    log: PathBuf,
    pid: PathBuf,
}

impl Paths {
    fn detect() -> Self {
        let app = env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        let roaming = env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| app.join("data"));
        let root = roaming.join(APP_NAME);
        let data = root.join("data");
        let log = root.join("logs").join("backend.log");
        Self {
            backend: app.join("backend").join("local-cctv-backend.exe"),
            mediamtx: app.join("mediamtx").join("mediamtx.exe"),
            pid: data.join("backend.pid"),
            app,
            data,
            log,
        }
    }
}

struct AppState {
    paths: Paths,
    child: Option<Child>,
    busy: bool,
    exiting: bool,
    open_browser_on_launch: bool,
}

struct TrayApp {
    state: Arc<Mutex<AppState>>,
    _tray: Option<TrayIcon>,
    autostart: CheckMenuItem,
    start: MenuItem,
    stop: MenuItem,
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn create_named_mutex() -> Option<HANDLE> {
    unsafe {
        let name = to_wide(MUTEX_NAME);
        let handle = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        if handle.is_null() {
            None
        } else {
            handle
        }
    }
}

fn open_named_event(name: &str) -> Option<HANDLE> {
    unsafe {
        let name = to_wide(name);
        let handle = OpenEventW(0x0002, 0, name.as_ptr());
        if handle.is_null() {
            None
        } else {
            Some(handle)
        }
    }
}

fn create_named_event(name: &str) -> Option<HANDLE> {
    unsafe {
        let name = to_wide(name);
        let handle = CreateEventW(std::ptr::null(), 0, 0, name.as_ptr());
        if handle.is_null() {
            None
        } else {
            Some(handle)
        }
    }
}

fn set_event(handle: HANDLE) -> bool {
    unsafe { windows_sys::Win32::System::Threading::SetEvent(handle) != 0 }
}

fn show_error(title: &str, message: &str) {
    unsafe {
        let title = to_wide(title);
        let message = to_wide(message);
        MessageBoxW(
            HWND::default(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn append_log(paths: &Paths, message: &str) {
    let _ = fs::create_dir_all(paths.log.parent().unwrap_or(Path::new(".")));
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&paths.log)
    {
        let now = chrono_now();
        let _ = writeln!(file, "[{}] {}", now, message);
    }
}

fn chrono_now() -> String {
    let now = std::time::SystemTime::now();
    format!(
        "{:?}",
        now.duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    )
}

fn is_autostart_enabled() -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key =
        hkcu.open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Run", KEY_READ);
    match key {
        Ok(key) => key.get_value::<OsString, _>(APP_NAME).is_ok(),
        Err(_) => false,
    }
}

fn set_autostart(enabled: bool) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .map_err(|e| e.to_string())?;
    if enabled {
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        key.set_value(APP_NAME, &format!("\"{}\" --hidden", exe.display()))
            .map_err(|e| e.to_string())?;
    } else {
        key.delete_value(APP_NAME).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn health_ok() -> bool {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(1200))
        .build()
        .ok()
        .and_then(|client| {
            client
                .get(format!("http://127.0.0.1:{PORT}/api/health"))
                .send()
                .ok()
        })
        .and_then(|response| response.text().ok())
        .is_some_and(|body| {
            body.contains("\"status\":\"ok\"") || body.contains("\"status\": \"ok\"")
        })
}

fn saved_pid(paths: &Paths) -> Option<u32> {
    fs::read_to_string(&paths.pid).ok()?.trim().parse().ok()
}

fn verify_backend_pid(paths: &Paths) -> bool {
    let Some(pid) = saved_pid(paths) else {
        return false;
    };
    let Some(exe) = env::current_exe().ok() else {
        return false;
    };
    let _ = exe;
    unsafe {
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size) != 0;
        windows_sys::Win32::Foundation::CloseHandle(handle);
        if !ok {
            return false;
        }
        let actual = OsString::from_wide(&buffer[..size as usize]);
        actual == OsString::from(paths.backend.as_os_str())
    }
}

fn find_chrome() -> Option<PathBuf> {
    let hkcu = RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    for view in [
        winreg::enums::KEY_WOW64_64KEY,
        winreg::enums::KEY_WOW64_32KEY,
    ] {
        if let Ok(root) = hkcu.open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
            view,
        ) {
            if let Ok(value) = root.get_value::<String, _>("") {
                let path = PathBuf::from(value);
                if path.exists() {
                    return Some(path);
                }
            }
        }
    }
    let mut candidates = vec![];
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        );
    }
    if let Some(pf) = env::var_os("ProgramFiles") {
        candidates.push(
            PathBuf::from(pf)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        );
    }
    if let Some(pf) = env::var_os("ProgramFiles(x86)") {
        candidates.push(
            PathBuf::from(pf)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        );
    }
    candidates.into_iter().find(|p| p.exists())
}

fn open_dashboard() {
    if !health_ok() {
        show_error(
            "Local CCTV is not ready",
            "Start Local CCTV first or check Show Logs.",
        );
        return;
    }
    match find_chrome() {
        Some(chrome) => {
            let _ = Command::new(chrome)
                .arg(format!("http://127.0.0.1:{PORT}"))
                .spawn();
        }
        None => show_error(
            "Could not open Google Chrome",
            "Google Chrome was not found.",
        ),
    }
}

fn start_backend(state: Arc<Mutex<AppState>>) {
    let result = (|| -> Result<(), String> {
        let paths = {
            let mut state = state
                .lock()
                .map_err(|_| "Tray state is unavailable.".to_string())?;
            if state.busy {
                return Err("Local CCTV is already changing state.".to_string());
            }
            if state
                .child
                .as_ref()
                .is_some_and(|child| child.try_wait().ok().flatten().is_none())
            {
                if health_ok() {
                    return Ok(());
                }
            }
            if verify_backend_pid(&state.paths) && health_ok() {
                return Ok(());
            }
            state.busy = true;
            state.paths.clone()
        };
        fs::create_dir_all(&paths.data).map_err(|e| e.to_string())?;
        append_log(&paths, "Starting Local CCTV.");
        if !paths.backend.exists() {
            return Err(format!("Backend is missing: {}", paths.backend.display()));
        }
        if !paths.mediamtx.exists() {
            return Err("MediaMTX is missing. Reinstall Local CCTV.".to_string());
        }

        let mut command = Command::new(&paths.backend);
        command
            .current_dir(&paths.app)
            .env("APP_ROOT", &paths.app)
            .env("PORT", PORT.to_string())
            .env("DATA_DIR", &paths.data)
            .env("DATABASE_PATH", paths.data.join("cameras.sqlite"))
            .env("MEDIAMTX_CONFIG", paths.data.join("mediamtx.yml"))
            .env("MEDIAMTX_PATH", &paths.mediamtx)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = command
            .spawn()
            .map_err(|e| format!("Could not start the backend: {e}"))?;
        let pid = child.id();

        {
            let mut state = state
                .lock()
                .map_err(|_| "Tray state is unavailable.".to_string())?;
            state.child = Some(child);
            state.busy = false;
        }

        let deadline = Instant::now() + Duration::from_secs(35);
        while Instant::now() < deadline {
            if !health_ok() {
                thread::sleep(Duration::from_millis(500));
                continue;
            }
            append_log(&paths, "Local CCTV is ready.");
            let open_browser = state
                .lock()
                .map(|state| state.open_browser_on_launch)
                .unwrap_or(false);
            if open_browser {
                open_dashboard();
            }
            return Ok(());
        }
        Err(format!(
            "Local CCTV did not become ready (backend PID {pid})."
        ))
    })();

    match result {
        Ok(_) => refresh_state(&state),
        Err(error) => {
            append_log(&state.lock().unwrap().paths, &error);
            show_error("Local CCTV could not be started", &error);
            refresh_state(&state);
        }
    }

    fn stop_backend(state: Arc<Mutex<AppState>>) {
        let result = (|| -> Result<(), String> {
            let paths = {
                let mut state = state
                    .lock()
                    .map_err(|_| "Tray state is unavailable.".to_string())?;
                if state.busy {
                    return Err("Local CCTV is already changing state.".to_string());
                }
                if !verify_backend_pid(&state.paths) && !health_ok() {
                    state.child = None;
                    return Ok(());
                }
                state.busy = true;
                state.paths.clone()
            };
            append_log(&paths, "Stopping Local CCTV.");
            let _ = reqwest::blocking::Client::builder()
                .timeout(Duration::from_millis(2500))
                .build()
                .and_then(|client| {
                    client
                        .post(format!("http://127.0.0.1:{PORT}/api/internal/shutdown"))
                        .send()
                        .map_err(|e| reqwest::Error::from(e))
                });

            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if !verify_backend_pid(&paths) && !health_ok() {
                    {
                        let mut state = state
                            .lock()
                            .map_err(|_| "Tray state is unavailable.".to_string())?;
                        state.child = None;
                        state.busy = false;
                    }
                    append_log(&paths, "Local CCTV stopped.");
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(250));
            }
            Err("Local CCTV did not stop safely. The process was not force-terminated.".to_string())
        })();

        match result {
            Ok(_) => refresh_state(&state),
            Err(error) => {
                append_log(&state.lock().unwrap().paths, &error);
                show_error("Local CCTV could not be stopped", &error);
                refresh_state(&state);
            }
        }
    }

    fn refresh_state(state: &Arc<Mutex<AppState>>) {
        let _ = state;
    }

    impl TrayApp {
        fn refresh(&mut self) {
            let (busy, running) = {
                let mut state = self.state.lock().unwrap();
                let running = if let Some(child) = state.child.as_mut() {
                    child.try_wait().ok().flatten().is_none()
                } else {
                    verify_backend_pid(&state.paths) && health_ok()
                };
                state.busy = state.busy;
                (state.busy, running)
            };
            self.start.set_enabled(!busy && !running);
            self.stop.set_enabled(!busy && running);
            self.autostart.set_checked(is_autostart_enabled());
        }

        fn exit(&mut self) {
            {
                let mut state = self.state.lock().unwrap();
                if state.exiting {
                    return;
                }
                state.exiting = true;
            }
            stop_backend(self.state.clone());
        }

        fn handle_menu(&mut self, event: MenuEvent) {
            let id = event.id();
            if id == self.autostart.id() {
                let enabled = !self.autostart.is_checked();
                if let Err(error) = set_autostart(enabled) {
                    show_error("Could not update the Windows startup setting", &error);
                }
            } else if id == self.start.id() {
                let state = self.state.clone();
                thread::spawn(move || start_backend(state));
            } else if id == self.stop.id() {
                let state = self.state.clone();
                thread::spawn(move || stop_backend(state));
            } else if id.as_ref() == "open" {
                open_dashboard();
            } else if id.as_ref() == "logs" {
                let paths = self.state.lock().unwrap().paths.clone();
                let _ = fs::create_dir_all(paths.log.parent().unwrap_or(Path::new(".")));
                let _ = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&paths.log);
                let _ = Command::new("notepad.exe").arg(&paths.log).spawn();
            } else if id.as_ref() == "exit" {
                self.exit();
            }
            self.refresh();
        }
    }

    impl ApplicationHandler<UserEvent> for TrayApp {
        fn resumed(&mut self, _event_loop: &ActiveEventLoop) {}

        fn window_event(
            &mut self,
            _event_loop: &ActiveEventLoop,
            _window_id: winit::window::WindowId,
            _event: WindowEvent,
        ) {
        }

        fn user_event(&mut self, _event_loop: &ActiveEventLoop, event: UserEvent) {
            match event {
                UserEvent::Menu(event) => self.handle_menu(event),
                UserEvent::Tray(_) => open_dashboard(),
            }
        }

        fn about_to_wait(&mut self, _event_loop: &ActiveEventLoop) {
            self.refresh();
        }
    }

    fn signal_event(name: &str) -> bool {
        open_named_event(name).is_some_and(|handle| {
            let result = set_event(handle);
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            result
        })
    }

    fn wait_for_mutex(handle: HANDLE) -> bool {
        unsafe {
            let result = WaitForSingleObject(handle, 20_000);
            if result == WAIT_OBJECT_0 || result == WAIT_ABANDONED {
                let _ = ReleaseMutex(handle);
                true
            } else {
                false
            }
        }

        fn stop_orphaned_backend(paths: &Paths) -> bool {
            if !verify_backend_pid(paths) {
                return true;
            }
            let _ = reqwest::blocking::Client::builder()
                .timeout(Duration::from_millis(2500))
                .build()
                .and_then(|client| {
                    client
                        .post(format!("http://127.0.0.1:{PORT}/api/internal/shutdown"))
                        .send()
                        .map_err(|e| reqwest::Error::from(e))
                });
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if !verify_backend_pid(paths) {
                    return true;
                }
                thread::sleep(Duration::from_millis(250));
            }
            show_error(
                "Local CCTV could not stop safely",
                "The backend process was not force-terminated.",
            );
            false
        }

        fn remove_autostart() -> bool {
            match set_autostart(false) {
                Ok(_) => true,
                Err(error) => {
                    show_error("Could not update the Windows startup setting", &error);
                    false
                }
            }
        }

        fn main() {
            let args: Vec<String> = env::args().skip(1).collect();
            let paths = Paths::detect();

            if args.iter().any(|arg| arg == "--quit") {
                if signal_event(QUIT_EVENT_NAME) {
                    if let Some(handle) = open_named_mutex() {
                        let _ = wait_for_mutex(handle);
                    }
                }
                return;
            }
            if args.iter().any(|arg| arg == "--uninstall") {
                let signaled = signal_event(QUIT_EVENT_NAME);
                if signaled {
                    if let Some(handle) = open_named_mutex() {
                        let _ = wait_for_mutex(handle);
                    }
                }
                let ok = stop_orphaned_backend(&paths) && remove_autostart();
                if !ok {
                    std::process::exit(1);
                }
                return;
            }

            if open_named_mutex().is_some() {
                if args.iter().all(|arg| arg != "--hidden") {
                    let _ = signal_event(OPEN_EVENT_NAME);
                }
                return;
            }

            let mutex = create_named_mutex();
            if mutex.is_none() {
                return;
            }

            let event_loop = match EventLoop::<UserEvent>::with_user_event().build() {
                Ok(event_loop) => event_loop,
                Err(error) => {
                    show_error("Local CCTV could not start", &error.to_string());
                    return;
                }
            };
            let proxy = event_loop.create_proxy();
            MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event| {
                let _ = proxy.send_event(UserEvent::Menu(event));
            })));

            let proxy = event_loop.create_proxy();
            TrayIconEvent::set_event_handler(Some(move |event| {
                let _ = proxy.send_event(UserEvent::Tray(event));
            }));

            let menu = Menu::new();
            let autostart = CheckMenuItem::with_id(
                "autostart",
                "Autostart",
                true,
                is_autostart_enabled(),
                None,
            );
            let start = MenuItem::with_id("start", "Start Local CCTV", true, None);
            let stop = MenuItem::with_id("stop", "Stop Local CCTV", false, None);
            let open = MenuItem::with_id("open", "Open Local CCTV", true, None);
            let logs = MenuItem::with_id("logs", "Show Logs", true, None);
            let exit = MenuItem::with_id("exit", "Exit", true, None);
            let separator1 = PredefinedMenuItem::separator();
            let separator2 = PredefinedMenuItem::separator();
            let separator3 = PredefinedMenuItem::separator();

            for item in [
                &autostart as &dyn muda::IsMenuItem,
                &separator1 as &dyn muda::IsMenuItem,
                &start as &dyn muda::IsMenuItem,
                &stop as &dyn muda::IsMenuItem,
                &open as &dyn muda::IsMenuItem,
                &separator2 as &dyn muda::IsMenuItem,
                &logs as &dyn muda::IsMenuItem,
                &separator3 as &dyn muda::IsMenuItem,
                &exit as &dyn muda::IsMenuItem,
            ] {
                if let Err(error) = menu.append(item) {
                    show_error("Local CCTV menu could not be created", &error.to_string());
                    return;
                }
            }

            let icon = Icon::from_path(paths.app.join("icon.ico"), Some((32, 32))).ok();
            let tray = TrayIconBuilder::new()
                .with_menu(Box::new(menu))
                .with_tooltip(APP_NAME)
                .with_icon(
                    icon.unwrap_or_else(|| Icon::from_rgba(vec![0, 0, 0, 0], 1, 1).unwrap()),
                );
            let tray = match tray.build() {
                Ok(tray) => Some(tray),
                Err(error) => {
                    show_error("Local CCTV tray could not be created", &error.to_string());
                    None
                }
            };

            let state = Arc::new(Mutex::new(AppState {
                paths,
                child: None,
                busy: false,
                exiting: false,
                open_browser_on_launch: false,
            }));
            let mut app = TrayApp {
                state,
                _tray: tray,
                autostart,
                start,
                stop,
            };
            app.refresh();

            let hidden = args.iter().any(|arg| arg == "--hidden");
            if let Ok(mut state) = app.state.lock() {
                state.open_browser_on_launch = !hidden;
            }
            if !hidden || is_autostart_enabled() {
                let state = app.state.clone();
                thread::spawn(move || start_backend(state));
            }

            let _ = mutex;
            let _ = event_loop.run_app(&mut app);
        }

        fn open_named_mutex() -> Option<HANDLE> {
            unsafe {
                let name = to_wide(MUTEX_NAME);
                let handle = OpenMutexW(0x00100000, 0, name.as_ptr());
                if handle.is_null() {
                    None
                } else {
                    Some(handle)
                }
            }
        }
    }
}
