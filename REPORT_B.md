# 方案 B 报告：Rust + Tauri v2 + React 液态玻璃收藏工作台

## 做了什么

在 `V:\Developer\apps\XHS-Downloader-B`（独立 worktree，分支 `feat/approach-B`）从零搭建了一个
Tauri v2 桌面应用，替代原 Python/pywebview 架构：

- **Rust 核心**（`src-tauri/src/`）
  - `models.rs`：统一的 `NoteItem` 数据模型（兼容 `note_id` / `note_type` 等别名）、
    `FetchPayload`（含分页 cursor）、`DownloadOptions`、`DownloadProgress`。
  - `source.rs`：三种数据来源
    1. 用户脚本/第三方导出的 JSON 或纯链接文本（`parse_export`）；
    2. 收藏夹 Web API 分页（`fetch_favorites`，需要 Cookie + 浏览器签名请求头）；
    3. 笔记页面内嵌状态解析（`resolve_media`），拿到真实视频/图片地址。
  - `downloader.rs`：并发、可续传的媒体下载器。Range 探测 → 按块并发 → 分段落盘在系统临时
    目录（按 URL 哈希稳定命名，支持断点续传）→ 顺序合并；线程数上限、实时速度/进度事件；
    同名文件自动改名，绝不覆盖。
  - `lib.rs`：Tauri 命令 `fetch_favorites`、`parse_export`、`resolve_preview`、`open_url`、
    `open_path`、`load_settings`、`save_settings`、`default_download_dir`、`start_download`、
    `cancel_batch`，以及批次取消状态管理。
- **React + TypeScript 前端**（`src/`）：液态玻璃风格的垂直切片
  「账号链接 → 拉取收藏夹 → 卡片网格预览 → 视频/图文筛选/搜索 → 多选 → 加入队列 → 实时进度」。
  `src/styles.css` 自带液态玻璃材质系统（分层半透明、饱和背景模糊、遮罩 conic 渐变高光边、内阴影）。

## 参考项目（已读源码）

克隆到 `C:\Users\SunCh\AppData\Local\Temp\opencode\refs\`：

1. `lanyeeee/bilibili-video-downloader`（Rust + Tauri + Vue + Naive UI，约 2.5k stars）——
   读了 `FavPane.vue`、`FavPanel.vue`、`FavCard.vue`、`fav_info.rs`、`fav_folders.rs`、
   `get_fav_info_params.rs`、`commands.rs` 与架构文档。它的收藏面板是：
   文件夹下拉切换 + 分页 + 卡片级「浏览器打开 / 站内搜索 / 一键下载」+ 右键菜单
   （勾选/取消/全选视频）+ 跨页勾选集合 + 下载动画。
2. `timerring/bilitool`（Python CLI + 库）——读了登录子系统：二维码登录、
   `check_bili_login`、Cookie 文件持久化（`login_bili.py` / `login_controller.py`）。
3. `Majjcom/BiliDownloader`（Python GUI）——结构参考。

吸收的模式与对应改动：

- 文件夹切换与分页 → 已实现分页（`cursor` / `has_more` +「加载更多」）；文件夹切换需要
  可靠的多收藏夹接口，目前未实现；
- 卡片级操作 → 卡片上新增「预览 / 浏览器打开 / 立即下载这一条」；
- 跨页勾选集合 → 选择状态独立于筛选，显示「已选 N 项（其中 M 项在当前筛选外）」，
  新增「反选当前」；
- 登录凭据持久化 → Cookie/请求头/保存目录存到本机配置
  （`%APPDATA%\xhs-favorites-studio\settings.json`），可清除；
- 搜索与筛选并存（标题/作者/ID）；
- 卡片预览弹窗：解析媒体地址后内联播放视频或浏览图集；
- 「打开下载文件夹」；
- 修复了一个真实 bug：视频笔记的 h264/h265/av1 多码流原本会被当成多个文件全部下载，
  现在优先选 h264 单流（有单元测试覆盖）。

## 构建与运行

```powershell
cd V:\Developer\apps\XHS-Downloader-B
npm install
npm run build
cd src-tauri
cargo build
cargo tauri dev        # 开发模式（Vite + Tauri 窗口）
```

## 已验证结果

- `npm run build`（tsc 类型检查 + vite 构建）：通过。
- `cargo check`：通过，无警告。
- `cargo build`：通过，产出 `src-tauri\target\debug\xhs-favorites-studio.exe`。
- `cargo test --lib`：6/6 通过（链接解析、用户 ID、JSON 导出、链接去重、内嵌状态、码流选择）。
- Vite 开发服务器：页面与 `/src/main.tsx` 正常响应。

未做：GUI 窗口的截图式冒烟测试（当时用户正在使用电脑，桌面控制工具按规则让给用户）。

## 打包（NSIS 安装包）

`tauri.conf.json` 的 `bundle` 已启用：`targets: ["nsis"]`、`installMode: currentUser`、
语言 `SimpChinese` + `English`、安装器图标 `icons/icon.ico`。

```powershell
cd V:\Developer\apps\XHS-Downloader-B
cargo tauri build --bundles nsis
```

产物：

- 安装包：`src-tauri\target\release\bundle\nsis\XHS Favorites Studio_0.1.0_x64-setup.exe`（3.66 MiB）
- 主程序：`src-tauri\target\release\xhs-favorites-studio.exe`（约 14.2 MB）
- SHA256：`14ed56c3de2506a6b953689d0882fc175c18b0439623c7050b6e92d5f977cf51`

## 限制与风险（如实说明）

- 小红书收藏 API 需要 `x-s` / `x-t` 等签名请求头。`fetch_favorites` 已实现分页与错误提示，
  但没有伪造签名；需粘贴浏览器请求头，否则会收到风控拒绝并以警告形式返回。
- `resolve_media` 解析笔记页面内嵌状态，实现完整且有单元测试，但未对线上页面实测。
- 收藏夹多文件夹切换、应用内播放器的高级功能、SQLite 下载记录尚未实现。
