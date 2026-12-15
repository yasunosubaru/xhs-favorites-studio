//! Concurrent, resumable media downloader.
//!
//! Every file is probed for range support, then split into fixed-size parts
//! downloaded by several connections at once. Parts live under the system temp
//! directory keyed by a stable hash, so an interrupted download resumes where
//! it stopped on the next run. Progress is pushed to the UI as Tauri events.

use crate::models::{DownloadOptions, DownloadProgress, NoteItem};
use crate::source;
use futures_util::StreamExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

pub fn start_batch(
    app: AppHandle,
    batch_id: String,
    items: Vec<NoteItem>,
    options: DownloadOptions,
    cancel: Arc<AtomicBool>,
) {
    tauri::async_runtime::spawn(async move {
        let limit = options.concurrency.clamp(1, 8);
        let semaphore = Arc::new(tokio::sync::Semaphore::new(limit));
        let mut handles = Vec::new();

        for (index, item) in items.into_iter().enumerate() {
            // Wait for a free slot before starting the next note.
            let permit = semaphore
                .clone()
                .acquire_owned()
                .await
                .expect("semaphore never closed");
            let app = app.clone();
            let batch = batch_id.clone();
            let options = options.clone();
            let cancel = cancel.clone();

            handles.push(tauri::async_runtime::spawn(async move {
                let _permit = permit;
                let task_id = format!("{batch}-{index:03}");
                let title = if item.title.is_empty() {
                    item.id.clone()
                } else {
                    item.title.clone()
                };
                emit(&app, DownloadProgress::new(&batch, &task_id, &title, "running"));

                match download_item(&app, &batch, &task_id, &title, &item, &options, &cancel).await {
                    Ok(total) => {
                        let status = if cancel.load(Ordering::SeqCst) {
                            "cancelled"
                        } else {
                            "done"
                        };
                        let mut progress = DownloadProgress::new(&batch, &task_id, &title, status);
                        progress.received = total;
                        progress.total = total;
                        emit(&app, progress);
                    }
                    Err(message) => {
                        let status = if cancel.load(Ordering::SeqCst) {
                            "cancelled"
                        } else {
                            "failed"
                        };
                        let mut progress = DownloadProgress::new(&batch, &task_id, &title, status);
                        progress.message = message;
                        emit(&app, progress);
                    }
                }
            }));
        }

        for handle in handles {
            let _ = handle.await;
        }
    });
}

fn emit(app: &AppHandle, progress: DownloadProgress) {
    let _ = app.emit("download-progress", progress);
}

async fn download_item(
    app: &AppHandle,
    batch: &str,
    task_id: &str,
    title: &str,
    item: &NoteItem,
    options: &DownloadOptions,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let media = source::resolve_media(item, &options.cookie).await?;
    if media.is_empty() {
        return Err("没有可下载的媒体".to_string());
    }
    let dir = PathBuf::from(&options.output_dir);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("创建保存目录失败：{e}"))?;

    let base = safe_name(if item.title.is_empty() {
        &item.id
    } else {
        &item.title
    });
    let count = media.len();
    let mut total = 0u64;

    for (index, url) in media.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        let ext = guess_ext(url, item.is_video());
        let name = if count > 1 {
            format!("{base}_{:02}.{ext}", index + 1)
        } else {
            format!("{base}.{ext}")
        };
        let dest = dir.join(name);
        total += download_file(app, batch, task_id, title, url, &dest, options, cancel).await?;
    }
    Ok(total)
}

async fn download_file(
    app: &AppHandle,
    batch: &str,
    task_id: &str,
    title: &str,
    url: &str,
    dest: &Path,
    options: &DownloadOptions,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;

    // Probe: one byte tells us the total size and whether ranges work.
    let probe = client
        .get(url)
        .header("range", "bytes=0-0")
        .send()
        .await
        .map_err(|e| format!("请求媒体地址失败：{e}"))?;
    let status = probe.status();
    if !(status.is_success() || status.as_u16() == 206) {
        return Err(format!("媒体地址返回 HTTP {status}"));
    }
    let total = probe
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit('/').next())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .or_else(|| {
            probe
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse().ok())
        })
        .unwrap_or(0);
    let ranges = probe
        .headers()
        .get("accept-ranges")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("bytes"))
        .unwrap_or(status.as_u16() == 206);
    drop(probe);

    if !ranges || total == 0 || total < 512 * 1024 {
        return stream_download(app, batch, task_id, title, url, dest, total, cancel).await;
    }
    chunked_download(app, batch, task_id, title, url, dest, total, options, cancel).await
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

async fn stream_download(
    app: &AppHandle,
    batch: &str,
    task_id: &str,
    title: &str,
    url: &str,
    dest: &Path,
    total_hint: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let part = with_suffix(dest, ".part");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载请求失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载返回 HTTP {}", response.status()));
    }
    let total = response.content_length().unwrap_or(total_hint);
    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|e| format!("创建文件失败：{e}"))?;
    let mut stream = response.bytes_stream();
    let mut received = 0u64;
    let mut last_emit = Instant::now();
    let mut last_bytes = 0u64;

    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        let chunk = chunk.map_err(|e| format!("下载中断：{e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("写入失败：{e}"))?;
        received += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(400) {
            let speed =
                ((received - last_bytes) as f64 / last_emit.elapsed().as_secs_f64()) as u64;
            let mut progress = DownloadProgress::new(batch, task_id, title, "running");
            progress.received = received;
            progress.total = total;
            progress.speed_bps = speed;
            emit(app, progress);
            last_emit = Instant::now();
            last_bytes = received;
        }
    }
    file.flush().await.map_err(|e| format!("写入失败：{e}"))?;
    drop(file);

    let dest = unique_dest(dest).await;
    tokio::fs::rename(&part, &dest)
        .await
        .map_err(|e| format!("保存文件失败：{e}"))?;
    Ok(received)
}

fn short_hash(text: &str) -> u64 {
    let mut hash = 1469598103934665603u64;
    for byte in text.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    hash
}

fn part_path(dir: &Path, index: usize) -> PathBuf {
    dir.join(format!("{index:05}.part"))
}

async fn chunked_download(
    app: &AppHandle,
    batch: &str,
    task_id: &str,
    title: &str,
    url: &str,
    dest: &Path,
    total: u64,
    options: &DownloadOptions,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let chunk = options.chunk_size.max(256 * 1024);
    let count = total.div_ceil(chunk) as usize;
    let parts_dir = std::env::temp_dir()
        .join("xhs-favorites-studio")
        .join("parts")
        .join(format!("{:016x}", short_hash(url)));
    tokio::fs::create_dir_all(&parts_dir)
        .await
        .map_err(|e| format!("创建分段目录失败：{e}"))?;

    let received = Arc::new(AtomicU64::new(0));
    let mut existing = vec![0u64; count];
    for index in 0..count {
        let expected = part_len(index, chunk, total);
        let have = tokio::fs::metadata(part_path(&parts_dir, index))
            .await
            .map(|m| m.len().min(expected))
            .unwrap_or(0);
        existing[index] = have;
        received.fetch_add(have, Ordering::Relaxed);
    }

    let connection_limit = Arc::new(tokio::sync::Semaphore::new(options.threads.clamp(1, 16)));
    let mut workers = Vec::with_capacity(count);
    for index in 0..count {
        let start = index as u64 * chunk;
        let end = ((index as u64 + 1) * chunk).min(total) - 1;
        let url = url.to_string();
        let part = part_path(&parts_dir, index);
        let have = existing[index];
        let received = received.clone();
        let cancel = cancel.clone();
        let connection_limit = connection_limit.clone();
        workers.push(tokio::spawn(async move {
            let _slot = connection_limit.acquire_owned().await;
            download_part(&url, &part, start, end, have, received, cancel).await
        }));
    }

    let mut last = received.load(Ordering::Relaxed);
    let mut last_time = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let now = received.load(Ordering::Relaxed);
        let speed = ((now.saturating_sub(last)) as f64 / last_time.elapsed().as_secs_f64()) as u64;
        let mut progress = DownloadProgress::new(batch, task_id, title, "running");
        progress.received = now;
        progress.total = total;
        progress.speed_bps = speed;
        emit(app, progress);
        last = now;
        last_time = Instant::now();
        if workers.iter().all(|w| w.is_finished()) {
            break;
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }
    }

    let mut failure: Option<String> = None;
    for worker in workers {
        match worker.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                failure.get_or_insert(error);
            }
            Err(error) => {
                failure.get_or_insert(format!("下载线程失败：{error}"));
            }
        }
    }
    if cancel.load(Ordering::SeqCst) {
        return Err("已取消".to_string());
    }
    if let Some(error) = failure {
        return Err(error);
    }

    // Merge the parts in order into the final file.
    let dest = unique_dest(dest).await;
    let mut output = tokio::fs::File::create(&dest)
        .await
        .map_err(|e| format!("创建目标文件失败：{e}"))?;
    for index in 0..count {
        let mut part = tokio::fs::File::open(part_path(&parts_dir, index))
            .await
            .map_err(|e| format!("读取分段失败：{e}"))?;
        tokio::io::copy(&mut part, &mut output)
            .await
            .map_err(|e| format!("合并分段失败：{e}"))?;
    }
    output
        .flush()
        .await
        .map_err(|e| format!("写入目标文件失败：{e}"))?;
    Ok(total)
}

fn part_len(index: usize, chunk: u64, total: u64) -> u64 {
    let start = index as u64 * chunk;
    (total - start).min(chunk)
}

async fn download_part(
    url: &str,
    part: &Path,
    start: u64,
    end: u64,
    have: u64,
    received: Arc<AtomicU64>,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;
    let mut position = start + have;
    let mut attempts = 0u32;

    while position <= end {
        if cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        let range = format!("bytes={position}-{end}");
        match client.get(url).header("range", range).send().await {
            Ok(response) if response.status().as_u16() == 206 => {
                attempts = 0;
                let mut stream = response.bytes_stream();
                let mut file = tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(part)
                    .await
                    .map_err(|e| format!("打开分段文件失败：{e}"))?;
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|e| format!("分段下载中断：{e}"))?;
                    file.write_all(&chunk)
                        .await
                        .map_err(|e| format!("写入分段失败：{e}"))?;
                    position += chunk.len() as u64;
                    received.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消".to_string());
                    }
                }
                file.flush()
                    .await
                    .map_err(|e| format!("写入分段失败：{e}"))?;
            }
            Ok(response) => {
                attempts += 1;
                if attempts > 3 {
                    return Err(format!("分段请求返回 HTTP {}", response.status()));
                }
                tokio::time::sleep(Duration::from_secs(attempts as u64)).await;
            }
            Err(error) => {
                attempts += 1;
                if attempts > 3 {
                    return Err(format!("分段请求失败：{error}"));
                }
                tokio::time::sleep(Duration::from_secs(attempts as u64)).await;
            }
        }
    }
    Ok(())
}

async fn unique_dest(dest: &Path) -> PathBuf {
    if tokio::fs::metadata(dest).await.is_err() {
        return dest.to_path_buf();
    }
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let stem = dest
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let ext = dest.extension().and_then(|s| s.to_str()).unwrap_or("");
    for index in 1..1000 {
        let name = if ext.is_empty() {
            format!("{stem} ({index})")
        } else {
            format!("{stem} ({index}).{ext}")
        };
        let candidate = parent.join(name);
        if tokio::fs::metadata(&candidate).await.is_err() {
            return candidate;
        }
    }
    dest.to_path_buf()
}

fn safe_name(input: &str) -> String {
    let mut out = String::new();
    for ch in input.chars() {
        if out.chars().count() >= 90 {
            break;
        }
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "note".to_string()
    } else {
        trimmed.to_string()
    }
}

fn guess_ext(url: &str, video: bool) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" => "mp4",
        "m4a" => "m4a",
        "mov" => "mov",
        "jpg" | "jpeg" => "jpg",
        "png" => "png",
        "webp" => "webp",
        "gif" => "gif",
        "avif" => "avif",
        _ => {
            if video {
                "mp4"
            } else {
                "jpg"
            }
        }
    }
}
