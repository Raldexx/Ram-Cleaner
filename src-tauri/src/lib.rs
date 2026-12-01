use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

mod history;
mod icons;
mod smart;
use history::{HistoryState, HistoryView};
use smart::{AppState, Settings};

use windows::core::w;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{
    EmptyWorkingSet, EnumProcesses, GetModuleBaseNameA, GetPerformanceInfo, GetProcessMemoryInfo,
    PERFORMANCE_INFORMATION, PROCESS_MEMORY_COUNTERS,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA, PROCESS_VM_READ,
};

/// True while the main window is on screen (not hidden to the tray, not minimized).
/// The UI stops polling and animating while this is false.
static WINDOW_VISIBLE: AtomicBool = AtomicBool::new(true);

/// True when the updater plugin started fine (it needs a valid entry in tauri.conf.json).
static UPDATER_READY: AtomicBool = AtomicBool::new(false);

/// A new version found by the background check. The UI asks for it when the window opens,
/// because the check can finish while the window is hidden in the tray.
static PENDING_UPDATE: Mutex<Option<UpdateInfo>> = Mutex::new(None);

/// How often the background thread samples RAM, and how many samples pass between disk saves.
const SAMPLE_EVERY: Duration = Duration::from_secs(10);
const SAVE_EVERY_SAMPLES: u32 = 30; // 30 x 10 s = every 5 minutes

#[derive(Serialize, Clone)]
pub struct UpdateInfo {
    version: String,
    notes: Option<String>,
}

/// Handles to the two tray menu entries, so their text can change when the language changes.
struct TrayMenu {
    show: tauri::menu::MenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

fn tray_texts(lang: &str) -> (&'static str, &'static str) {
    match lang {
        "tr" => ("Göster", "Çıkış"),
        "es" => ("Mostrar", "Salir"),
        _ => ("Show", "Quit"),
    }
}

fn apply_tray_language(app: &tauri::AppHandle, lang: &str) {
    if let Some(menu) = app.try_state::<TrayMenu>() {
        let (show, quit) = tray_texts(lang);
        let _ = menu.show.set_text(show);
        let _ = menu.quit.set_text(quit);
    }
}

#[derive(Serialize, Clone)]
pub struct MemoryInfo {
    total_gb: f64,
    used_gb: f64,
    available_gb: f64,
    percent_used: f64,
}

#[derive(Serialize, Clone)]
pub struct ProcessInfo {
    pid: u32,
    name: String,
    memory_mb: f64,
}

#[derive(Serialize, Clone)]
pub struct CleanResult {
    cleaned: u32,
    failed: u32,
    skipped: u32,
    freed_mb: f64,
    /// Set when cleaning was refused because a critical process is running (value = its name).
    blocked_by: Option<String>,
}

pub(crate) fn read_memory_info() -> MemoryInfo {
    let mut perf_info = PERFORMANCE_INFORMATION {
        cb: std::mem::size_of::<PERFORMANCE_INFORMATION>() as u32,
        ..Default::default()
    };

    unsafe {
        let _ = GetPerformanceInfo(&mut perf_info, perf_info.cb);
    }

    let total_bytes = perf_info.PhysicalTotal * perf_info.PageSize;
    let available_bytes = perf_info.PhysicalAvailable * perf_info.PageSize;
    let used_bytes = total_bytes.saturating_sub(available_bytes);

    let to_gb = |b: usize| b as f64 / 1024.0 / 1024.0 / 1024.0;

    let total_gb = to_gb(total_bytes);
    let available_gb = to_gb(available_bytes);
    let used_gb = to_gb(used_bytes);
    let percent_used = if total_gb > 0.0 {
        (used_gb / total_gb) * 100.0
    } else {
        0.0
    };

    MemoryInfo {
        total_gb,
        used_gb,
        available_gb,
        percent_used,
    }
}

fn read_process_list() -> Vec<ProcessInfo> {
    let mut process_ids: [u32; 4096] = [0; 4096];
    let mut bytes_returned: u32 = 0;

    unsafe {
        let _ = EnumProcesses(
            process_ids.as_mut_ptr(),
            std::mem::size_of_val(&process_ids) as u32,
            &mut bytes_returned,
        );
    }

    let process_count = bytes_returned as usize / std::mem::size_of::<u32>();
    let mut result = Vec::with_capacity(process_count);

    for &pid in &process_ids[..process_count] {
        if pid == 0 {
            continue;
        }

        let handle_result =
            unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid) };

        if let Ok(handle) = handle_result {
            let mut name_buffer: [u8; 260] = [0; 260];
            let name_length = unsafe { GetModuleBaseNameA(handle, None, &mut name_buffer) };
            let process_name =
                String::from_utf8_lossy(&name_buffer[..name_length as usize]).to_string();

            let mut mem_counters = PROCESS_MEMORY_COUNTERS::default();
            unsafe {
                let _ = GetProcessMemoryInfo(
                    handle,
                    &mut mem_counters,
                    std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                );
            }

            let memory_mb = mem_counters.WorkingSetSize as f64 / 1024.0 / 1024.0;

            if !process_name.is_empty() {
                result.push(ProcessInfo {
                    pid,
                    name: process_name,
                    memory_mb,
                });
            }

            unsafe {
                let _ = CloseHandle(handle);
            }
        }
    }

    // most memory-consuming processes first
    result.sort_by(|a, b| b.memory_mb.partial_cmp(&a.memory_mb).unwrap());
    result
}

/// Trims this app AND every process it started. The WebView2 (Edge) engine that draws our
/// window runs as several child processes (msedgewebview2.exe), and that is where most of
/// the app's RAM sits, so trimming only our own process is not enough.
fn clean_own_memory() {
    let me = unsafe { GetCurrentProcessId() };

    // (process id, parent process id) of everything running right now
    let mut all: Vec<(u32, u32)> = Vec::new();
    unsafe {
        if let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snapshot, &mut entry).is_ok() {
                loop {
                    all.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    if Process32NextW(snapshot, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snapshot);
        }
    }

    // us, then our children, then their children...
    let mut family = vec![me];
    let mut i = 0;
    while i < family.len() {
        let parent = family[i];
        for &(pid, parent_pid) in &all {
            if parent_pid == parent && !family.contains(&pid) {
                family.push(pid);
            }
        }
        i += 1;
    }

    for pid in family {
        clean_process(pid);
    }
}

/// Background thread: keeps our own memory (and the WebView2 processes') small,
/// because Edge grows its memory back by itself a little at a time.
fn start_self_trimmer() {
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(20));
        clean_own_memory();
    });
}

fn clean_process(pid: u32) -> bool {
    // EmptyWorkingSet needs PROCESS_SET_QUOTA, not PROCESS_VM_OPERATION.
    let handle_result =
        unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, false, pid) };

    match handle_result {
        Ok(handle) => {
            let ok = unsafe { EmptyWorkingSet(handle).is_ok() };
            unsafe {
                let _ = CloseHandle(handle);
            }
            ok
        }
        Err(_) => false,
    }
}

pub(crate) fn clean_all_processes(settings: &Settings, force: bool) -> CleanResult {
    let before = read_memory_info();
    let processes = read_process_list();

    // Critical process guard: if one is running (and the caller didn't force), touch nothing.
    if !force {
        let names: Vec<String> = processes.iter().map(|p| p.name.clone()).collect();
        if let Some(name) = settings.find_guard_hit(&names) {
            return CleanResult {
                cleaned: 0,
                failed: 0,
                skipped: 0,
                freed_mb: 0.0,
                blocked_by: Some(name),
            };
        }
    }

    let mut cleaned = 0u32;
    let mut failed = 0u32;
    let mut skipped = 0u32;

    for p in &processes {
        // whitelist / blacklist decision happens here
        if !settings.should_clean(&p.name.to_lowercase()) {
            skipped += 1;
            continue;
        }
        if clean_process(p.pid) {
            cleaned += 1;
        } else {
            failed += 1;
        }
    }

    let after = read_memory_info();
    let freed_mb = ((after.available_gb - before.available_gb) * 1024.0).max(0.0);

    CleanResult {
        cleaned,
        failed,
        skipped,
        freed_mb,
        blocked_by: None,
    }
}

/// Reads one DWORD from HKEY_CURRENT_USER\<subkey>\<value>.
fn read_dword(subkey: windows::core::PCWSTR, value: windows::core::PCWSTR) -> Option<u32> {
    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey,
            value,
            RRF_RT_REG_DWORD,
            None,
            Some(&mut data as *mut u32 as *mut std::ffi::c_void),
            Some(&mut size),
        )
    };
    if status.0 == 0 {
        Some(data)
    } else {
        None
    }
}

/// Tells the UI whether the window is on screen, so it can stop polling while in the tray.
/// Only emits when the state actually changes (resizing fires many events).
fn publish_visibility(app: &tauri::AppHandle, visible: bool) {
    if WINDOW_VISIBLE.swap(visible, Ordering::Relaxed) != visible {
        let _ = app.emit("window-visibility", visible);
    }
}

/// Brings the window back. If it was destroyed (closed or minimized), builds it again
/// from the entry in tauri.conf.json, so it gets the same size and the same low-RAM
/// WebView2 settings.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let app = app.clone();
    // Built on its own thread: creating a WebView2 on the UI thread would wait for the
    // UI thread itself and freeze.
    std::thread::spawn(move || {
        let Some(config) = app.config().app.windows.first().cloned() else {
            return;
        };
        WINDOW_VISIBLE.store(true, Ordering::Relaxed);
        let built = tauri::WebviewWindowBuilder::from_config(&app, &config)
            .and_then(|builder| builder.visible(true).build());
        match built {
            Ok(window) => {
                let _ = window.set_focus();
            }
            Err(_) => WINDOW_VISIBLE.store(false, Ordering::Relaxed),
        }
    });
}

#[tauri::command]
fn get_memory_info() -> MemoryInfo {
    read_memory_info()
}

// `(async)` runs a plain function on a worker thread instead of the main (UI) thread,
// so enumerating hundreds of processes can't freeze the window.
#[tauri::command(async)]
fn get_processes() -> Vec<ProcessInfo> {
    read_process_list()
}

#[tauri::command(async)]
fn clean_all(force: Option<bool>, app: tauri::AppHandle) -> CleanResult {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();
    let result = clean_all_processes(&settings, force.unwrap_or(false));
    // a refused clean (critical app running) did nothing, so it is not history
    if result.blocked_by.is_none() {
        app.state::<HistoryState>()
            .record_clean(result.freed_mb, result.cleaned, false);
    }
    result
}

#[tauri::command(async)]
fn clean_single(pid: u32) -> bool {
    clean_process(pid)
}

#[tauri::command]
fn get_settings(state: tauri::State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn save_settings(
    mut settings: Settings,
    state: tauri::State<AppState>,
    app: tauri::AppHandle,
) -> Settings {
    settings.sanitize();
    *state.settings.lock().unwrap() = settings.clone();
    state.save();
    apply_tray_language(&app, &settings.language);
    settings
}

// ---------------- RAM history ----------------

#[tauri::command]
fn get_history(
    range_secs: u64,
    max_points: usize,
    state: tauri::State<HistoryState>,
) -> HistoryView {
    state.view(range_secs, max_points)
}

#[tauri::command]
fn clear_history(state: tauri::State<HistoryState>) {
    state.clear();
}

/// Background thread: writes down RAM usage every 10 seconds.
/// One tiny Win32 call per tick, so it costs next to nothing even while the window is hidden.
fn start_history_sampler(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut ticks: u32 = 0;
        loop {
            let info = read_memory_info();
            let state = app.state::<HistoryState>();
            state.push_sample(history::sample_now(info.percent_used, info.used_gb));

            ticks += 1;
            if ticks.is_multiple_of(SAVE_EVERY_SAMPLES) {
                state.save();
            }
            std::thread::sleep(SAMPLE_EVERY);
        }
    });
}

// ---------------- Updates ----------------

#[tauri::command]
fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

async fn find_update(
    app: &tauri::AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    if !UPDATER_READY.load(Ordering::Relaxed) {
        return Err("updater is not configured".into());
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
}

fn to_info(update: &tauri_plugin_updater::Update) -> UpdateInfo {
    UpdateInfo {
        version: update.version.clone(),
        notes: update.body.clone(),
    }
}

/// "Check now" button. Ok(None) means: you already have the newest version.
#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
    let info = find_update(&app).await?.map(|u| to_info(&u));
    *PENDING_UPDATE.lock().unwrap() = info.clone();
    Ok(info)
}

/// Whatever the background check found (if anything).
#[tauri::command]
fn get_pending_update() -> Option<UpdateInfo> {
    PENDING_UPDATE.lock().unwrap().clone()
}

/// Downloads the new installer (checking its signature) and runs it.
/// On Windows the app closes by itself when the installer starts.
#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    let Some(update) = find_update(&app).await? else {
        return Ok(());
    };
    let progress_app = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress_app.emit("update-progress", (downloaded, total));
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())
}

/// Background thread: a short while after start, then once a day, look for a new version.
fn start_update_checker(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(20));
        loop {
            let enabled = app
                .state::<AppState>()
                .settings
                .lock()
                .unwrap()
                .check_updates;
            if enabled {
                if let Ok(found) = tauri::async_runtime::block_on(find_update(&app)) {
                    let info = found.map(|u| to_info(&u));
                    *PENDING_UPDATE.lock().unwrap() = info.clone();
                    if let Some(info) = info {
                        let _ = app.emit("update-available", info);
                    }
                }
            }
            std::thread::sleep(Duration::from_secs(24 * 3600));
        }
    });
}

/// Windows accent color as "#rrggbb", or None when it can't be read (the UI keeps its default blue).
#[tauri::command]
fn get_accent_color() -> Option<String> {
    let key = w!("Software\\Microsoft\\Windows\\DWM");

    // AccentColor is stored as 0xAABBGGRR (channels reversed)
    if let Some(v) = read_dword(key, w!("AccentColor")) {
        return Some(format!(
            "#{:02x}{:02x}{:02x}",
            v & 0xFF,
            (v >> 8) & 0xFF,
            (v >> 16) & 0xFF
        ));
    }
    // Fallback: ColorizationColor, stored as 0xAARRGGBB
    read_dword(key, w!("ColorizationColor")).map(|v| {
        format!(
            "#{:02x}{:02x}{:02x}",
            (v >> 16) & 0xFF,
            (v >> 8) & 0xFF,
            v & 0xFF
        )
    })
}

#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(enabled: bool, app: tauri::AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let _ = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    manager.is_enabled().unwrap_or(false)
}

#[tauri::command]
fn is_window_visible() -> bool {
    WINDOW_VISIBLE.load(Ordering::Relaxed)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    clean_own_memory();

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            // Windows starts us with this flag at login, so we can stay in the tray quietly.
            Some(vec!["--minimized"]),
        ))
        .setup(|app| {
            use tauri_plugin_autostart::ManagerExt;

            // Settings live in %APPDATA%\<identifier>\settings.json
            let config_dir = app.path().app_config_dir()?;
            app.manage(AppState::load(config_dir.join("settings.json")));
            app.manage(HistoryState::load(config_dir.join("history.json")));

            // The updater is added here, not in the builder chain, so a missing or broken
            // entry in tauri.conf.json turns off updates only and the app still starts.
            let updater_ok = app
                .handle()
                .plugin(tauri_plugin_updater::Builder::new().build())
                .is_ok();
            UPDATER_READY.store(updater_ok, Ordering::Relaxed);

            // Only on the very first run, start with Windows by default.
            // After onboarding the user's own choice is never overridden.
            let first_run = !app.state::<AppState>().settings.lock().unwrap().onboarded;
            if first_run {
                let _ = app.autolaunch().enable();
            }
            smart::start_auto_cleaner(app.handle().clone());
            start_history_sampler(app.handle().clone());
            start_self_trimmer();
            start_update_checker(app.handle().clone());

            // No window exists at startup ("create": false in tauri.conf.json).
            // With --minimized (login start) we never build one, so WebView2 costs 0 MB.
            let start_hidden = std::env::args().any(|a| a == "--minimized");
            if start_hidden {
                WINDOW_VISIBLE.store(false, Ordering::Relaxed);
            } else {
                show_main_window(app.handle());
            }

            let language = app
                .state::<AppState>()
                .settings
                .lock()
                .unwrap()
                .language
                .clone();
            let (show_text, quit_text) = tray_texts(&language);
            let show_item = MenuItem::with_id(app, "show", show_text, true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", quit_text, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            app.manage(TrayMenu {
                show: show_item.clone(),
                quit: quit_item.clone(),
            });

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("RAM Cleaner")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => {
                        app.state::<HistoryState>().save();
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // The window is really gone (X button, or minimize below). Rust threads keep running.
            tauri::WindowEvent::Destroyed => {
                publish_visibility(window.app_handle(), false);
                std::thread::spawn(|| {
                    // give the WebView2 processes a moment to exit, then trim what is left
                    std::thread::sleep(Duration::from_secs(2));
                    clean_own_memory();
                });
            }
            tauri::WindowEvent::Resized(_) => {
                // Minimizing arrives as a resize: destroy the window instead of keeping it minimized.
                if window.is_minimized().unwrap_or(false) {
                    let window = window.clone();
                    std::thread::spawn(move || {
                        let _ = window.destroy();
                    });
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_memory_info,
            get_processes,
            clean_all,
            clean_single,
            get_settings,
            save_settings,
            get_accent_color,
            get_autostart,
            set_autostart,
            is_window_visible,
            get_history,
            clear_history,
            get_app_version,
            check_for_update,
            get_pending_update,
            install_update,
            icons::get_app_icon
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // code == None means "the last window closed": stay alive in the tray.
            // The tray's Quit calls app.exit(0), which carries a code and goes through.
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}
