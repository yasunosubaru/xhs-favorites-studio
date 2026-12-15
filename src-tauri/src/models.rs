use serde::{Deserialize, Serialize};

/// One saved note, normalized across every data source
/// (userscript export, link list or the favorites API).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteItem {
    #[serde(default, alias = "note_id", alias = "noteId")]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default, rename = "note_type", alias = "type")]
    pub note_type: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub xsec_token: String,
    #[serde(default)]
    pub video_url: Option<String>,
    #[serde(default)]
    pub media: Vec<String>,
}

impl NoteItem {
    pub fn normalize(mut self) -> Self {
        if self.id.is_empty() {
            self.id = crate::source::extract_note_id(&self.url).unwrap_or_default();
        }
        if self.url.is_empty() && !self.id.is_empty() {
            self.url = format!("https://www.xiaohongshu.com/explore/{}", self.id);
        }
        if self.note_type.is_empty() {
            self.note_type = if self.video_url.is_some() {
                "video".to_string()
            } else {
                "normal".to_string()
            };
        }
        if self.media.is_empty() {
            if let Some(video) = &self.video_url {
                self.media.push(video.clone());
            }
        }
        self
    }

    pub fn is_video(&self) -> bool {
        self.note_type.eq_ignore_ascii_case("video")
            || self.note_type == "视频"
            || self.video_url.is_some()
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct FetchPayload {
    pub url: String,
    #[serde(default)]
    pub cookie: String,
    /// Extra request headers as a JSON object, pasted from the browser devtools.
    #[serde(default)]
    pub headers: String,
    #[serde(default = "default_max")]
    pub max: u32,
    /// Continue paging from a previous result's `next_cursor`.
    #[serde(default)]
    pub cursor: String,
}

fn default_max() -> u32 {
    60
}

#[derive(Debug, Clone, Serialize)]
pub struct FetchResult {
    pub notes: Vec<NoteItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DownloadOptions {
    pub output_dir: String,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_chunk_size")]
    pub chunk_size: u64,
    #[serde(default = "default_threads")]
    pub threads: usize,
    #[serde(default)]
    pub cookie: String,
}

fn default_concurrency() -> usize {
    3
}
fn default_chunk_size() -> u64 {
    2 * 1024 * 1024
}
fn default_threads() -> usize {
    4
}

#[derive(Debug, Clone, Serialize)]
pub struct DownloadProgress {
    pub batch_id: String,
    pub task_id: String,
    pub title: String,
    pub received: u64,
    pub total: u64,
    pub speed_bps: u64,
    pub status: String,
    pub message: String,
}

impl DownloadProgress {
    pub fn new(batch_id: &str, task_id: &str, title: &str, status: &str) -> Self {
        Self {
            batch_id: batch_id.to_string(),
            task_id: task_id.to_string(),
            title: title.to_string(),
            received: 0,
            total: 0,
            speed_bps: 0,
            status: status.to_string(),
            message: String::new(),
        }
    }
}
