import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { DownloadProgress, FetchResult, NoteItem, StoredSettings } from "./types";

const DEMO_EXPORT = JSON.stringify(
  {
    items: [
      {
        note_id: "demo0001",
        title: "演示：一杯手冲咖啡的全过程",
        author: "演示作者",
        cover: "",
        note_type: "video",
        url: "https://www.xiaohongshu.com/explore/demo0001",
        xsec_token: "demo",
      },
      {
        note_id: "demo0002",
        title: "演示：城市散步图集",
        author: "演示作者",
        cover: "",
        note_type: "normal",
        url: "https://www.xiaohongshu.com/explore/demo0002",
        xsec_token: "demo",
      },
      {
        note_id: "demo0003",
        title: "演示：周末做面包",
        author: "演示作者",
        cover: "",
        note_type: "video",
        url: "https://www.xiaohongshu.com/explore/demo0003",
        xsec_token: "demo",
      },
    ],
  },
  null,
  2,
);

interface PreviewState {
  note: NoteItem;
  media: string[];
  loading: boolean;
}

function formatBytes(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function windowAction(action: "minimize" | "close"): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  if (action === "minimize") await win.minimize();
  else await win.close();
}

function looksLikeVideo(url: string): boolean {
  return /\.(mp4|m3u8|mov|webm)(\?|$)/i.test(url) || url.includes("/stream/");
}

export default function App() {
  const [accountUrl, setAccountUrl] = useState("");
  const [cookie, setCookie] = useState("");
  const [headers, setHeaders] = useState("");
  const [maxItems, setMaxItems] = useState(60);
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "video" | "normal">("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [outDir, setOutDir] = useState("");
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [busy, setBusy] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [rememberCookie, setRememberCookie] = useState(false);
  const unlistenRef = useRef<UnlistenFn | null>(null);

  useEffect(() => {
    if (isTauri()) {
      invoke<string>("default_download_dir").then(setOutDir).catch(() => {});
      invoke<StoredSettings>("load_settings")
        .then((stored) => {
          if (stored.cookie) {
            setCookie(stored.cookie);
            setRememberCookie(true);
          }
          if (stored.headers) setHeaders(stored.headers);
          if (stored.output_dir) setOutDir(stored.output_dir);
        })
        .catch(() => {});
    }
    let unlisten: UnlistenFn | undefined;
    if (isTauri()) {
      listen<DownloadProgress>("download-progress", (event) => {
        setProgress((prev) => ({ ...prev, [event.payload.task_id]: event.payload }));
      }).then((fn) => {
        unlisten = fn;
        unlistenRef.current = fn;
      });
    }
    return () => {
      unlisten?.();
      unlistenRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: UnlistenFn | undefined;
    listen<string>("xhs-exported", async (event) => {
      try {
        const parsed = await invoke<NoteItem[]>("parse_export", { text: event.payload });
        setNotes(parsed);
        setSelected(new Set());
        setCursor(null);
        setHasMore(false);
        setToast(`从小红书导出 ${parsed.length} 条收藏`);
      } catch (error) {
        setToast(String(error));
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!preview) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setPreview(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  const searchedNotes = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return notes;
    return notes.filter((n) =>
      [n.title, n.author, n.id].some((field) => field.toLowerCase().includes(keyword)),
    );
  }, [notes, search]);

  const visibleNotes = useMemo(() => {
    if (filter === "all") return searchedNotes;
    return searchedNotes.filter((n) =>
      filter === "video" ? n.note_type === "video" : n.note_type !== "video",
    );
  }, [searchedNotes, filter]);

  const selectedNotes = useMemo(() => notes.filter((n) => selected.has(n.id)), [notes, selected]);
  const selectedOutsideFilter = useMemo(
    () => selectedNotes.filter((n) => !visibleNotes.some((v) => v.id === n.id)).length,
    [selectedNotes, visibleNotes],
  );

  const queueItems = useMemo(
    () =>
      Object.values(progress).sort((a, b) =>
        a.batch_id === b.batch_id ? a.task_id.localeCompare(b.task_id) : b.batch_id.localeCompare(a.batch_id),
      ),
    [progress],
  );
  const running = queueItems.filter((q) => q.status === "running" || q.status === "queued").length;
  const finished = queueItems.filter((q) => q.status === "done").length;

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAllVisible() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const n of visibleNotes) next.add(n.id);
      return next;
    });
  }

  function mergeNotes(incoming: NoteItem[]) {
    setNotes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      for (const note of incoming) byId.set(note.id, note);
      return Array.from(byId.values());
    });
  }

  async function fetchFavorites(more = false) {
    if (!accountUrl.trim() && !more) {
      setToast("先粘贴你的小红书主页链接");
      return;
    }
    setBusy(true);
    setWarning(null);
    try {
      const res = await invoke<FetchResult>("fetch_favorites", {
        payload: {
          url: accountUrl,
          cookie,
          headers,
          max: maxItems,
          cursor: more && cursor ? cursor : "",
        },
      });
      if (more) mergeNotes(res.notes);
      else {
        setNotes(res.notes);
        setSelected(new Set());
      }
      setCursor(res.next_cursor);
      setHasMore(res.has_more);
      setWarning(res.warning);
      setToast(more ? `又拉取到 ${res.notes.length} 条` : `拉取到 ${res.notes.length} 条笔记`);
    } catch (error) {
      setToast(String(error));
    } finally {
      setBusy(false);
    }
  }

  async function openLogin() {
    try {
      await invoke("open_xhs_login");
      setToast("已打开登录窗口：登录后点页面左上角的「导出收藏 → 工作台」");
    } catch (error) {
      setToast(String(error));
    }
  }

  async function importNotes() {
    setBusy(true);
    try {
      const parsed = await invoke<NoteItem[]>("parse_export", { text: importText });
      setNotes(parsed);
      setSelected(new Set());
      setCursor(null);
      setHasMore(false);
      setImportOpen(false);
      setToast(`导入 ${parsed.length} 条笔记`);
    } catch (error) {
      setToast(String(error));
    } finally {
      setBusy(false);
    }
  }

  async function enqueue(items: NoteItem[]) {
    if (!items.length) {
      setToast("先勾选要下载的视频");
      return;
    }
    try {
      const id = await invoke<string>("start_download", {
        items,
        options: { output_dir: outDir, concurrency: 3, chunk_size: 2097152, threads: 4, cookie },
      });
      setBatchId(id);
      setToast(`已加入下载队列：${items.length} 个任务`);
    } catch (error) {
      setToast(String(error));
    }
  }

  function invertSelection() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const note of visibleNotes) {
        if (next.has(note.id)) next.delete(note.id);
        else next.add(note.id);
      }
      return next;
    });
  }

  async function cancelBatch() {
    if (!batchId) return;
    await invoke("cancel_batch", { batchId }).catch((e) => setToast(String(e)));
  }

  async function openUrl(url: string) {
    if (!url) return;
    await invoke("open_url", { url }).catch((e) => setToast(String(e)));
  }

  async function openFolder() {
    await invoke("open_path", { path: outDir }).catch((e) => setToast(String(e)));
  }

  async function openPreview(note: NoteItem) {
    setPreview({ note, media: [], loading: true });
    try {
      const media = await invoke<string[]>("resolve_preview", { item: note, cookie });
      setPreview({ note, media, loading: false });
    } catch (error) {
      setPreview({ note, media: [], loading: false });
      setToast(String(error));
    }
  }

  async function saveSettings(clear = false) {
    const settings: StoredSettings = {
      cookie: clear || !rememberCookie ? "" : cookie,
      headers,
      output_dir: outDir,
    };
    try {
      await invoke("save_settings", { settings });
      setToast(clear ? "已清除保存的 Cookie" : "设置已保存");
      if (clear) {
        setRememberCookie(false);
        setCookie("");
      }
    } catch (error) {
      setToast(String(error));
    }
  }

  return (
    <div className="app">
      <div className="aurora" aria-hidden="true" />

      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <span className="brand-dot" />
          <span>小红书收藏工作台</span>
          <span className="brand-sub">Liquid Glass · Rust</span>
        </div>
        <div className="window-actions">
          <button className="win-btn" onClick={() => windowAction("minimize")} aria-label="最小化">
            &#8211;
          </button>
          <button className="win-btn danger" onClick={() => windowAction("close")} aria-label="关闭">
            &#215;
          </button>
        </div>
      </header>

      <section className="hero glass">
        <div className="hero-copy">
          <h1>导入你的收藏，预览，然后挑选视频。</h1>
          <p>粘贴你的小红书主页链接，Cookie 只保存在本机。</p>
        </div>
        <div className="hero-row">
          <input
            className="input grow"
            placeholder="https://www.xiaohongshu.com/user/profile/..."
            value={accountUrl}
            onChange={(e) => setAccountUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && fetchFavorites()}
          />
          <button className="btn primary" onClick={openLogin}>
            登录小红书拉取
          </button>
          <button className="btn ghost" onClick={() => fetchFavorites()} disabled={busy}>
            {busy ? "拉取中…" : "拉取收藏夹"}
          </button>
          <button className="btn ghost" onClick={() => setImportOpen((v) => !v)}>
            导入 JSON / 链接
          </button>
          <button className="btn ghost" onClick={() => setShowSettings((v) => !v)}>
            设置
          </button>
        </div>

        {importOpen && (
          <div className="import-panel">
            <textarea
              className="textarea"
              rows={5}
              placeholder="粘贴收藏导出 JSON，或每行一条小红书链接"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="row gap">
              <button className="btn primary" onClick={importNotes} disabled={busy || !importText.trim()}>
                导入
              </button>
              <button className="btn ghost" onClick={() => setImportText(DEMO_EXPORT)}>
                填入演示数据
              </button>
            </div>
          </div>
        )}

        {showSettings && (
          <div className="settings-panel">
            <label className="field">
              <span>Cookie（仅本机使用）</span>
              <textarea className="textarea" rows={3} value={cookie} onChange={(e) => setCookie(e.target.value)} placeholder="a1=...; web_session=..." />
            </label>
            <label className="field">
              <span>额外请求头 JSON（可选，从浏览器开发者工具复制）</span>
              <textarea className="textarea" rows={3} value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder='{"x-s":"...","x-t":"..."}' />
            </label>
            <label className="field inline">
              <span>最多拉取</span>
              <input className="input short" type="number" min={1} max={1000} value={maxItems} onChange={(e) => setMaxItems(Number(e.target.value) || 60)} />
              <label className="checkline">
                <input type="checkbox" checked={rememberCookie} onChange={(e) => setRememberCookie(e.target.checked)} />
                记住 Cookie
              </label>
            </label>
            <div className="row gap">
              <button className="btn primary small" onClick={() => saveSettings()}>
                保存设置
              </button>
              <button className="btn ghost small" onClick={() => saveSettings(true)}>
                清除已保存 Cookie
              </button>
            </div>
            <div className="hint">小红书对未签名请求有风控。拉取失败时，用浏览器脚本导出 JSON 再导入即可。</div>
          </div>
        )}

        {warning && <div className="warning">{warning}</div>}
      </section>

      <div className="workspace">
        <main className="main-column">
          <div className="toolbar glass-thin">
            <div className="chips">
              {(
                [
                  ["all", `全部 ${notes.length}`],
                  ["video", `视频 ${notes.filter((n) => n.note_type === "video").length}`],
                  ["normal", `图文 ${notes.filter((n) => n.note_type !== "video").length}`],
                ] as const
              ).map(([key, label]) => (
                <button key={key} className={`chip ${filter === key ? "active" : ""}`} onClick={() => setFilter(key)}>
                  {label}
                </button>
              ))}
            </div>
            <input className="input search" placeholder="搜索标题 / 作者 / ID" value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className="row gap">
              <button className="btn ghost small" onClick={selectAllVisible}>
                全选当前
              </button>
              <button className="btn ghost small" onClick={invertSelection}>
                反选当前
              </button>
              <button className="btn ghost small" onClick={() => setSelected(new Set())}>
                清空
              </button>
            </div>
          </div>

          {selected.size > 0 && (
            <div className="selection-bar glass-thin">
              已选 <strong>{selected.size}</strong> 项
              {selectedOutsideFilter > 0 && <span className="muted">（其中 {selectedOutsideFilter} 项在当前筛选外）</span>}
            </div>
          )}

          {visibleNotes.length === 0 ? (
            <div className="empty glass">
              <div className="empty-icon">✦</div>
              <p>还没有收藏。粘贴主页链接拉取，或导入导出文件。</p>
            </div>
          ) : (
            <div className="grid">
              {visibleNotes.map((note) => (
                <label key={note.id} className={`card glass ${selected.has(note.id) ? "selected" : ""}`}>
                  <input type="checkbox" checked={selected.has(note.id)} onChange={() => toggle(note.id)} />
                  <div className="cover" style={note.cover ? { backgroundImage: `url(${note.cover})` } : undefined}>
                    {!note.cover && <span className="cover-placeholder">🖼</span>}
                    {note.note_type === "video" && <span className="badge">视频</span>}
                    <div className="card-actions">
                      <button
                        className="mini-btn"
                        title="预览"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openPreview(note);
                        }}
                      >
                        ▶
                      </button>
                      <button
                        className="mini-btn"
                        title="在浏览器中打开"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openUrl(note.url);
                        }}
                      >
                        ↗
                      </button>
                      <button
                        className="mini-btn"
                        title="立即下载这一条"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          enqueue([note]);
                        }}
                      >
                        ⬇
                      </button>
                    </div>
                  </div>
                  <div className="card-body">
                    <div className="card-title" title={note.title}>
                      {note.title || note.id}
                    </div>
                    <div className="card-meta">{note.author || "未知作者"}</div>
                  </div>
                  <span className="check" aria-hidden="true">
                    {selected.has(note.id) ? "✓" : ""}
                  </span>
                </label>
              ))}
            </div>
          )}

          {hasMore && (
            <button className="btn ghost load-more" onClick={() => fetchFavorites(true)} disabled={busy}>
              {busy ? "加载中…" : "加载更多"}
            </button>
          )}
        </main>

        <aside className="side-column glass">
          <div className="side-head">
            <h2>下载队列</h2>
            {running > 0 && <span className="pill">{running} 进行中</span>}
          </div>
          <label className="field">
            <span>保存目录</span>
            <input className="input" value={outDir} onChange={(e) => setOutDir(e.target.value)} />
          </label>
          <div className="row gap">
            <button className="btn primary grow" onClick={() => enqueue(selectedNotes)} disabled={!selectedNotes.length}>
              下载所选（{selectedNotes.length}）
            </button>
            <button className="btn ghost" onClick={cancelBatch} disabled={!batchId}>
              取消
            </button>
          </div>
          <button className="btn ghost small" onClick={openFolder}>
            打开下载文件夹
          </button>
          <div className="queue">
            {queueItems.length === 0 && <div className="queue-empty">队列还是空的。</div>}
            {queueItems.map((item) => {
              const pct = item.total > 0 ? Math.min(100, (item.received / item.total) * 100) : 0;
              return (
                <div key={item.task_id} className={`queue-item ${item.status}`}>
                  <div className="queue-title" title={item.title}>
                    {item.title || item.task_id}
                  </div>
                  <div className="progress">
                    <div className="progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="queue-meta">
                    <span>{item.status === "running" ? `${pct.toFixed(1)}%` : item.status}</span>
                    <span>
                      {formatBytes(item.received)} / {formatBytes(item.total)} · {formatBytes(item.speed_bps)}/s
                    </span>
                  </div>
                  {item.message && <div className="queue-error">{item.message}</div>}
                </div>
              );
            })}
          </div>
          {finished > 0 && <div className="hint">已完成 {finished} 项。</div>}
        </aside>
      </div>

      {preview && (
        <div className="modal-mask" onClick={() => setPreview(null)}>
          <div className="modal glass" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title" title={preview.note.title}>
                {preview.note.title || preview.note.id}
              </div>
              <button className="win-btn" onClick={() => setPreview(null)} aria-label="关闭">
                &#215;
              </button>
            </div>
            {preview.loading ? (
              <div className="modal-body muted">正在解析媒体地址…</div>
            ) : preview.media.length === 0 ? (
              <div className="modal-body muted">没有可预览的媒体。</div>
            ) : looksLikeVideo(preview.media[0]) ? (
              <video className="preview-video" src={preview.media[0]} controls autoPlay />
            ) : (
              <div className="preview-gallery">
                {preview.media.map((url) => (
                  <img key={url} src={url} alt="" loading="lazy" />
                ))}
              </div>
            )}
            <div className="modal-foot">
              <button className="btn ghost small" onClick={() => openUrl(preview.note.url)}>
                在浏览器中打开
              </button>
              <button
                className="btn primary small"
                onClick={() => {
                  toggle(preview.note.id);
                  setPreview(null);
                }}
              >
                {selected.has(preview.note.id) ? "取消选择" : "选中这条"}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  );
}
