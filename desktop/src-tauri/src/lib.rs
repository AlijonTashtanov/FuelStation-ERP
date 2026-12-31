use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::{ManagerExt, MacosLauncher};
use tauri_plugin_updater::UpdaterExt;

/// One close / quit question on screen at a time (a double click on ✕ must not stack dialogs).
static ASKING: AtomicBool = AtomicBool::new(false);

/// Ask before ✕ hides the window or the tray's «Chiqish» stops everything (owner 2026-11-05).
/// Non-blocking: both callers run on the main loop, where blocking_show would freeze the UI.
fn confirm(app: &AppHandle, title: &str, text: &str, ok: &str, warn: bool, on_ok: impl FnOnce() + Send + 'static) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    if ASKING.swap(true, Ordering::SeqCst) {
        return;
    }
    app.dialog()
        .message(text)
        .title(title)
        .kind(if warn { MessageDialogKind::Warning } else { MessageDialogKind::Info })
        .buttons(MessageDialogButtons::OkCancelCustom(ok.to_string(), "Bekor qilish".to_string()))
        .show(move |yes| {
            ASKING.store(false, Ordering::SeqCst);
            if yes {
                on_ok();
            }
        });
}

/// Shared run-state shared between the watchdog, the OTA task and the tray.
struct Flags {
    /// Set on real quit (tray → Chiqish) so the watchdog stops respawning.
    quitting: AtomicBool,
    /// Set while an OTA install is in progress so the watchdog doesn't fight it.
    updating: AtomicBool,
}

/// This app's own backend name and port. The LPG app (AZS ERP) may run on the same
/// monoblock: it kills `azs-edge.exe` by name and whatever listens on port 3001, so
/// this app owns neither of them, and kills only what is named here.
const SIDECAR: &str = "benzin-edge.exe";
const PORT: u16 = 3002;

/// Resolve the bundled sidecar exe (bundled: <resources>/resources/<SIDECAR>;
/// dev: <src-tauri>/resources/<SIDECAR>).
fn sidecar_path(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let p = dir.join("resources").join(SIDECAR);
        if p.exists() {
            return p;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join(SIDECAR)
}

/// Persistent edge data dir, OUTSIDE the NSIS-managed app-data dir
/// (`%APPDATA%\{identifier}`) which the Tauri (un)installer wipes on
/// upgrade/reinstall — that would erase the station config + encrypted DB (and
/// unsynced local sales). `%PROGRAMDATA%\Benzin ERP` survives install/uninstall/OTA.
/// A one-time migration copies any legacy app-data files across.
fn edge_data_dir(app: &tauri::App) -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(pd) = std::env::var("ProgramData") {
            let dir = PathBuf::from(pd).join("Benzin ERP");
            migrate_legacy_data(app, &dir);
            return dir;
        }
    }
    app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir())
}

/// One-time copy of the station config + DB from the legacy app-data dir into the
/// new persistent dir, so an existing install keeps its identity + data after the
/// move. No-op once the new dir already has a `.env`.
#[cfg(windows)]
fn migrate_legacy_data(app: &tauri::App, new_dir: &Path) {
    let legacy = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(_) => return,
    };
    if legacy == *new_dir || !legacy.join(".env").exists() || new_dir.join(".env").exists() {
        return; // nothing to migrate, or the new dir already configured
    }
    std::fs::create_dir_all(new_dir).ok();
    for name in [".env", "azs-edge.db", "azs-edge.db.salt", "config.dpapi"] {
        let src = legacy.join(name);
        if src.exists() {
            std::fs::copy(&src, new_dir.join(name)).ok();
        }
    }
    log::info!("migrated edge data {:?} -> {:?}", legacy, new_dir);
}

/// Minimal `.env` reader: `KEY=VALUE` per line, ignoring blanks + `#` comments.
/// Used only to learn which keys the shipped `.env` already sets, so the fallback
/// defaults below don't SHADOW them (dotenv never overrides an existing process
/// var). The backend itself loads the `.env` via its ConfigModule.
fn parse_env_file(path: &Path) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    if let Ok(text) = std::fs::read_to_string(path) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                map.insert(k.trim().to_string(), v.trim().to_string());
            }
        }
    }
    map
}

/// Random lowercase-hex string of `n` bytes (2n chars).
fn rand_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    let _ = getrandom::getrandom(&mut buf);
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

/// If no `.env` exists yet (app run WITHOUT the admin bundle's install.bat), write
/// a generated STANDALONE one so the backend boots instead of failing env.validation
/// on missing JWT secrets (which would leave the splash waiting forever). The admin
/// bundle's install.bat REPLACES this with the real per-station config (sync + license).
fn ensure_env(data_dir: &Path) {
    let env_path = data_dir.join(".env");
    if env_path.exists() {
        return;
    }
    let contents = format!(
        "# Auto-generated local config (standalone — NOT admin-configured).\n\
         # The admin bundle's install.bat replaces this with the real per-station config.\n\
         DB_DRIVER=sqlcipher\nMULTI_TENANT=false\nDB_FILE=azs-edge.db\nPORT={PORT}\n\
         CONFIG_ENC_KEY={}\nJWT_ACCESS_SECRET={}\nJWT_REFRESH_SECRET={}\nCOOKIE_SECURE=false\n",
        rand_hex(32),
        rand_hex(32),
        rand_hex(32)
    );
    match std::fs::write(&env_path, contents) {
        Ok(_) => log::info!("wrote default standalone .env at {:?}", env_path),
        Err(e) => log::error!("failed to write default .env: {e}"),
    }
}

/// Force-kill any leftover backend process so a fresh spawn gets a clean :3002 +
/// COM port. The OS releases the dead process's handles, which is exactly what
/// fixes the "service restarted but it's stuck" state. Safe: the name is this
/// app's own (SIDECAR) — the LPG app's `azs-edge.exe` is never touched.
fn kill_orphans() {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/IM", SIDECAR, "/T"])
            .creation_flags(0x0800_0000)
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("pkill").args(["-f", "benzin-edge"]).status();
    }
}

/// One launcher per PC — two locks around tauri-plugin-single-instance.
/// Taken over from the LPG app (azs-erp 19e73cc) — keep the two in step.
/// The plugin lets a second launcher leave only when it FINDS the first one's
/// helper window; two launches in the same instant both stay (asaka 2026-12-29:
/// two app.exe started in the same second), and their watchdogs then kill each
/// other's backend every 15 s through `kill_orphans` (1046 backend starts in
/// 4.5 h, the operators went back to the pult).
///  1. `startup_lock_take` / `startup_lock_release` hold a named mutex across the
///     plugin's check-and-create, so launchers pass it one at a time: the second
///     always finds the first one's window, raises it and leaves the plugin's
///     own way.
///  2. `another_launcher_running` is the line behind it (a launcher in another
///     Windows session, or a startup lock that could not be taken): a marker
///     mutex that lives exactly as long as its launcher.
/// Both are kernel objects and vanish with the process, so a crash or a kill
/// leaves no stale lock. Every unexpected failure lets the launcher start: these
/// locks must never be the reason the app does not open.
#[cfg(windows)]
mod launcher_lock {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[link(name = "kernel32")]
    extern "system" {
        fn SetLastError(code: u32);
        fn GetLastError() -> u32;
        fn CreateMutexW(attributes: *const c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn ReleaseMutex(handle: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const WAIT_OBJECT_0: u32 = 0;
    /// The previous owner ended while holding it (a second launcher leaves from
    /// inside the plugin) — the lock is ours all the same.
    const WAIT_ABANDONED: u32 = 0x80;
    /// A launcher ahead of this one that never finishes its start must not hang it.
    const STARTUP_WAIT_MS: u32 = 10_000;

    /// The startup lock while this launcher holds it (0 = not held).
    static STARTUP_LOCK: AtomicUsize = AtomicUsize::new(0);

    fn wide(name: &str) -> Vec<u16> {
        name.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Runs BEFORE the single-instance plugin, on the same thread as
    /// `startup_lock_release` (a mutex is given back by the thread that took it).
    pub fn startup_lock_take() {
        let name = wide("Global\\uz.benzin-erp.edge.launcher.startup");
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                return;
            }
            match WaitForSingleObject(handle, STARTUP_WAIT_MS) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => STARTUP_LOCK.store(handle as usize, Ordering::SeqCst),
                _ => {
                    CloseHandle(handle);
                }
            }
        }
    }

    /// Runs AFTER the single-instance plugin.
    pub fn startup_lock_release() {
        let handle = STARTUP_LOCK.swap(0, Ordering::SeqCst) as *mut c_void;
        if !handle.is_null() {
            unsafe {
                ReleaseMutex(handle);
                CloseHandle(handle);
            }
        }
    }

    /// True when another launcher already runs on this PC. "Access denied" counts
    /// as running: the marker then belongs to another user's or an elevated launcher.
    pub fn another_launcher_running() -> bool {
        let name = wide("Global\\uz.benzin-erp.edge.launcher");
        // The handle is never closed on purpose: the marker lives exactly as long
        // as this process does.
        let (handle, code) = unsafe {
            SetLastError(0);
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            (handle, GetLastError())
        };
        if handle.is_null() {
            return code == ERROR_ACCESS_DENIED;
        }
        code == ERROR_ALREADY_EXISTS
    }
}

#[cfg(not(windows))]
mod launcher_lock {
    pub fn startup_lock_take() {}
    pub fn startup_lock_release() {}
    pub fn another_launcher_running() -> bool {
        false
    }
}

/// Kill whatever LISTENS on :3002 so the edge always gets a clean bind. On a
/// monoblock nothing else uses it (no-op); on a dev box it frees a stray
/// `npm run dev` backend. Runs AFTER kill_orphans — our own sidecar is already
/// gone, so we never kill ourselves.
fn free_listener() {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(out) = Command::new("netstat")
            .args(["-ano"])
            .creation_flags(0x0800_0000)
            .output()
        {
            let port = format!(":{PORT}");
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() >= 5 && cols[3] == "LISTENING" && cols[1].ends_with(&port) {
                    let pid = cols[4];
                    if pid != "0" && pid.chars().all(|c| c.is_ascii_digit()) {
                        let _ = Command::new("taskkill")
                            .args(["/F", "/PID", pid])
                            .creation_flags(0x0800_0000)
                            .status();
                    }
                }
            }
        }
    }
}

/// Current byte length of a file (0 if missing) — recorded before each spawn so a
/// fast-crash shows only THIS boot's log lines. Tailing the whole file once
/// surfaced a day-old stack on the splash and masked the real failure.
fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// Last `max_lines` non-empty lines APPENDED after `offset` (empty if nothing new).
fn read_log_delta(path: &Path, offset: u64, max_lines: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return String::new(),
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len <= offset {
        return String::new(); // nothing appended (or the file was rotated smaller)
    }
    if f.seek(SeekFrom::Start(offset)).is_err() {
        return String::new();
    }
    let mut buf = String::new();
    if f.read_to_string(&mut buf).is_err() {
        return String::new(); // torn/non-UTF8 read — skip rather than mislead
    }
    let lines: Vec<&str> = buf.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}

/// True only when the backend answers a REAL HTTP request (not merely TCP-
/// connectable). We navigate the webview off the splash only once the server can
/// actually serve, so the operator never sees a raw "connection refused" — the
/// splash (spinner + staged text) stays up for the whole boot. Minimal GET over a
/// raw socket, no HTTP dependency; any `HTTP/1.x` status line means it's serving.
fn http_ready(addr: &std::net::SocketAddr) -> bool {
    use std::io::{Read, Write};
    let mut stream = match std::net::TcpStream::connect_timeout(addr, Duration::from_millis(500)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    if stream
        .write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 16];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => buf[..n].starts_with(b"HTTP/1."),
        _ => false,
    }
}

/// Build the sidecar command: run IN the data dir so the backend's dotenv
/// (`envFilePath: '.env'`) reads `<data_dir>/.env` (the admin-shipped per-station
/// config), with fallback defaults only for keys the `.env` doesn't set.
fn build_command(exe: &Path, data_dir: &Path) -> Command {
    let env_map = parse_env_file(&data_dir.join(".env"));
    let db_file = data_dir.join("azs-edge.db");

    let mut cmd = Command::new(exe);
    cmd.current_dir(data_dir);
    // Set EVERY shipped .env value as a PROCESS env var — not just rely on the
    // backend's dotenv. Critical: some config (DB_DRIVER, SYNC_ROLE, MULTI_TENANT)
    // is read at module-IMPORT time, BEFORE dotenv loads the file, so the file
    // alone arrives too late and the edge falls back to MySQL. Setting them here
    // guarantees they're in process.env before the backend's first import runs.
    for (k, v) in &env_map {
        cmd.env(k, v);
    }
    // Fallback defaults for keys the .env does not set.
    if !env_map.contains_key("DB_DRIVER") {
        cmd.env("DB_DRIVER", "sqlcipher");
    }
    if !env_map.contains_key("MULTI_TENANT") {
        cmd.env("MULTI_TENANT", "false");
    }
    // The port is this app's own, whatever the shipped file says: a settings file
    // written for port 3001 would put it on the LPG app's port.
    cmd.env("PORT", PORT.to_string());
    if !env_map.contains_key("DB_FILE") {
        cmd.env("DB_FILE", &db_file);
    }
    // Dev-only secrets so an UNCONFIGURED app still boots while testing; a real
    // install ships these in the `.env` from the admin bundle.
    if cfg!(debug_assertions) {
        if !env_map.contains_key("CONFIG_ENC_KEY") {
            cmd.env("CONFIG_ENC_KEY", "edge-laptop-test-key-1234567890");
        }
        if !env_map.contains_key("JWT_ACCESS_SECRET") {
            cmd.env("JWT_ACCESS_SECRET", "laptop-access-secret-at-least-32-characters");
        }
        if !env_map.contains_key("JWT_REFRESH_SECRET") {
            cmd.env("JWT_REFRESH_SECRET", "laptop-refresh-secret-at-least-32-characters-x");
        }
    }
    // Capture the backend's output to files — an installed (release) app has no
    // console, so this is the only way to diagnose it. <data_dir>/logs/{edge,error}.log
    let log_dir = data_dir.join("logs");
    std::fs::create_dir_all(&log_dir).ok();
    if let Ok(out) = std::fs::OpenOptions::new().create(true).append(true).open(log_dir.join("edge.log")) {
        cmd.stdout(Stdio::from(out));
    }
    if let Ok(err) = std::fs::OpenOptions::new().create(true).append(true).open(log_dir.join("error.log")) {
        cmd.stderr(Stdio::from(err));
    }
    // Hide the backend's console window on Windows (CREATE_NO_WINDOW).
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// Watchdog: keep exactly one healthy backend alive. Every spawn is preceded by
/// `kill_orphans()` (clean :3002 + COM), the child is monitored, and on an
/// unexpected exit it is respawned with backoff. Paused during OTA, stopped on quit.
fn start_watchdog(exe: PathBuf, data_dir: PathBuf, flags: Arc<Flags>, app: AppHandle) {
    std::thread::spawn(move || {
        let mut backoff = 3u64; // seconds
        loop {
            if flags.quitting.load(Ordering::SeqCst) {
                break;
            }
            // Pause while an OTA install runs (it owns the sidecar lifecycle then).
            while flags.updating.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_secs(2));
                if flags.quitting.load(Ordering::SeqCst) {
                    return;
                }
            }

            kill_orphans();
            free_listener(); // also free :3002 if something else (stale/dev) holds it
            std::thread::sleep(Duration::from_millis(800)); // let the OS free COM/:3002

            // Log positions BEFORE this spawn — a fast-crash must show only lines
            // this boot wrote, never a previous run's stale error.
            let err_log = data_dir.join("logs").join("error.log");
            let edge_log = data_dir.join("logs").join("edge.log");
            let err_off = file_len(&err_log);
            let edge_off = file_len(&edge_log);

            let started = Instant::now();
            let mut child: Child = match build_command(&exe, &data_dir).spawn() {
                Ok(c) => c,
                Err(e) => {
                    log::error!("sidecar spawn failed: {e}");
                    std::thread::sleep(Duration::from_secs(backoff));
                    backoff = (backoff * 2).min(15);
                    continue;
                }
            };
            log::info!("sidecar started (pid {})", child.id());

            let _ = child.wait(); // blocks until the backend exits

            if flags.quitting.load(Ordering::SeqCst) {
                break;
            }
            if flags.updating.load(Ordering::SeqCst) {
                continue; // updater is swapping binaries; loop will pause above
            }
            // A fast crash → surface the ACTUAL error to the splash so the operator
            // sees WHAT is wrong, not an endless spinner. Fatal config errors
            // (env.validation "refusing to start") are logged by winston to STDOUT
            // (edge.log), NOT stderr (error.log) — so read BOTH and use whichever
            // tail actually has content (error.log first, then edge.log).
            if started.elapsed() < Duration::from_secs(30) {
                let mut tail = read_log_delta(&err_log, err_off, 8);
                if tail.trim().is_empty() {
                    tail = read_log_delta(&edge_log, edge_off, 8);
                }
                if !tail.trim().is_empty() {
                    let _ = app.emit("startup-error", tail);
                }
            }
            // A long, healthy run → reset backoff; a fast crash → keep backing off.
            if started.elapsed() > Duration::from_secs(60) {
                backoff = 3;
            }
            log::warn!("sidecar exited — respawn in {}s", backoff);
            std::thread::sleep(Duration::from_secs(backoff));
            backoff = (backoff * 2).min(15);
        }
        log::info!("watchdog stopped");
    });
}

/// OTA: check the configured updater endpoint on boot and periodically. On a new
/// signed version, pause the watchdog, free the sidecar (so files aren't locked),
/// download + verify + install — the updater relaunches the app.
/// The operator is asked ONLY when `prompt` is set (Settings → "Yangilash" dropped
/// the request flag); scheduled checks stay silent (log only) so a published
/// release never interrupts a shift with a dialog.
/// Returns `true` when a new version WAS found but the operator postponed it, so
/// the caller can back off (a long cooldown) instead of re-nagging every interval.
async fn check_update(handle: &AppHandle, flags: &Arc<Flags>, prompt: bool) -> bool {
    let updater = match handle.updater() {
        Ok(u) => u,
        Err(e) => {
            log::warn!("updater unavailable: {e}");
            return false;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            log::info!("OTA: version {} available", update.version);
            if !prompt {
                // Scheduled check: never interrupt the operator. The install runs
                // only when Settings → "Yangilash" drops the request flag.
                return false;
            }
            // ASK the operator — never restart a monoblock mid-shift. This runs on
            // a spawned thread (not the main loop), so blocking_show is safe. If
            // postponed we return `true` so the caller waits a long cooldown before
            // re-asking (a short poll interval must NOT turn into a nag loop).
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
            let approved = handle
                .dialog()
                .message(format!(
                    "Yangi versiya {} tayyor. Hozir yangilaysizmi?\nYangilanish bir necha soniya oladi va dastur qayta ochiladi.",
                    update.version
                ))
                .title("Benzin ERP — yangilanish")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Yangilash".to_string(),
                    "Keyinroq".to_string(),
                ))
                .blocking_show();
            if !approved {
                log::info!("OTA: operator postponed {} — backing off before re-ask", update.version);
                return true;
            }
            log::info!("OTA: operator approved — installing {}", update.version);
            flags.updating.store(true, Ordering::SeqCst);
            kill_orphans(); // release :3002 + COM + the exe file before install
            std::thread::sleep(Duration::from_millis(800));
            if let Err(e) = update.download_and_install(|_, _| {}, || {}).await {
                log::error!("OTA install failed: {e}");
                flags.updating.store(false, Ordering::SeqCst); // resume watchdog
            }
            // On success the updater relaunches the app; the flag is moot then.
            false
        }
        Ok(None) => {
            log::info!("OTA: up to date");
            false
        }
        Err(e) => {
            log::warn!("OTA check failed (offline?): {e}");
            false
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // The startup lock sits in front of single-instance on purpose (see
        // `launcher_lock`); `launcher-guard`, right after it, gives the lock back.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("launcher-startup-lock")
                .setup(|_app, _api| {
                    launcher_lock::startup_lock_take();
                    Ok(())
                })
                .build(),
        )
        // single-instance MUST come before every other plugin: a second launch
        // focuses the running one.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        // Runs right after single-instance and before any window exists: a
        // launcher that still got here while another one runs leaves before it
        // can start a second watchdog.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("launcher-guard")
                .setup(|app, _api| {
                    let other = launcher_lock::another_launcher_running();
                    launcher_lock::startup_lock_release();
                    if other {
                        app.cleanup_before_exit();
                        std::process::exit(0);
                    }
                    Ok(())
                })
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None::<Vec<&str>>,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = edge_data_dir(app);
            std::fs::create_dir_all(&data_dir).ok();
            // App logs (watchdog/OTA) to a file so a release install is diagnosable:
            // <data_dir>/logs/app.log (the backend logs to edge.log / error.log there).
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .target(tauri_plugin_log::Target::new(
                        tauri_plugin_log::TargetKind::Folder {
                            path: data_dir.join("logs"),
                            file_name: Some("app".into()),
                        },
                    ))
                    .build(),
            )?;

            let flags = Arc::new(Flags {
                quitting: AtomicBool::new(false),
                updating: AtomicBool::new(false),
            });

            // Start the edge on Windows login (no-op if already registered).
            if let Err(e) = app.autolaunch().enable() {
                log::warn!("autostart enable failed: {e}");
            }

            // --- Tray icon: Ochish / Chiqish ---------------------------------
            let show = MenuItem::with_id(app, "show", "Ochish", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Chiqish", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let flags_tray = flags.clone();
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Benzin ERP Edge")
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        let flags = flags_tray.clone();
                        let handle = app.clone();
                        confirm(
                            app,
                            "Benzin ERP — chiqish",
                            "Dastur to'liq to'xtatilsinmi?
Kolonkalar nazoratsiz qoladi: dastur qayta ochilmaguncha sotuvlar yozilmaydi.",
                            "Chiqish",
                            true,
                            move || {
                                flags.quitting.store(true, Ordering::SeqCst);
                                kill_orphans();
                                handle.exit(0);
                            },
                        );
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            // --- Backend watchdog --------------------------------------------
            let exe = sidecar_path(app);
            ensure_env(&data_dir); // standalone .env if none shipped → backend boots
            log::info!("edge data dir: {:?}", data_dir);
            // Expose the app version to the backend sidecar (Command inherits this
            // process's env), so the Settings page can show it and the "check for
            // update" endpoint knows the current version. Same value the OTA
            // updater compares against.
            std::env::set_var("EDGE_APP_VERSION", app.package_info().version.to_string());
            // Read the OTA poll interval BEFORE data_dir is moved into the watchdog.
            // Tunable per-station via `.env` (OTA_CHECK_MINUTES, min 1; default 15).
            let ota_minutes = parse_env_file(&data_dir.join(".env"))
                .get("OTA_CHECK_MINUTES")
                .and_then(|v| v.parse::<u64>().ok())
                .filter(|&m| m >= 1)
                .unwrap_or(15);
            // Flag file the backend drops when the operator clicks "install update"
            // in Settings — the OTA thread polls it to run a check immediately.
            let update_flag = data_dir.join("update.requested");
            start_watchdog(exe, data_dir, flags.clone(), app.handle().clone());

            // --- OTA: check on boot + every OTA_CHECK_MINUTES (default 15) ----
            // Scheduled checks are SILENT (log only): the operator is prompted only
            // when Settings → "Yangilash" drops the request flag, so a published
            // release never pops a dialog mid-shift. If the operator postpones
            // ("Keyinroq"), we back off 2h before the next scheduled check.
            let handle = app.handle().clone();
            let flags_ota = flags.clone();
            std::thread::spawn(move || {
                let mut next_check = Instant::now(); // check on boot
                loop {
                    // An operator-requested update (Settings button drops the flag)
                    // forces a check NOW and is the only path that shows the prompt;
                    // otherwise check silently on the periodic schedule.
                    // Consuming the flag with remove_file makes it one-shot.
                    let requested = std::fs::remove_file(&update_flag).is_ok();
                    if requested || Instant::now() >= next_check {
                        let h = handle.clone();
                        let f = flags_ota.clone();
                        let postponed = tauri::async_runtime::block_on(async move {
                            check_update(&h, &f, requested).await
                        });
                        let wait = if postponed {
                            Duration::from_secs(2 * 3600) // "Keyinroq" — don't nag
                        } else {
                            Duration::from_secs(ota_minutes * 60)
                        };
                        next_check = Instant::now() + wait;
                    }
                    // Poll the request flag every few seconds so the Settings button
                    // triggers a check promptly without waiting out the interval.
                    std::thread::sleep(Duration::from_secs(3));
                }
            });

            // --- Navigate the window to the backend once :3002 is up ----------
            // Done from RUST as a top-level navigation, NOT the splash's fetch: the
            // webview's secure origin (https://tauri.localhost) blocks a fetch to
            // insecure http://127.0.0.1:3002 as MIXED CONTENT, so the splash could
            // poll forever without redirecting. A TCP probe + eval() sidesteps it.
            let nav = app.handle().clone();
            std::thread::spawn(move || {
                let addr = std::net::SocketAddr::from(([127, 0, 0, 1], PORT));
                // Wait for a real HTTP response (not just the port) so navigation
                // never lands on a "connection refused" — the splash stays visible.
                for _ in 0..600 {
                    if http_ready(&addr) {
                        if let Some(w) = nav.get_webview_window("main") {
                            let _ = w.eval(&format!("window.location.replace('http://127.0.0.1:{PORT}/')"));
                        }
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(500));
                }
            });

            Ok(())
        })
        // Closing the window hides it to the tray (after a confirm); the backend keeps
        // running so sales are never interrupted. Real quit is the tray's "Chiqish".
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let w = window.clone();
                confirm(
                    window.app_handle(),
                    "Benzin ERP",
                    "Oyna yopilsinmi?
Dastur fonda ishlashda davom etadi — kolonkalar va sotuvlar to'xtamaydi.
Qayta ochish: ekranning pastki o'ng burchagidagi Benzin ERP belgisi.",
                    "Yopish",
                    false,
                    move || {
                        let _ = w.hide();
                    },
                );
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
