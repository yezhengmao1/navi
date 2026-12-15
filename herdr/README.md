# Navi Herdr 扩展套件 (`herdr/`)

与 Pi Agent（`packages/pi/`）配套的 [Herdr](https://herdr.dev) 桌面端扩展面板与增强布局，独立存放在仓库顶层 `herdr/` 目录中。

## 包含的插件（`mods/`）

| 插件 | 入口 / 快捷键 | 形态 | 用途说明 |
| --- | --- | --- | --- |
| `server-monitor` | 顶栏波形图标 · `Ctrl+Shift+I` | 悬浮窗 / 标签页 | **服务器 CPU / 内存 / 网络速率与延迟监控**：自动识别容器 Cgroup v2/v1 配额与宿主机资源，支持多机切换、实时趋势、内存分层、GPU、磁盘与热点 Top 6 进程。 |
| `port-tunnel` | 顶栏 `⇄` 图标 · `Alt+Shift+T` | 弹窗 | **SSH 端口转发到本机**：支持自动扫描远端容器监听端口（免 `ss`/`netstat`，兼容极简容器）、一键映射 `127.0.0.1`、自定义端口与常用收藏、一键浏览器打开/复制/断开，后台实时追踪真实 SSH 转发进程。 |
| `webdav-sync` | 顶栏同步图标 · `Ctrl+Shift+U` | 弹窗 | **Herdr 全量 WebDAV 同步**（AList / 坚果云 / Nextcloud / 群晖等）：同步全部自定义 `mods/`、`layouts/`、`themes/`、`keys.json`、`settings.json` 与 `memos.json`。凭据仅存本机 `webdav.secret.json`。 |
| `memo-pad` | 顶栏便签图标 · `Ctrl+Shift+J` | 悬浮窗 / 标签页 | 备忘录与待办：默认弹出可拖动悬浮便签窗，可一键切独立标签页，支持 Markdown、`- [ ]` 可勾选待办、`+ 上下文` 与后台自动同步。 |
| `review-board` | 顶栏 `Review` · `Ctrl+Shift+R` | 标签页 | 双栏 Diff 代码评审看板（替代原生 `Changes`）：支持左右/统一视图、语义/词级高亮、行内批注与一键导出 JSON 给 Agent。 |
| `swarm-board` | `Ctrl+Shift+M` | 标签页 | 配合 `packages/pi/extensions/swarm` 使用的多 Agent 蜂群协调看板。 |
| `files-plus` | 顶栏 `Files` 按钮 | 右侧边栏 | **增强版文件树（Neovim RPC 分屏编辑 + HTML/PDF/图片预览）**：单击代码文件在当前 Agent 右侧分屏并复用同一 Neovim RPC 实例秒切 buffer（`Shift+单击` 开独立标签）；单击 `.html`/`.htm` 自动缓存并在浏览器渲染（`Shift+单击` 用 Neovim 编辑源码）；`.pdf`/图片侧栏内置预览；并拦截终端 `sandbox:` 文本链接。 |
| `html-viewer` | 终端 `Ctrl+Click *.html` / `Files` | 弹窗 + 浏览器 | **HTML 预览器**：支持 `sandbox:` / `file:` / 相对与绝对路径 `.html`/`.htm` 链接，自动 gzip 压缩拉取远端 HTML 及本地相对资源（30 MB 上限、LRU 缓存）并用系统默认浏览器渲染。 |
| `pdf-viewer` | `Ctrl+Shift+D` · 终端 `Ctrl+Click *.pdf` | 弹窗 / 标签页 | PDF 阅读器：支持 `sandbox:` / `file:` / 路径链接，远端走 `pdftoppm`/`mutool`/`gs`，本地 Windows 走原生 WinRT `Windows.Data.Pdf`。 |
| `image-viewer` | 终端 `Ctrl+Click *.png/*.jpg/*.svg…` | 弹窗 / 标签页 | 图片预览器：支持 `sandbox:` / `file:` / 路径链接，默认白底居中，支持缩放/1:1/白底深底切换。 |
| `picker-plus` | `Ctrl+Shift+K` | 顶部弹层 | **快速跳转增强版**：清晰命名、分类胶囊与 `←`/`→`、`Tab`/`Shift+Tab` 快速切类（零旋转动画）。 |
| `sheet-side-plus` | 左侧边栏 | 侧边栏 | **Spaces + Agents 文件夹树 + Edge 风格悬停自动隐藏**：折叠到 44px 窄栏后鼠标移入自动展开、移出自动收起，点击顶栏图钉可固定常驻；置顶会话原文件夹仍保留显示；去除了全部 `.spin(900)` 动画。 |
| `sheet-pane-plus` | 分屏标题栏 | 分屏顶栏 | 无旋转动画的分屏标题栏（替换原生 `sheet-pane`，大幅降低 GPUI 持续 GPU 占用）。 |
| `sheet-tabs-plus` | 顶部栏右侧 | 顶栏 | 彻底移除原生 `Changes`，右侧展示 `监控` / `端口转发` / `同步` / `Share` / `Memo` 以及 `Files` / `Review` 按钮，去除旋转动画。 |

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