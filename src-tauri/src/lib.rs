mod downloader;
mod models;
mod source;

use models::{DownloadOptions, FetchPayload, FetchResult, NoteItem};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

const XHS_INJECT_JS: &str = include_str!("xhs_inject.js");

#[derive(Default)]
struct AppState {
    batches: Mutex<HashMap<String, Arc<AtomicBool>>>,
    counter: AtomicU64,
}

#[tauri::command]
async fn fetch_favorites(payload: FetchPayload) -> Result<FetchResult, String> {
    source::fetch_favorites(payload).await
}

#[tauri::command]
fn parse_export(text: String) -> Result<Vec<NoteItem>, String> {
    source::parse_export(&text)
}

/// Resolve the playable media URL(s) of one note without downloading, so the
/// UI can show an inline video / image preview.
#[tauri::command]
async fn resolve_preview(item: NoteItem, cookie: String) -> Result<Vec<String>, String> {
    source::resolve_media(&item, &cookie).await
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("仅支持 http(s) 链接".to_string());
    }
    open_target(&url)
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !path.exists() {
        return Err(format!("路径不存在：{}", path.display()));
    }
    open_target(&path.to_string_lossy())
}

fn open_target(target: &str) -> Result<(), String> {    #[cfg(target_os = "windows")]
    let command = {
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", target]);
        cmd
    };
    #[cfg(target_os = "macos")]
    let command = {
        let mut cmd = std::process::Command::new("open");
        cmd.arg(target);
        cmd
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let command = {
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(target);
        cmd
    };
    let mut command = command;
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("打开失败：{e}"))
}

/// Opens (or focuses) an in-app login window for Xiaohongshu. The injected
/// script adds an export button; exported links come back through the
/// `xhsstudio://export` scheme and are forwarded to the main window as the
/// `xhs-exported` event.
#[tauri::command]
async fn open_xhs_login(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("xhs-login") {
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    let url: tauri::Url = "https://www.xiaohongshu.com/"
        .parse()
        .map_err(|e| format!("无效 URL：{e}"))?;
    let acc: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let app_for_nav = app.clone();
    let builder = WebviewWindowBuilder::new(&app, "xhs-login", WebviewUrl::External(url))
        .title("登录小红书 · 导出收藏")
        .inner_size(1280.0, 900.0)
        .min_inner_size(880.0, 600.0)
        .initialization_script(XHS_INJECT_JS)
        .on_navigation(move |url| {
            if url.scheme() != "xhsstudio" {
                return true;
            }
            let mut seq: usize = 0;
            let mut total: usize = 0;
            let mut is_final = false;
            let mut links = String::new();
            for (k, v) in url.query_pairs() {
                match k.as_ref() {
                    "seq" => seq = v.parse().unwrap_or(0),
                    "total" => total = v.parse().unwrap_or(0),
                    "final" => is_final = v == "1",
                    "links" => links = v.to_string(),
                    _ => {}
                }
            }
            let mut guard = match acc.lock() {
                Ok(g) => g,
                Err(_) => return false,
            };
            if seq == 0 || guard.len() != total {
                guard.clear();
                guard.resize(total, None);
            }
            if total > 0 && seq < guard.len() {
                guard[seq] = Some(links);
            }
            if total > 0 && guard.iter().all(|c| c.is_some()) {
                let payload = guard.iter().flatten().cloned().collect::<Vec<_>>().join("");
                guard.clear();
                let _ = app_for_nav.emit_to("main", "xhs-exported", payload);
                if is_final {
                    if let Some(win) = app_for_nav.get_webview_window("xhs-login") {
                        let _ = win.hide();
                    }
                }
            }
            false
        });
    #[cfg(target_os = "windows")]
    let builder = if let Ok(dir) = app.path().app_local_data_dir() {
        builder.data_directory(dir.join("xhs-login-profile"))
    } else {
        builder
    };
    builder.build().map_err(|e| format!("打开登录窗口失败：{e}"))?;
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct StoredSettings {
    cookie: String,
    headers: String,
    output_dir: String,
}

fn settings_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("xhs-favorites-studio")
        .join("settings.json")
}

#[tauri::command]
fn load_settings() -> StoredSettings {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Saving empty strings clears the stored values without deleting the file.
#[tauri::command]
fn save_settings(settings: StoredSettings) -> Result<(), String> {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入配置失败：{e}"))
}

#[tauri::command]
fn default_download_dir() -> String {
    dirs::download_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("xhs-favorites")
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
fn start_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    items: Vec<NoteItem>,
    options: DownloadOptions,
) -> Result<String, String> {
    if items.is_empty() {
        return Err("没有选中的笔记".to_string());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let counter = state.counter.fetch_add(1, Ordering::SeqCst) + 1;
    let batch_id = format!("batch-{stamp}-{counter}");
    let cancel = Arc::new(AtomicBool::new(false));
    state
        .batches
        .lock()
        .map_err(|_| "状态锁定失败".to_string())?
        .insert(batch_id.clone(), cancel.clone());
    downloader::start_batch(app, batch_id.clone(), items, options, cancel);
    Ok(batch_id)
}

#[tauri::command]
fn cancel_batch(state: State<'_, AppState>, batch_id: String) -> Result<(), String> {
    let batches = state
        .batches
        .lock()
        .map_err(|_| "状态锁定失败".to_string())?;
    match batches.get(&batch_id) {
        Some(cancel) => {
            cancel.store(true, Ordering::SeqCst);
            Ok(())
        }
        None => Err("未知的下载批次".to_string()),
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            fetch_favorites,
            parse_export,
            resolve_preview,
            open_url,
            open_path,
            open_xhs_login,
            load_settings,
            save_settings,
            default_download_dir,
            start_download,
            cancel_batch
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
