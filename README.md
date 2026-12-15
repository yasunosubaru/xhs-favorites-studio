# 小红书收藏工作台 · XHS Favorites Studio

一个用于 **导出小红书收藏并批量下载** 的桌面应用：Tauri 2 + Rust + React（液态玻璃 UI），下载核心用 Rust 实现（并发分块、可续传）。

## 功能

- **应用内登录**：点「登录小红书拉取」打开内置登录窗口（WebView2），登录态保存在本机应用数据目录
- **一键导出收藏**：登录后在页面点「导出收藏 → 工作台」
  - 自动进入收藏页并滚动加载全部收藏
  - 慢速节奏加载，尽量避开风控；出现滑块验证会自动暂停，验证完成后继续
  - 导出内容包含 id、`xsec_token`、标题、作者、封面、视频/图文类型
- **列表管理**：封面网格、搜索（标题/作者/ID）、视频/图文筛选、多选/全选/反选
- **预览**：解析笔记的图片/视频地址并内联播放
- **批量下载**：并发分块下载、断点续传、实时进度与速度、可取消
- **其它导入方式**：支持粘贴 JSON 导出或每行一条链接

## 技术栈

- Tauri 2（Rust 后端 + WebView2）
- React 18 + TypeScript + Vite
- Rust：`reqwest` / `tokio` / `serde` / `regex`

## 构建

要求：Windows 10/11、WebView2 Runtime、Rust 工具链、Node 18+、`tauri-cli`（`cargo install tauri-cli`）。

```bash
npm install
cargo tauri build
```

产物：

- 可执行文件：`src-tauri/target/release/xhs-favorites-studio.exe`
- 安装包（NSIS）：`src-tauri/target/release/bundle/nsis/*-setup.exe`

开发调试：

```bash
cargo tauri dev
```

## 使用

1. 打开应用 → 点「登录小红书拉取」
2. 在登录窗口扫码登录一次
3. 点页面左上角「导出收藏 → 工作台」，等它加载完成
4. 在主窗口筛选/勾选想要的视频 → 「下载所选」

## 隐私

登录凭据只保存在本机的 WebView2 配置目录中（`%LOCALAPPDATA%/<app-id>/`），不会上传到任何服务器。下载文件默认保存到 `下载/xhs-favorites`。
