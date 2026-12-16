# Navi Herdr 扩展套件 (`herdr/`)

与 Pi Agent（`packages/pi/`）配套的 [Herdr](https://herdr.dev) 桌面端扩展面板、主题与增强布局，独立存放在仓库顶层 `herdr/` 目录中。

![Herdr 增强工作台全景](../assets/herdr-workspace.png)

## 包含的插件（`mods/`，共 18 个）

### 导航、通知与界面增强

| 插件 | 入口 / 快捷键 | 形态 | 用途说明 |
| --- | --- | --- | --- |
| `sheet-side-plus` | 左侧边栏 | 侧边栏 + 悬浮抽屉 | **Spaces + Agents 融合文件夹树 + Edge 风格悬浮自动隐藏**：折叠至 44px 窄栏后鼠标移入滑出悬浮抽屉（不挤压终端）、移出自动收起，点击顶栏图钉可固定常驻；微缩栏与展开抽屉共享折叠状态和滚动位置，保持 1:1 像素对齐；完整展示 Swarm 子 Agent 树并支持右键原位菜单；移除全部常驻旋转动画。 |
| `sheet-tabs-plus` | 顶部栏右侧 | 顶栏 | 精简顶栏：实时展示 **AI 订阅额度徽章**、**服务器监控（CPU/内存/网速/RTT）徽章**、**端口转发计数**，以及同步、Share、Memo、`Files`、`Review` 入口；移除原生 `Changes` 与常驻旋转动画。 |
| `sheet-pane-plus` | 分屏标题栏 | 分屏顶栏 | 无旋转动画的分屏标题栏（替换原生 `sheet-pane`，显著降低 GPUI 空闲 GPU/CPU 占用）。 |
| `toast-plus` | 布局根 `toast` | 顶部居中灵动岛 | **灵动岛悬浮通知**：黑色圆角胶囊居中弹出，自适应内容宽度，无通知时卸载浮窗。 |
| `navi-pet` | 顶栏头像 · `Alt+Shift+N` | 悬浮桌宠与问答窗 | 响应通知与 Agent 状态变化。提问时默认优先使用已连接的远端 Pi，失败时回退到本机 agy。默认附带工作区、目录和 Agent 状态，可关闭「+上下文」；最近对话仍会随问题发送。 |
| `picker-plus` | `Ctrl+Shift+K` | 顶部弹层 | **快速跳转增强版**：清晰命名、分类胶囊与 `←`/`→`、`Tab`/`Shift+Tab` 快速切类（零旋转动画）。 |
| `peek-plus` | 点击侧栏/看板子 Agent | 浮动预览窗 | **子 Agent 预览窗增强版**：用「`−` 收起」按钮替代关闭叉号（后台 Agent 继续运行），支持一键「固定为标签」。 |

### 监控、额度与网络

| 插件 | 入口 / 快捷键 | 形态 | 用途说明 |
| --- | --- | --- | --- |
| `ai-quota` | 顶栏 `✦ AG / GPT` 悬停 | 悬停浮卡 | **AI 订阅额度监控**：鼠标悬停即展示 Antigravity（Gemini / Claude 5h 与周额度）与 ChatGPT Codex 剩余比例及重置倒计时；有已连远端时优先远端查询（零本机发热），无远端自动回退本机，OAuth 凭据严格留在原机不外传。 |
| `server-monitor` | 顶栏 `C / M` 徽章 · `Ctrl+Shift+I` | 悬停浮卡 / 悬浮窗 / 标签页 | **服务器 CPU / 内存 / 网速与延迟监控**：自动识别容器 Cgroup v2/v1 配额与宿主机资源，支持多机切换、实时趋势、内存分层、GPU、磁盘与热点 Top 6 进程。 |
| `port-tunnel` | 顶栏 `⇄` 图标 · `Alt+Shift+T` | 弹窗 | **SSH 端口转发到本机**：免 `ss`/`netstat` 自动扫描远端容器监听端口（兼容极简容器），一键映射至 `127.0.0.1`，支持收藏、一键浏览器打开/复制/断开并追踪真实 SSH 转发进程。 |
| `webdav-sync` | 顶栏同步图标 · `Ctrl+Shift+U` | 弹窗 | **Herdr 全量 WebDAV 同步**（AList / 坚果云 / Nextcloud / 群晖等）：同步全部自定义 `mods/`、`layouts/`、`themes/`、`keys.json`、`settings.json` 与 `memos.json`；凭据仅存本机 `webdav.secret.json`（不参与同步）。 |

### 文件、预览与协作

| 插件 | 入口 / 快捷键 | 形态 | 用途说明 |
| --- | --- | --- | --- |
| `files-plus` | 顶栏 `Files` 按钮 | 右侧边栏 | **增强版文件树（Neovim RPC 分屏编辑 + HTML/PDF/图片/Markdown 预览）**：单击代码文件在当前 Agent 右侧分屏并复用同一 Neovim RPC 实例秒切 buffer（`Shift+单击` 开独立标签）；拦截终端 `.md` / `sandbox:` 文本链接。 |
| `html-viewer` | 终端 `Ctrl+Click *.html` / `Files` | 弹窗 + 浏览器 | **HTML 预览器**：支持 `sandbox:` / `file:` / 相对与绝对路径 `.html`/`.htm` 链接，自动分块 Base64 拉取远端 HTML 及相对资源（30 MiB 上限、LRU 缓存）并用系统默认浏览器渲染。 |
| `pdf-viewer` | `Ctrl+Shift+D` · 终端 `Ctrl+Click *.pdf` | 弹窗 / 标签页 | **PDF 阅读器**：支持 `sandbox:` / `file:` / 路径链接，远端走 `pdftoppm`/`mutool`/`gs`，本地 Windows 走原生 WinRT `Windows.Data.Pdf`。 |
| `image-viewer` | 终端 `Ctrl+Click *.png/*.jpg/*.svg…` | 弹窗 / 标签页 | **图片预览器**：支持 `sandbox:` / `file:` / 路径链接，默认白底居中，支持缩放 / 1:1 / 白底深底切换。 |
| `review-board` | 顶栏 `Review` · `Ctrl+Shift+R` | 标签页 | **类 GitLab 双栏 Diff 代码评审看板**（替代原生 `Changes`）：支持左右/统一视图、语义/词级高亮、行内批注与一键导出 JSON 给 Agent。 |
| `swarm-board` | `Ctrl+Shift+M` | 标签页 | 配合 `packages/pi/extensions/swarm` 使用的多 Agent 蜂群协调看板。 |
| `memo-pad` | 顶栏便签图标 · `Ctrl+Shift+J` | 悬浮窗 / 标签页 | **备忘录与待办**：默认弹出可拖动浮窗，可一键切独立标签页，支持 Markdown、`- [ ]` 可勾选待办、`+ 上下文` 与后台自动同步。 |

![Herdr 生产力扩展精选](../assets/herdr-panels.png)

## 主题与布局

- **Ovis 主题套件（`themes/`）**：提供 `ovis-night.json`（推荐深蓝夜色）、`ovis-dark.json`、`ovis-light.json`。
- **增强布局（`layouts/main-custom.json`）**：默认启用 `sheet-side-plus`、`sheet-tabs-plus`、`sheet-pane-plus`、`files-plus`、`toast-plus` 及全套 `link_handlers`（`pdf-viewer`、`image-viewer`、`html-viewer`、`files-plus`）。
- **推荐快捷键（`keys.recommended.json`）**：预置常用面板与工具快捷键。

## 安装与同步

### Windows (PowerShell)

```powershell
.\herdr\install.ps1
```

### macOS / Linux

```bash
chmod +x ./herdr/install.sh
./herdr/install.sh
```
