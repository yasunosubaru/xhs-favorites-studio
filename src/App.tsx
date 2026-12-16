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

type Page = "fetch" | "downloads" | "settings";
type DownloadTab = "running" | "completed";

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
  const [page, setPage] = useState<Page>("fetch");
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
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [toast, setToast] = useState<{ text: string; kind: "info" | "success" | "error" } | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [rememberCookie, setRememberCookie] = useState(false);
  const [downloadTab, setDownloadTab] = useState<DownloadTab>("running");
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
    if (!isTauri()) return;
    let unlisten: UnlistenFn | undefined;
    listen<string>("xhs-exported", async (event) => {
      try {
        const parsed = await invoke<NoteItem[]>("parse_export", { text: event.payload });
        setNotes(parsed);
        setSelected(new Set());
        setCursor(null);
        setHasMore(false);
        setPage("fetch");
        setToast({ text: `从小红书导出 ${parsed.length} 条收藏`, kind: "success" });
      } catch (error) {
        setToast({ text: String(error), kind: "error" });
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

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
  const videoCount = useMemo(() => notes.filter((n) => n.note_type === "video").length, [notes]);

  const queueItems = useMemo(
    () =>
      Object.values(progress).sort((a, b) =>
        a.batch_id === b.batch_id ? a.task_id.localeCompare(b.task_id) : b.batch_id.localeCompare(a.batch_id),
      ),
    [progress],
  );
  const runningItems = queueItems.filter((q) => q.status === "running" || q.status === "queued");
  const completedItems = queueItems.filter((q) => q.status === "done" || q.status === "failed" || q.status === "cancelled");
  const running = runningItems.length;
  const shownQueue = downloadTab === "running" ? runningItems : completedItems;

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

  function mergeNotes(incoming: NoteItem[]) {
    setNotes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      for (const note of incoming) byId.set(note.id, note);
      return Array.from(byId.values());
    });
  }

  async function fetchFavorites(more = false) {
    if (!accountUrl.trim() && !more) {
      setToast({ text: "先粘贴你的小红书主页链接", kind: "info" });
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
      setToast({ text: more ? `又拉取到 ${res.notes.length} 条` : `拉取到 ${res.notes.length} 条笔记`, kind: "success" });
    } catch (error) {
      setToast({ text: String(error), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function openLogin() {
    try {
      await invoke("open_xhs_login");
      setToast({ text: "已打开登录窗口：登录后点页面左上角的「导出收藏 → 工作台」", kind: "info" });
    } catch (error) {
      setToast({ text: String(error), kind: "error" });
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
      setToast({ text: `导入 ${parsed.length} 条笔记`, kind: "success" });
    } catch (error) {
      setToast({ text: String(error), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function enqueue(items: NoteItem[]) {
    if (!items.length) {
      setToast({ text: "先勾选要下载的视频", kind: "info" });
      return;
    }
    try {
      const id = await invoke<string>("start_download", {
        items,
        options: { output_dir: outDir, concurrency: 3, chunk_size: 2097152, threads: 4, cookie },
      });
      setBatchId(id);
      setDownloadTab("running");
      setToast({ text: `已加入下载队列：${items.length} 个任务`, kind: "success" });
    } catch (error) {
      setToast({ text: String(error), kind: "error" });
    }
  }

  async function cancelBatch() {
    if (!batchId) return;
    await invoke("cancel_batch", { batchId }).catch((e) => setToast({ text: String(e), kind: "error" }));
  }

  async function openUrl(url: string) {
    if (!url) return;
    await invoke("open_url", { url }).catch((e) => setToast({ text: String(e), kind: "error" }));
  }

  async function openFolder() {
    await invoke("open_path", { path: outDir }).catch((e) => setToast({ text: String(e), kind: "error" }));
  }

  async function openPreview(note: NoteItem) {
    setPreview({ note, media: [], loading: true });
    try {
      const media = await invoke<string[]>("resolve_preview", { item: note, cookie });
      setPreview({ note, media, loading: false });
    } catch (error) {
      setPreview({ note, media: [], loading: false });
      setToast({ text: String(error), kind: "error" });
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
      setToast({ text: clear ? "已清除保存的 Cookie" : "设置已保存", kind: "success" });
      if (clear) {
        setRememberCookie(false);
        setCookie("");
      }
    } catch (error) {
      setToast({ text: String(error), kind: "error" });
    }
  }

  const navItems: { key: Page; icon: string; label: string; badge?: number }[] = [
    { key: "fetch", icon: "⌕", label: "拉取" },
    { key: "downloads", icon: "⇩", label: "下载", badge: running },
    { key: "settings", icon: "⚙", label: "设置" },
  ];

  return (
    <div className="app">
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <span className="brand-dot" />
          <span>小红书收藏工作台</span>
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

      <div className="shell">
        <nav className="nav-rail">
          <div className="nav-top">
            {navItems.map((item) => (
              <button
                key={item.key}
                className={`nav-item ${page === item.key ? "active" : ""}`}
                onClick={() => setPage(item.key)}
                title={item.label}
              >
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
                {item.badge ? <span className="nav-badge">{item.badge > 99 ? "99+" : item.badge}</span> : null}
              </button>
            ))}
          </div>
          <div className="nav-bottom">
            <div className="nav-avatar" title="小红书账号">
              小
            </div>
          </div>
        </nav>

        <div className="content">
          {page === "fetch" && (
            <section className="page">
              <div className="page-top">
                <div className="url-row">
                  <input
                    className="input grow"
                    placeholder="https://www.xiaohongshu.com/user/profile/…（可选，登录拉取不需要）"
                    value={accountUrl}
                    onChange={(e) => setAccountUrl(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && fetchFavorites()}
                  />
                  <button className="btn accent" onClick={openLogin}>
                    登录小红书拉取
                  </button>
                </div>
                <div className="toolbar">
                  <span className="count-label">
                    {notes.length} 项 · 视频 {videoCount} · 图文 {notes.length - videoCount}
                  </span>
                  <div className="toolbar-actions">
                    <input className="input search" placeholder="搜索标题 / 作者 / ID" value={search} onChange={(e) => setSearch(e.target.value)} />
                    <button className="btn subtle" onClick={() => setImportOpen((v) => !v)}>
                      导入
                    </button>
                    <button className="btn subtle" onClick={() => fetchFavorites()} disabled={busy}>
                      {busy ? "拉取中…" : "拉取收藏夹"}
                    </button>
                  </div>
                </div>
                <div className="filter-row">
                  {(
                    [
                      ["all", `全部 ${notes.length}`],
                      ["video", `视频 ${videoCount}`],
                      ["normal", `图文 ${notes.length - videoCount}`],
                    ] as const
                  ).map(([key, label]) => (
                    <button key={key} className={`seg ${filter === key ? "active" : ""}`} onClick={() => setFilter(key)}>
                      {label}
                    </button>
                  ))}
                  <span className="flex-space" />
                  <button className="btn subtle small" onClick={selectAllVisible}>
                    全选
                  </button>
                  <button className="btn subtle small" onClick={invertSelection}>
                    反选
                  </button>
                  <button className="btn subtle small" onClick={() => setSelected(new Set())}>
                    清空选择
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
                      <button className="btn accent small" onClick={importNotes} disabled={busy || !importText.trim()}>
                        导入
                      </button>
                      <button className="btn subtle small" onClick={() => setImportText(DEMO_EXPORT)}>
                        填入演示数据
                      </button>
                      <button className="btn subtle small" onClick={() => setImportOpen(false)}>
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {warning && <div className="warning">{warning}</div>}
              </div>

              <div className="list-wrap">
                {visibleNotes.length === 0 ? (
                  <div className="empty">
                    <div className="empty-icon">✦</div>
                    <p>还没有收藏。点「登录小红书拉取」导出，或导入文件。</p>
                  </div>
                ) : (
                  <div className="note-list">
                    {visibleNotes.map((note) => (
                      <label key={note.id} className={`note-row ${selected.has(note.id) ? "selected" : ""}`}>
                        <input type="checkbox" checked={selected.has(note.id)} onChange={() => toggle(note.id)} />
                        <div className="note-thumb">
                          {note.cover ? (
                            <img src={note.cover} alt="" loading="lazy" referrerPolicy="no-referrer" />
                          ) : (
                            <span className="thumb-fallback">🖼</span>
                          )}
                        </div>
                        <div className="note-info">
                          <div className="note-title" title={note.title}>
                            {note.title || note.id}
                          </div>
                          <div className="note-meta">
                            {note.author || "未知作者"} · {note.id}
                          </div>
                        </div>
                        <span className={`tag ${note.note_type === "video" ? "tag-video" : ""}`}>
                          {note.note_type === "video" ? "视频" : "图文"}
                        </span>
                        <div className="note-actions">
                          <button className="icon-btn" title="预览" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openPreview(note); }}>
                            ▶
                          </button>
                          <button className="icon-btn" title="在浏览器中打开" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openUrl(note.url); }}>
                            ↗
                          </button>
                          <button className="icon-btn" title="立即下载这一条" onClick={(e) => { e.preventDefault(); e.stopPropagation(); enqueue([note]); }}>
                            ⇩
                          </button>
                        </div>
                      </label>
                    ))}
                  </div>
                )}
                {hasMore && (
                  <button className="btn subtle load-more" onClick={() => fetchFavorites(true)} disabled={busy}>
                    {busy ? "加载中…" : "加载更多"}
                  </button>
                )}
              </div>

              <div className="page-bottom">
                <span className="selection-label">
                  已选 {selected.size} 项
                  {selectedOutsideFilter > 0 && <span className="muted">（其中 {selectedOutsideFilter} 项在当前筛选外）</span>}
                </span>
                <span className="flex-space" />
                <button className="btn subtle" onClick={() => setPage("downloads")}>
                  查看下载
                </button>
                <button className="btn accent" onClick={() => enqueue(selectedNotes)} disabled={!selectedNotes.length}>
                  下载所选（{selectedNotes.length}）
                </button>
              </div>
            </section>
          )}

          {page === "downloads" && (
            <section className="page">
              <div className="page-top">
                <div className="pivot-row">
                  <button className={`pivot ${downloadTab === "running" ? "active" : ""}`} onClick={() => setDownloadTab("running")}>
                    下载中 {runningItems.length > 0 ? `(${runningItems.length})` : ""}
                  </button>
                  <button className={`pivot ${downloadTab === "completed" ? "active" : ""}`} onClick={() => setDownloadTab("completed")}>
                    已完成 {completedItems.length > 0 ? `(${completedItems.length})` : ""}
                  </button>
                  <span className="flex-space" />
                  <button className="btn subtle small" onClick={cancelBatch} disabled={!batchId || running === 0}>
                    全部取消
                  </button>
                  <button className="btn subtle small" onClick={openFolder}>
                    打开下载文件夹
                  </button>
                </div>
                <div className="toolbar">
                  <span className="count-label">保存到：{outDir || "（未设置）"}</span>
                </div>
              </div>

              <div className="list-wrap">
                {shownQueue.length === 0 ? (
                  <div className="empty">
                    <div className="empty-icon">⇩</div>
                    <p>{downloadTab === "running" ? "没有进行中的下载。" : "还没有完成的下载。"}</p>
                  </div>
                ) : (
                  <div className="task-list">
                    {shownQueue.map((item) => {
                      const pct = item.total > 0 ? Math.min(100, (item.received / item.total) * 100) : 0;
                      return (
                        <div key={item.task_id} className={`task-row ${item.status}`}>
                          <div className="task-info">
                            <div className="task-title" title={item.title}>
                              {item.title || item.task_id}
                            </div>
                            <div className="task-meta">
                              {formatBytes(item.received)} / {formatBytes(item.total)} · {formatBytes(item.speed_bps)}/s
                            </div>
                          </div>
                          <div className="task-progress">
                            <div className="progress-track">
                              <div className="progress-fill" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="task-status">
                              {item.status === "running" ? `${pct.toFixed(1)}%` : item.status === "done" ? "完成" : item.status === "failed" ? "失败" : item.status === "cancelled" ? "已取消" : "排队中"}
                            </span>
                          </div>
                          {item.message && <div className="task-error">{item.message}</div>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          )}

          {page === "settings" && (
            <section className="page">
              <div className="page-top">
                <div className="toolbar">
                  <span className="count-label">设置</span>
                </div>
              </div>
              <div className="list-wrap settings-wrap">
                <div className="setting-card">
                  <div className="setting-title">下载</div>
                  <label className="field">
                    <span>保存目录</span>
                    <div className="row gap">
                      <input className="input grow" value={outDir} onChange={(e) => setOutDir(e.target.value)} />
                      <button className="btn subtle" onClick={openFolder}>
                        打开
                      </button>
                    </div>
                  </label>
                </div>
                <div className="setting-card">
                  <div className="setting-title">访问小红书（可选）</div>
                  <label className="field">
                    <span>Cookie（仅本机使用）</span>
                    <textarea className="textarea" rows={3} value={cookie} onChange={(e) => setCookie(e.target.value)} placeholder="a1=...; web_session=..." />
                  </label>
                  <label className="field">
                    <span>额外请求头 JSON（可选）</span>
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
                  <div className="hint">登录拉取不需要 Cookie；这里保留给「拉取收藏夹」的手动方式。</div>
                </div>
                <div className="row gap">
                  <button className="btn accent" onClick={() => saveSettings()}>
                    保存设置
                  </button>
                  <button className="btn subtle" onClick={() => saveSettings(true)}>
                    清除已保存 Cookie
                  </button>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>

      {preview && (
        <div className="modal-mask" onClick={() => setPreview(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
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
                  <img key={url} src={url} alt="" loading="lazy" referrerPolicy="no-referrer" />
                ))}
              </div>
            )}
            <div className="modal-foot">
              <button className="btn subtle small" onClick={() => openUrl(preview.note.url)}>
                在浏览器中打开
              </button>
              <button
                className="btn accent small"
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

      {toast && (
        <div className={`info-bar ${toast.kind}`}>
          <span className="info-dot" />
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
}
