//! Data sources for saved notes.
//!
//! Three ways in:
//! 1. a userscript / third-party export (JSON) or a plain list of links;
//! 2. the favorites web API, when the caller supplies a Cookie and the
//!    signed headers the browser sent;
//! 3. the public note page, parsed for its embedded state, to resolve the
//!    actual video / image URLs at download time.

use crate::models::{FetchPayload, FetchResult, NoteItem};
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

const USER_AGENT_DESKTOP: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const USER_AGENT_MOBILE: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

fn note_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"/(?:explore|discovery/item)/([0-9a-zA-Z]{16,32})").unwrap())
}

fn profile_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"/user/profile/([0-9a-zA-Z]+)").unwrap())
}

fn token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[?&]xsec_token=([^&#]+)").unwrap())
}

pub fn extract_note_id(text: &str) -> Option<String> {
    note_id_re()
        .captures(text)
        .map(|caps| caps[1].to_string())
}

pub fn extract_user_id(text: &str) -> Option<String> {
    profile_id_re()
        .captures(text)
        .map(|caps| caps[1].to_string())
}

pub fn extract_xsec_token(text: &str) -> String {
    token_re()
        .captures(text)
        .map(|caps| caps[1].to_string())
        .unwrap_or_default()
}

fn note_from_link(link: &str) -> Option<NoteItem> {
    let link = link.trim();
    if link.is_empty() {
        return None;
    }
    let id = extract_note_id(link).unwrap_or_default();
    if id.is_empty() {
        return None;
    }
    Some(
        NoteItem {
            id,
            title: String::new(),
            author: String::new(),
            cover: String::new(),
            note_type: String::new(),
            url: link.to_string(),
            xsec_token: extract_xsec_token(link),
            video_url: None,
            media: Vec::new(),
        }
        .normalize(),
    )
}

/// Parse either a JSON export (`items` / `notes` / bare array) or a plain
/// list of links, one per line. Duplicate notes are removed by id.
pub fn parse_export(text: &str) -> Result<Vec<NoteItem>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("内容为空".to_string());
    }

    let mut notes: Vec<NoteItem> = Vec::new();

    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        let value: Value =
            serde_json::from_str(trimmed).map_err(|e| format!("JSON 解析失败：{e}"))?;
        let array = match &value {
            Value::Array(items) => items.clone(),
            Value::Object(map) => match map
                .get("items")
                .or_else(|| map.get("notes"))
                .or_else(|| map.get("data"))
            {
                Some(Value::Array(items)) => items.clone(),
                _ => vec![value.clone()],
            },
            _ => return Err("不支持的 JSON 结构".to_string()),
        };
        for entry in array {
            match serde_json::from_value::<NoteItem>(entry.clone()) {
                Ok(note) => {
                    let note = note.normalize();
                    if !note.id.is_empty() {
                        notes.push(note);
                    }
                }
                Err(_) => {
                    if let Value::String(link) = entry {
                        if let Some(note) = note_from_link(&link) {
                            notes.push(note);
                        }
                    }
                }
            }
        }
    } else {
        for line in trimmed.lines() {
            if let Some(note) = note_from_link(line) {
                notes.push(note);
            }
        }
    }

    let mut seen = HashSet::new();
    notes.retain(|n| seen.insert(n.id.clone()));
    if notes.is_empty() {
        return Err("没有识别到任何笔记链接或作品".to_string());
    }
    Ok(notes)
}

fn parse_headers(raw: &str) -> Result<Vec<(String, String)>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let value: Value = serde_json::from_str(raw).map_err(|e| format!("请求头 JSON 无效：{e}"))?;
    let Value::Object(map) = value else {
        return Err("请求头必须是 JSON 对象".to_string());
    };
    let mut out = Vec::new();
    for (key, val) in map {
        if let Value::String(val) = val {
            out.push((key, val));
        }
    }
    Ok(out)
}

fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn json_str(value: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(Value::String(text)) = value.get(*key) {
            if !text.is_empty() {
                return text.clone();
            }
        }
    }
    String::new()
}

fn note_from_api_card(card: &Value) -> NoteItem {
    let id = json_str(card, &["noteId", "note_id", "id"]);
    let title = json_str(card, &["displayTitle", "display_title", "title"]);
    let author = card
        .get("user")
        .map(|u| json_str(u, &["nickname", "nickName", "nick_name"]))
        .unwrap_or_default();
    let cover = card
        .get("cover")
        .map(|c| {
            json_str(
                c,
                &["urlDefault", "url_default", "urlPre", "url_pre", "url"],
            )
        })
        .unwrap_or_default();
    let note_type = json_str(card, &["type"]);
    let token = json_str(card, &["xsecToken", "xsec_token"]);
    NoteItem {
        id,
        title,
        author,
        cover,
        note_type,
        url: String::new(),
        xsec_token: token,
        video_url: None,
        media: Vec::new(),
    }
    .normalize()
}

/// Page through the favorites API. The endpoint is signed by the web client,
/// so the caller must paste the headers their browser sent; without them the
/// server answers with a refusal code which is surfaced as a warning.
pub async fn fetch_favorites(payload: FetchPayload) -> Result<FetchResult, String> {
    let user_id = extract_user_id(&payload.url).ok_or_else(|| {
        "无法从链接中识别用户 ID，请使用 https://www.xiaohongshu.com/user/profile/<id> 形式"
            .to_string()
    })?;
    if payload.cookie.trim().is_empty() {
        return Err("需要 Cookie：请在设置面板填入浏览器里的小红书 Cookie".to_string());
    }
    let extra_headers = parse_headers(&payload.headers)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;

    let mut cursor = payload.cursor.clone();
    let mut notes: Vec<NoteItem> = Vec::new();
    let mut warning = None;
    let mut has_more = true;
    let mut page = 0;
    let max = payload.max.max(1) as usize;

    while has_more && notes.len() < max && page < 50 {
        let url = format!(
            "https://edith.xiaohongshu.com/api/sns/web/v2/note/collect/page?num=30&cursor={}&user_id={}&image_formats=jpg,webp,avif",
            encode_component(&cursor),
            encode_component(&user_id)
        );
        let mut request = client
            .get(&url)
            .header("cookie", &payload.cookie)
            .header("user-agent", USER_AGENT_DESKTOP)
            .header("referer", "https://www.xiaohongshu.com/");
        for (key, value) in &extra_headers {
            request = request.header(key, value);
        }
        let response = request
            .send()
            .await
            .map_err(|e| format!("网络请求失败：{e}"))?;
        let status = response.status();
        let body: Value = response
            .json()
            .await
            .map_err(|e| format!("响应解析失败（HTTP {status}）：{e}"))?;
        let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 {
            let message = body
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("未知错误");
            warning = Some(format!(
                "小红书返回 code={code}：{message}。接口需要 x-s/x-t 签名请求头，请在设置里粘贴浏览器开发者工具中的完整请求头，或改用导出 JSON 导入。"
            ));
            break;
        }
        let data = body.get("data").cloned().unwrap_or(Value::Null);
        let items = data
            .get("notes")
            .or_else(|| data.get("items"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for entry in items {
            let card = entry.get("noteCard").unwrap_or(&entry);
            let note = note_from_api_card(card);
            if !note.id.is_empty() {
                notes.push(note);
            }
            if notes.len() >= max {
                break;
            }
        }
        has_more = data
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        cursor = data
            .get("cursor")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        page += 1;
        if cursor.is_empty() {
            break;
        }
    }

    if notes.is_empty() && warning.is_none() {
        warning = Some("没有拉取到收藏：可能账号没有公开收藏，或登录状态已失效。".to_string());
    }

    Ok(FetchResult {
        notes,
        next_cursor: if has_more { Some(cursor) } else { None },
        has_more,
        warning,
    })
}

fn find_key<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(map) => {
            if let Some(found) = map.get(key) {
                return Some(found);
            }
            map.values().find_map(|v| find_key(v, key))
        }
        Value::Array(items) => items.iter().find_map(|v| find_key(v, key)),
        _ => None,
    }
}

fn collect_strings(value: &Value, keys: &[&str], out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, val) in map {
                if keys.contains(&key.as_str()) {
                    match val {
                        Value::String(text) if text.starts_with("http") => out.push(text.clone()),
                        Value::Array(items) => {
                            for item in items {
                                if let Value::String(text) = item {
                                    if text.starts_with("http") {
                                        out.push(text.clone());
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                collect_strings(val, keys, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_strings(item, keys, out);
            }
        }
        _ => {}
    }
}

fn extract_embedded_state(html: &str) -> Option<Value> {
    for marker in ["window.__INITIAL_STATE__", "window.__SETUP_SERVER_STATE__"] {
        let Some(pos) = html.find(marker) else { continue };
        let rest = &html[pos + marker.len()..];
        let rest = rest.trim_start().trim_start_matches('=').trim_start();
        let end = rest.find("</script>").unwrap_or(rest.len());
        let raw = rest[..end].trim().trim_end_matches(';');
        // The page embeds bare `undefined` literals, which are not JSON.
        let cleaned = raw.replace("undefined", "null");
        if let Ok(value) = serde_json::from_str::<Value>(&cleaned) {
            return Some(value);
        }
    }
    None
}

fn dedupe(urls: &mut Vec<String>) {
    let mut seen = HashSet::new();
    urls.retain(|u| seen.insert(u.clone()));
}

/// A video note exposes several alternative streams (h264 / h265 / av1 plus
/// backup URLs). They are the same video, not separate files, so pick exactly
/// one - h264 first for broad player compatibility.
fn pick_video_stream(state: &Value) -> Option<String> {
    let mut videos = Vec::new();
    if let Some(streams) = find_key(state, "h264").and_then(Value::as_array) {
        for stream in streams {
            collect_strings(stream, &["masterUrl", "master_url"], &mut videos);
        }
    }
    if videos.is_empty() {
        collect_strings(state, &["masterUrl", "master_url"], &mut videos);
    }
    dedupe(&mut videos);
    videos.into_iter().next()
}

/// Resolve the media URLs of a note: use what the export already gave us,
/// otherwise load the note page and read the URLs out of its embedded state.
pub async fn resolve_media(item: &NoteItem, cookie: &str) -> Result<Vec<String>, String> {
    if !item.media.is_empty() {
        return Ok(item.media.clone());
    }
    if let Some(video) = &item.video_url {
        return Ok(vec![video.clone()]);
    }
    if item.url.is_empty() {
        return Err("笔记缺少链接".to_string());
    }
    let mut url = item.url.clone();
    if !item.xsec_token.is_empty() && !url.contains("xsec_token=") {
        let sep = if url.contains('?') { '&' } else { '?' };
        url = format!("{url}{sep}xsec_token={}&xsec_source=pc_share", item.xsec_token);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;
    let mut request = client
        .get(&url)
        .header("user-agent", USER_AGENT_MOBILE)
        .header("referer", "https://www.xiaohongshu.com/");
    if !cookie.trim().is_empty() {
        request = request.header("cookie", cookie);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("打开笔记页面失败：{e}"))?;
    let status = response.status();
    let html = response
        .text()
        .await
        .map_err(|e| format!("读取笔记页面失败：{e}"))?;
    let state = extract_embedded_state(&html).ok_or_else(|| {
        format!("笔记页面没有可解析的数据（HTTP {status}），可能需要登录 Cookie 或链接已失效")
    })?;

    if let Some(video) = pick_video_stream(&state) {
        return Ok(vec![video]);
    }

    let mut images = Vec::new();
    if let Some(list) = find_key(&state, "imageList").and_then(Value::as_array) {
        for image in list {
            collect_strings(image, &["urlDefault", "url_default", "urlPre", "url_pre"], &mut images);
        }
    }
    if images.is_empty() {
        collect_strings(&state, &["urlDefault", "url_default"], &mut images);
    }
    dedupe(&mut images);
    if images.is_empty() {
        return Err("页面里没有找到视频或图片地址".to_string());
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_note_id_and_token() {
        let link = "https://www.xiaohongshu.com/discovery/item/679594b5000000002803465c?xsec_token=ABaMgv0V&xsec_source=pc_share";
        assert_eq!(
            extract_note_id(link).as_deref(),
            Some("679594b5000000002803465c")
        );
        assert_eq!(extract_xsec_token(link), "ABaMgv0V");
    }

    #[test]
    fn extracts_user_id() {
        assert_eq!(
            extract_user_id("https://www.xiaohongshu.com/user/profile/661a90ce000000000700633d?tab=fav")
                .as_deref(),
            Some("661a90ce000000000700633d")
        );
    }

    #[test]
    fn parses_json_export() {
        let text = r#"{"items":[
            {"note_id":"679594b5000000002803465c","title":"演示","note_type":"video",
             "url":"https://www.xiaohongshu.com/explore/679594b5000000002803465c","xsec_token":"tok"}
        ]}"#;
        let notes = parse_export(text).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note_type, "video");
        assert!(notes[0].is_video());
    }

    #[test]
    fn parses_link_lines_and_dedupes() {
        let text = "https://www.xiaohongshu.com/explore/679594b5000000002803465c?xsec_token=A\n\
                    https://www.xiaohongshu.com/explore/679594b5000000002803465c?xsec_token=A\n";
        let notes = parse_export(text).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].xsec_token, "A");
    }

    #[test]
    fn reads_embedded_state_with_undefined() {
        let html = r#"<script>window.__INITIAL_STATE__={"note":{"video":{"media":{"stream":{"h264":[{"masterUrl":"https://example.com/a.mp4"}]}}}},"x":undefined}</script>"#;
        let state = extract_embedded_state(html).unwrap();
        let mut urls = Vec::new();
        collect_strings(&state, &["masterUrl"], &mut urls);
        assert_eq!(urls, vec!["https://example.com/a.mp4"]);
    }

    #[test]
    fn picks_one_h264_stream_over_alternatives() {
        let html = r#"<script>window.__INITIAL_STATE__={"note":{"video":{"media":{"stream":{
            "h264":[{"masterUrl":"https://example.com/h264.mp4"}],
            "h265":[{"masterUrl":"https://example.com/h265.mp4"}],
            "av1":[{"masterUrl":"https://example.com/av1.mp4"}]
        }}}}}</script>"#;
        let state = extract_embedded_state(html).unwrap();
        assert_eq!(
            pick_video_stream(&state).as_deref(),
            Some("https://example.com/h264.mp4")
        );
    }
}
