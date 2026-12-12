# Navi Herdr 扩展套件 (`herdr/`)

与 Pi Agent（`packages/pi/`）配套的 [Herdr](https://herdr.dev) 桌面端扩展面板与增强布局，独立存放在仓库顶层 `herdr/` 目录中。

## 包含的插件（`mods/`）

| 插件 | 入口 / 快捷键 | 形态 | 用途说明 |
| --- | --- | --- | --- |
| `server-monitor` | 顶栏波形图标 · `Ctrl+Shift+I` | 悬浮窗 / 标签页 | **服务器 CPU / 内存 / 网络速率与延迟监控**：自动识别容器 Cgroup v2/v1 配额与宿主机资源，支持多机切换与全部概览、实时柱状折线趋势、内存 Working Set / Cache 分层、GPU（如有）、根目录磁盘与热点 Top 6 进程。 |
| `webdav-sync` | 顶栏同步图标 · `Ctrl+Shift+U` | 弹窗 | **Herdr 全量 WebDAV 同步**（AList / 坚果云 / Nextcloud / 群晖等）：独立于单个插件，支持同步全部自定义 `mods/`、`layouts/`、`themes/`、`keys.json`、`settings.json`（自动保留各机 `core`/`wsl` 路径）、外观偏好与 `memos.json`（按更新时间合并+删除墓碑）。凭据仅存本机 `webdav.secret.json`。 |
| `memo-pad` | 顶栏便签图标 · `Ctrl+Shift+J` | 悬浮窗 / 标签页 | 备忘录与待办：默认弹出可拖动悬浮便签窗，可一键切独立标签页（双栏编辑/预览），支持 Markdown、`- [ ]` 可勾选待办、`+ 上下文` 与后台自动同步。 |
| `review-board` | 顶栏 `Review` · `Ctrl+Shift+R` | 标签页 | 双栏 Diff 代码评审看板（替代原生 `Changes`，重复触发直接切回已有 Review 标签）：支持左右/统一视图、语义/词级高亮、行内批注与一键导出 JSON 给 Agent。 |
| `swarm-board` | `Ctrl+Shift+M` | 标签页 | 配合 `packages/pi/extensions/swarm` 使用的多 Agent 蜂群协调看板（重复触发直接切回已有 Swarm 标签）。 |
| `files-plus` | 顶栏 `Files` 按钮 | 右侧边栏 | **增强版文件树（Neovim RPC 分屏编辑 + PDF/图片内置预览）**：单击代码文件在当前 Agent 右侧分屏启动并复用同一 Neovim RPC 实例秒切 buffer，`Shift+单击` 在独立 `nvim` 标签打开，自动跳过大二进制文件；点击 `.pdf` / 图片继续在侧边栏内置预览并支持大窗/标签页。 |
| `pdf-viewer` | `Ctrl+Shift+D` · 终端 `Ctrl+Click *.pdf` | 弹窗 / 标签页 | PDF 阅读器：远端走 `pdftoppm`/`mutool`/`gs`，本地 Windows 走原生 WinRT `Windows.Data.Pdf`。 |
| `image-viewer` | 终端 `Ctrl+Click *.png/*.jpg/*.svg…` | 弹窗 / 标签页 | 图片预览器：兼容终端 OSC 8 `file://` 与普通路径，默认白底居中，支持缩放/1:1/白底深底切换。 |
| `picker-plus` | `Ctrl+Shift+K` | 顶部弹层 | **快速跳转增强版**（替换原生 `picker`）：与左侧文件夹树保持完全一致的清晰命名（不再显示 `1`/`2`/`3`），支持分类胶囊与 `←`/`→`、`Tab`/`Shift+Tab` 快速切类。 |
| `sheet-side-plus` | 左侧边栏 | 侧边栏 | **Spaces + Agents 文件夹树合并版**（克隆自 `sheet-side`）：将每个 Space 渲染为可折叠的彩色文件夹，旗下 Agent 以 `├─` / `└─` 树形连线直接挂在对应 Space 下，保留全部右键菜单、拖拽排序、Pin 置顶、工作树与折叠状态记忆。 |
| `sheet-tabs-plus` | 顶部栏右侧 | 顶栏 | 克隆自 `sheet-tabs`，彻底移除原生 `Changes`，右侧展示 `监控(CPU/MEM/网速)` / `同步` / `Share` / `Memo` 以及 `Files`（Neovim 分屏文件树）/ `Review`（代码评审看板）按钮。 |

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