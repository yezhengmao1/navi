# Navi Herdr 桌面增强套件 (`herdr/`)

与 Pi Agent（`packages/pi/`）配套的 [Herdr](https://herdr.dev) 桌面端增强套件，内置 **19 个自定义插件**、**3 套 Ovis 主题**与自定义布局，兼顾多机多 Agent 编排效率、极低空闲资源占用与沉浸式桌面交互。

> 本文档所有截图均基于完全脱敏的 Mock 数据渲染。

![Herdr 增强工作台全景](../assets/herdr-workspace.png)

---

## 插件速览目录（共 19 个）

### 一、导航、通知与桌宠（7 个）

| 插件 | 入口 / 快捷键 | 形态 | 核心亮点 |
| --- | --- | --- | --- |
| [`sheet-side-plus`](#sheet-side-plus) | 左侧边栏 | 侧边栏 + 悬浮抽屉 | Spaces + Agents 融合树、Edge 风格悬浮展开不挤压终端、Swarm 子树与原位右键菜单 |
| [`sheet-tabs-plus`](#sheet-tabs-plus) | 顶部栏 | 顶栏 | 紧凑聚合额度、监控、端口转发、同步、Share、便签、桌宠头像、Files 与 Review 入口 |
| [`sheet-pane-plus`](#sheet-pane-plus) | 分屏标题栏 | 分屏顶栏 | 零常驻旋转动画的极简分屏标题栏，显著降低 GPUI 空闲 CPU/GPU 占用 |
| [`toast-plus`](#toast-plus) | 布局根 `toast` | 顶部居中灵动岛 | 圆角悬浮胶囊通知，自适应内容宽度，无通知自动卸载并与桌宠气泡联动 |
| [`navi-pet`](#navi-pet) | 顶栏头像 · `Alt+Shift+N` | 悬浮桌宠 + 问答窗 | 24 套纯手绘逐帧立绘、自由拖拽/停靠输入框、灵动岛漫画气泡提醒、远端 Pi / 本机 agy 问答 |
| [`picker-plus`](#picker-plus) | `Ctrl+Shift+K` | 顶部弹层 | 分类胶囊快速跳转，支持 `←`/`→` 与 `Tab`/`Shift+Tab` 极速切类 |
| [`peek-plus`](#peek-plus) | 点击子树 / 看板子 Agent | 浮动预览窗 | 后台子 Agent 无打断预览，提供「`−` 收起」与一键「固定为标签」 |

### 二、监控、额度、网络与协作（5 个）

| 插件 | 入口 / 快捷键 | 形态 | 核心亮点 |
| --- | --- | --- | --- |
| [`ai-quota`](#ai-quota) | 顶栏 `AG / GPT` 悬停 | 悬停浮卡 | 悬停即查 Antigravity（Gemini/Claude）与 ChatGPT Codex 5h/周额度及重置倒计时 |
| [`server-monitor`](#server-monitor) | 顶栏 `C / M` 悬停 · `Ctrl+Shift+I` | 悬停浮卡 / 浮窗 / 标签页 | 识别容器 Cgroup v2/v1 配额与宿主机资源，展示 CPU、内存分层、网速/RTT、GPU、磁盘与 Top 进程 |
| [`port-tunnel`](#port-tunnel) | 顶栏 `⇄` · `Alt+Shift+T` | 弹窗 | 免 `ss`/`netstat` 扫描远端监听端口，一键映射至 `127.0.0.1` 并追踪真实 SSH 转发进程 |
| [`webdav-sync`](#webdav-sync) | 顶栏同步图标 · `Ctrl+Shift+U` | 弹窗 | 全量双向同步 `mods/`、`layouts/`、`themes/`、`keys.json`、`settings.json` 与 `memos.json` |
| [`herdr-share`](#herdr-share) | 顶栏 `Share` · `Ctrl+Shift+S` | 弹窗 | 零 SSH 密钥、零 TTY 冲突分享整套 Space 或指定会话，支持浏览器工作台与原生 Herdr 加入 |

### 三、文件、预览与工作流（7 个）

| 插件 | 入口 / 快捷键 | 形态 | 核心亮点 |
| --- | --- | --- | --- |
| [`files-plus`](#files-plus) | 顶栏 `Files` 按钮 | 右侧边栏 | 增强文件树：单击代码在右侧分屏复用同一 Neovim RPC 实例秒切 buffer，拦截 `.md` 链接 |
| [`html-viewer`](#html-viewer) | 终端 `Ctrl+Click *.html` / `Files` | 弹窗 + 浏览器 | 自动分块拉取远端 HTML 与相对资源（30 MiB 上限、LRU 缓存）并用默认浏览器完整渲染 |
| [`pdf-viewer`](#pdf-viewer) | `Ctrl+Shift+D` · `Ctrl+Click *.pdf` | 弹窗 / 标签页 | 支持 `sandbox:` / `file:` / 路径链接，远端 `pdftoppm`/`mutool`/`gs`，Windows 原生 WinRT 渲染 |
| [`image-viewer`](#image-viewer) | 终端 `Ctrl+Click *.png/*.svg…` | 弹窗 / 标签页 | 默认白底居中展示，支持缩放、1:1 原图查看与亮/暗背景切换 |
| [`review-board`](#review-board) | 顶栏 `Review` · `Ctrl+Shift+R` | 标签页 | 类 GitLab 双栏/统一 Diff 代码评审看板，支持语义高亮、行内批注与一键导出 JSON 给 Agent |
| [`swarm-board`](#swarm-board) | `Ctrl+Shift+M` | 标签页 | 与 `packages/pi/extensions/swarm` 联动的蜂群协作看板，实时跟踪各 Worker 进度与消息板 |
| [`memo-pad`](#memo-pad) | 顶栏便签图标 · `Ctrl+Shift+J` | 悬浮窗 / 标签页 | 支持 Markdown、可勾选待办 `- [ ]`、`+ 上下文` 快捷捕获，可拖动浮窗或切为独立标签 |

---

## 插件逐一图解

### 一、导航、通知与桌宠

#### `sheet-side-plus`

**融合侧边栏 & Edge 风格悬浮抽屉** · 入口：左侧边栏

- 将原生 Spaces 与 Agents 合并为清晰的多机文件夹树，内置 Swarm 子 Agent 层级节点与状态脉冲提示。
- 取消图钉后自动收起为 44px 微缩窄栏，鼠标移入即悬浮滑出完整抽屉（不挤压右侧终端），微缩栏与抽屉共享折叠状态、滚动位置并保持 1:1 像素对齐。
- 右键菜单严格锚定在点击原位弹出，移除全部常驻旋转动画。

![sheet-side-plus 融合侧边栏与悬浮抽屉](../assets/herdr/sheet-side-plus.png)

---

#### `sheet-tabs-plus`

**精简增强顶栏** · 入口：窗口顶部栏

- 左侧保留多标签页切换，右侧紧凑集成 **AI 订阅额度徽章**、**服务器资源（CPU/内存/网速/RTT）徽章**、**端口转发计数**，以及 **WebDAV 同步、Share、Memo、桌宠头像、Files、Review** 快捷入口。
- 替代原生 `Changes` 按钮并移除空闲旋转动画，保持低功耗与视觉克制。

![sheet-tabs-plus 精简增强顶栏](../assets/herdr/sheet-tabs-plus.png)

---

#### `sheet-pane-plus`

**零动画分屏标题栏** · 入口：终端/编辑器分屏顶栏

- 替换原生 `sheet-pane`，清晰显示当前运行环境、项目路径、Git 分支及状态点。
- 彻底去除常驻旋转 Spinner 动画，在多开 10+ 远端会话时大幅降低 GPUI 渲染唤醒频率。

![sheet-pane-plus 零动画分屏标题栏](../assets/herdr/sheet-pane-plus.png)

---

#### `toast-plus`

**顶部居中灵动岛悬浮通知** · 入口：布局根 `toast`

- 采用苹果/鸿蒙风格的圆角深色胶囊悬浮在顶部居中，自适应通知内容宽度，支持成功、告警、需要确认（Needs you）与错误状态。
- 支持一键跳转目标会话；无通知时自动卸载浮窗，零常驻开销，同时将事件实时推送给 `navi-pet`。

![toast-plus 顶部居中灵动岛悬浮通知](../assets/herdr/toast-plus.png)

---

#### `navi-pet`

**24 套纯手绘逐帧立绘悬浮桌宠 & 快捷问答** · 入口：顶栏头像 / `Alt+Shift+N`

- 默认停靠在 Pi 输入框上方，支持**全窗口自由拖拽**并持久记住位置，对话面板顶栏提供一键「回输入框」复位。
- 实时联动 `toast-plus` 灵动岛与 Agent 状态，在头顶弹出漫画气泡与对应手绘动作（悬停暂停、点击直达目标会话）。
- 点击人物即可展开 Markdown 问答窗口，优先调用已连接远端 Pi，失败自动回退本机 `agy`，支持开关「+上下文」附带当前工作区信息。

![navi-pet 悬浮桌宠与对话面板](../assets/herdr/navi-pet.png)

内置 **24 套纯手绘动作与心情立绘**（每套 3 帧逐帧动画，共 72 帧纯手绘画面）：

![navi-pet 24 套纯手绘立绘一览](../assets/herdr/navi-pet-sprites.png)

---

#### `picker-plus`

**分类胶囊快速跳转面板** · 入口：`Ctrl+Shift+K`

- 替代原生快速跳转，提供清晰分类胶囊（全部 / 会话 / 空间 / 插件 / 命令），支持 `←`/`→`、`Tab`/`Shift+Tab` 极速切类与模糊匹配。
- 零常驻动画，按键响应直接干脆。

![picker-plus 分类快速跳转面板](../assets/herdr/picker-plus.png)

---

#### `peek-plus`

**可收起子 Agent 浮动预览窗** · 入口：点击侧边栏或蜂群看板中的子 Agent

- 点击 Swarm 子 Agent 即可浮层查看其完整终端流与状态，右上角使用「`−` 收起」替代关闭叉号，收起后后台任务不受任何打断。
- 支持一键「固定为标签」转入主标签栏持续跟进。

![peek-plus 子 Agent 浮动预览窗](../assets/herdr/peek-plus.png)

---

### 二、监控、额度、网络与协作

#### `ai-quota`

**AI 订阅额度悬停浮卡** · 入口：鼠标悬停顶栏 `AG / GPT` 徽章

- 鼠标移至顶栏徽章即可浮出 **Antigravity**（Gemini / Claude 5h 窗口与周额度）与 **ChatGPT Codex** 剩余比例及重置倒计时，移出自动收起。
- 存在已连接远端机器时优先远端静默查询（减少本机唤醒与发热），无远端自动回退本机查询；OAuth 凭据严格保留在原主机内不外传。

![ai-quota AI 订阅额度悬停浮卡](../assets/herdr/ai-quota.png)

---

#### `server-monitor`

**服务器与容器资源监控** · 入口：鼠标悬停顶栏 `C / M` 徽章 / `Ctrl+Shift+I`

- 悬停即看精简概况，点击或按 `Ctrl+Shift+I` 打开完整面板（支持浮窗/标签页切换与多机切换）。
- 自动识别 Linux 容器 **Cgroup v2/v1 配额**与宿主机物理资源，展示 CPU 趋势、内存分层（RSS/Cache/Swap）、上下行网速与 RTT、GPU 显存利用率、磁盘挂载与 Top 6 热点进程。

![server-monitor 服务器与容器资源监控](../assets/herdr/server-monitor.png)

---

#### `port-tunnel`

**SSH 一键端口转发到本机** · 入口：顶栏 `⇄` 图标 / `Alt+Shift+T`

- 无需远端安装 `ss` 或 `netstat`（直接读取 `/proc/net/tcp*`，完美兼容极简容器），自动发现监听服务并一键映射至本机 `127.0.0.1`。
- 支持常用端口收藏、自定义本地映射端口、一键浏览器打开 / 复制地址 / 断开，并真实追踪对应 SSH 转发进程存活状态。

![port-tunnel SSH 一键端口转发](../assets/herdr/port-tunnel.png)

---

#### `webdav-sync`

**Herdr 全量配置 WebDAV 同步** · 入口：顶栏同步图标 / `Ctrl+Shift+U`

- 兼容 AList、坚果云、Nextcloud、群晖等标准 WebDAV 服务，一键上传/拉取全部自定义 `mods/`、`layouts/`、`themes/`、`keys.json`、`settings.json` 与 `memos.json`。
- 展示本地与远端差异摘要并支持冲突保护；账号密码仅保存在本机 `webdav.secret.json`，绝不上传至远端。

![webdav-sync 全量配置 WebDAV 同步](../assets/herdr/webdav-sync.png)

---

#### `herdr-share`

**零 SSH 密钥实时协作分享** · 入口：顶栏 `Share` 按钮 / `Ctrl+Shift+S`

- 通过 Relay 服务端实现**零 SSH 密钥、零 TTY 冲突**的多人实时协作，可自由选择分享整个 Space 或仅勾选其中几个指定 Agent 会话。
- 支持三种权限模式：`control`（共同操控）、`view`（只读围观）、`full`（完全控制），一键生成 `herdr-share://...` 邀请码与浏览器 Web 工作台链接。
- 协作者可直接在浏览器打开，或在「加入共享」标签页粘贴邀请码直接接入原生 Herdr 侧边栏。

![herdr-share 零密钥实时协作分享](../assets/herdr/herdr-share.png)

---

### 三、文件、预览与工作流

#### `files-plus`

**增强文件树 & Neovim RPC 分屏编辑** · 入口：顶栏 `Files` 按钮

- 展示远端/本地工作区目录树、Git 状态标记与文件大小，支持过滤搜索与快速切换隐藏文件。
- **单击代码文件**在当前 Agent 右侧打开分屏，并复用同一个 Neovim RPC 实例毫秒级切换 buffer（`Shift+单击` 打开独立标签）；同时接管终端内 `.md` / `sandbox:` 文本链接，点击直接在右侧预览。

![files-plus 增强文件树与 Neovim RPC 分屏](../assets/herdr/files-plus.png)

---

#### `html-viewer`

**远端交互式 HTML 预览器** · 入口：终端 `Ctrl+Click *.html` / `Files` 侧栏点击

- 自动拦截终端中的 `sandbox:`、`file:`、相对或绝对路径 `.html`/`.htm` 链接，自动分块 Base64 拉取远端 HTML 及其引用的 CSS/JS/图片等相对资源（30 MiB 上限 + LRU 本地缓存）。
- 一键调用系统默认浏览器渲染完整交互式图表、火焰图与实验报告。

![html-viewer 交互式 HTML 预览器](../assets/herdr/html-viewer.png)

---

#### `pdf-viewer`

**内置 PDF 阅读器** · 入口：`Ctrl+Shift+D` / 终端 `Ctrl+Click *.pdf`

- 支持打开远端与本地 PDF（`sandbox:`、`file:` 或文件路径），远端自动调用 `pdftoppm`/`mutool`/`gs` 渲染高清页面，本地 Windows 直接调用原生 WinRT `Windows.Data.Pdf`。
- 支持缩略图导航、连续翻页、缩放与弹窗/独立标签页切换，适合边跑实验边看论文与设计文档。

![pdf-viewer 内置 PDF 阅读器](../assets/herdr/pdf-viewer.png)

---

#### `image-viewer`

**高清图片预览器** · 入口：终端 `Ctrl+Click *.png/*.jpg/*.svg…` / `Files` 侧栏点击

- 拦截终端与文件树中的常见图片格式链接，直接拉取并居中展示，不再误跳转无效 `sandbox:` 外部链接。
- 默认白底居中（对透明背景的科研折线图/流程图尤其友好），支持滚轮/按钮缩放、1:1 原始比例与白底/深底/棋盘格背景一键切换。

![image-viewer 高清图片预览器](../assets/herdr/image-viewer.png)

---

#### `review-board`

**类 GitLab 双栏 Diff 代码评审看板** · 入口：顶栏 `Review` 按钮 / `Ctrl+Shift+R`

- 替代原生简易 `Changes` 面板，提供完整的变更文件树、左右分栏（Split）与统一（Unified）Diff 视图，内置语义与词级变更高亮。
- 支持在任意代码行直接添加评审批注与建议标签，评审完成后**一键导出结构化 JSON 投喂给 Agent** 自动修复。

![review-board 类 GitLab 双栏 Diff 代码评审看板](../assets/herdr/review-board.png)

---

#### `swarm-board`

**多 Agent 蜂群协作看板** · 入口：`Ctrl+Shift+M`

- 与 `packages/pi/extensions/swarm` 深度联动，集中可视化展示当前 Swarm 的总体进度、各 Worker 角色与实时状态、共享消息板与产物汇总。
- 点击任意 Worker 卡片即可呼出 `peek-plus` 无打断查看其终端输出。

![swarm-board 多 Agent 蜂群协作看板](../assets/herdr/swarm-board.png)

---

#### `memo-pad`

**浮窗 / 标签双模式备忘录与待办** · 入口：顶栏便签图标 / `Ctrl+Shift+J`

- 默认以轻巧的可拖动浮窗弹出，支持一键切换为独立主标签页，随时记录排障线索、实验参数与临时清单。
- 支持 Markdown 语法、`- [ ]` 一键勾选待办、「+ 上下文」自动记录当前项目路径，并与 `webdav-sync` 自动同步。

![memo-pad 备忘录与待办](../assets/herdr/memo-pad.png)

---

## 主题、布局与快捷键

- **Ovis 主题套件（`themes/`）**：提供 `ovis-night.json`（推荐深蓝夜色）、`ovis-dark.json`、`ovis-light.json`。
- **增强布局（`layouts/main-custom.json`）**：默认启用 `sheet-side-plus`、`sheet-tabs-plus`、`sheet-pane-plus`、`files-plus`、`toast-plus` 及全套 `link_handlers`（`pdf-viewer`、`image-viewer`、`html-viewer`、`files-plus`）。
- **推荐快捷键（`keys.recommended.json`）**：

| 快捷键 | 对应插件 | 作用 |
| --- | --- | --- |
| `Ctrl+Shift+K` | `picker-plus` | 分类快速跳转 |
| `Ctrl+Shift+R` | `review-board` | 打开代码评审看板 |
| `Ctrl+Shift+M` | `swarm-board` | 打开蜂群协作看板 |
| `Ctrl+Shift+S` | `herdr-share` | 打开实时分享 / 加入协作 |
| `Ctrl+Shift+I` | `server-monitor` | 打开服务器与容器监控 |
| `Alt+Shift+T` | `port-tunnel` | 打开 SSH 端口转发 |
| `Alt+Shift+N` | `navi-pet` | 显示 / 隐藏悬浮桌宠 |
| `Ctrl+Shift+D` | `pdf-viewer` | 打开 PDF 阅读器 |
| `Ctrl+Shift+J` | `memo-pad` | 打开备忘录与待办 |
| `Ctrl+Shift+U` | `webdav-sync` | 打开 WebDAV 配置同步 |

---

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
