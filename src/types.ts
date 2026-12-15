export interface NoteItem {
  id: string;
  title: string;
  author: string;
  cover: string;
  note_type: string; // "video" | "normal"
  url: string;
  xsec_token: string;
  video_url?: string | null;
  media: string[];
}

export interface FetchPayload {
  url: string;
  cookie: string;
  headers: string; // JSON object of request headers
  max: number;
  cursor?: string;
}

export interface StoredSettings {
  cookie: string;
  headers: string;
  output_dir: string;
}

export interface FetchResult {
  notes: NoteItem[];
  next_cursor: string | null;
  has_more: boolean;
  warning: string | null;
}

export interface DownloadOptions {
  output_dir: string;
  concurrency: number;
  chunk_size: number;
  threads: number;
}

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface DownloadProgress {
  batch_id: string;
  task_id: string;
  title: string;
  received: number;
  total: number;
  speed_bps: number;
  status: TaskStatus;
  message: string;
}
