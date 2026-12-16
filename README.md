<p align="center"><img src="assets/logo.svg" width="96" alt="Navi 标志"></p>

# Navi

Navi 是基于 [Pi Agent](https://pi.dev/) 构建的个人 AI 工作流套件，整合了 **Pi 终端扩展**、**[Herdr](https://herdr.dev) 桌面端增强插件套件** 以及 **Navi Proxy 进程级代理启动器**，提供从单会话终端交互、多 Agent 蜂群协作到桌面可视化监控与预览的一体化体验。

![Navi 终端界面](assets/navi-terminal.png)

## 目录总览

| 目录 | 说明 |
| --- | --- |
| `packages/pi/` | 通用 Pi Agent 扩展包（界面定制、计划跟踪、子任务、多 Agent 蜂群、安全护栏与主题） |
| `packages/magic-review/` | 面向 Git 提交与 LaTeX 论文的深度代码/文档审查扩展 |
| `herdr/` | Herdr 桌面端 18 个自定义插件、3 套 Ovis 配色主题、自定义布局与快捷键（[详细清单](herdr/README.md)） |
| `tools/proxy-launcher/` | 基于 Rust GPUI 0.3 的 SSH SOCKS5 隧道管理与进程级代理应用启动器（[详细说明](tools/proxy-launcher/README.md)） |
| `.agents/skills/` | 可复用的 Agent Skills 集合（代码规范、论文与文献、每日简报、实验分析等） |

---

## Pi 扩展

Navi 配置了 6 个核心扩展：

- **Magic UI**：定制 Pi 的终端界面与交互。
  - **启动页**：显示 NAVI 字标和紧凑的多列资源清单（零轮询动画）。
  - **状态栏**：显示当前模型、工作目录、上下文占用和今日 token 用量。
  - **消息折叠**：收起过长的 Bash 命令和思考文本，方便浏览长对话。
  - **步骤计时**：显示思考、回复和工具调用的耗时，单独标出等待确认的时间。
  - **选择卡片**：在终端内回答单选、多选或是非题，一次提交。
  - **快捷引用**：用 `@` 引用文件，`$` 或 `/mention` 引用会话，`%` 点名工具或协作者。
  - **外部会话**：用 `/session add codex` 注册本地 Codex 会话目录，之后可在 Pi 中直接引用。
  - **额度查询**：选中受支持的 Codex 模型即显示剩余额度和距重置时间，每 5 分钟刷新，也可用 `/quota` 手动刷新。
  - **会话同步**：用 `/confab` 将当前会话分支同步到 Confab（默认关闭）。
- **Magic Plan**：用 `/plan` 设定目标与验收条件，跟踪待办事项。
- **Subagent**：将子任务交给 Pi 或 `agy`，支持并行、串行和会话内定时执行。
- **Swarm**：多 Agent 蜂群协作，通过共享消息板与子终端调度并行拆解复杂任务，并与 Herdr 的 `swarm-board` 联动。
- **Safety Guard**：在执行高风险命令或写入敏感路径前请求二次确认。
- **Magic Review**：审查 Git 提交或 LaTeX 论文，独立验证发现的问题，不自动修改源码。

---

## Herdr 桌面增强套件 (`herdr/`)

为 [Herdr](https://herdr.dev) 桌面端打造的增强工作台，包含 **18 个自定义插件**、**Ovis 主题套件**（`ovis-night` / `ovis-dark` / `ovis-light`）与自定义布局 `main-custom.json`，兼顾多机多 Agent 编排效率与低资源占用。

![Herdr 增强工作台全景](assets/herdr-workspace.png)

### 核心特性

- **工作区导航与交互**：
  - **融合侧边栏（`sheet-side-plus`）**：将 Spaces 与 Agents 合并为文件夹树，支持 Edge 风格悬停自动展开（不挤压终端窗口）、微缩 44px 栏与展开抽屉 1:1 像素对齐及共享滚动位置，内置 Swarm 子 Agent 树形节点。
  - **精简顶栏与徽章（`sheet-tabs-plus` / `sheet-pane-plus`）**：实时显示 AI 订阅额度、远端 CPU/内存/网速/RTT 与端口转发状态，全面去除常驻旋转动画以降低空闲 CPU/GPU 占用。
  - **灵动岛通知（`toast-plus`）**：顶部居中显示通知，无通知时卸载浮窗。
  - **悬浮桌宠（`navi-pet`）**：响应通知与 Agent 状态变化，支持通过远端 Pi 或本机 agy 提问。按 `Alt+Shift+N` 显示或隐藏。
  - **分类快速跳转（`picker-plus`）** & **可收起预览窗（`peek-plus`）**：支持 `←`/`→` 快捷切类与后台子 Agent 无打断收起。
- **监控、额度与网络**：
  - **AI 订阅额度悬浮卡（`ai-quota`）**：鼠标移上顶栏徽章即弹出 Antigravity 与 ChatGPT Codex 剩余额度进度条与重置倒计时，支持本机离线与远端自动回退，OAuth 凭据不离开原主机。
  - **服务器监控（`server-monitor`）**：自动识别容器 Cgroup v2/v1 配额与宿主机资源，展示 CPU、内存分层、上下行速率、RTT 延迟、GPU、磁盘与 Top 进程。
  - **一键端口转发（`port-tunnel`）**：免 `ss`/`netstat` 扫描远端监听端口，一键映射至 `127.0.0.1` 并追踪真实 SSH 进程。
- **文件、预览与协作**：
  - **文件树与 Neovim RPC（`files-plus`）**：单击代码文件在当前 Agent 右侧分屏并复用同一 Neovim 实例秒切 buffer；支持侧栏内置预览。
  - **多格式终端链接预览（`html-viewer` / `pdf-viewer` / `image-viewer`）**：`Ctrl+Click` 终端中的相对路径、`file:` 或 `sandbox:` 链接即可直接打开交互式 HTML、PDF 或图片预览。
  - **代码评审、蜂群与备忘录（`review-board` / `swarm-board` / `memo-pad` / `webdav-sync`）**：类 GitLab 双栏 Diff 批注并一键导出给 Agent、多 Agent 蜂群协调看板、浮窗/标签双模式备忘录，以及全量配置 WebDAV 同步（凭据仅留本机）。

![Herdr 生产力扩展精选](assets/herdr-panels.png)

> 完整插件清单、快捷键与架构说明见 [herdr/README.md](herdr/README.md)。

---

## Navi Proxy (`tools/proxy-launcher/`)

基于 Rust **GPUI 0.3** 与 Windows 原生系统托盘构建的通用 SSH SOCKS5 隧道管理与**进程级代理应用启动器**：

- 后台静默拉起并守护 `ssh -N -D` 隧道（无黑色控制台窗口），自动读取 `~/.ssh/config` 节点、断线自动重连并显示 TCP 延迟；
- 仅为拉起的子进程注入代理环境变量与参数（预置 Antigravity、Cursor、VS Code、Chrome、Windows Terminal 模板），**不修改系统全局代理**；
- 关闭窗口自动缩入右下角系统托盘并实时显示在线状态点，支持单实例唤起与托盘右键快捷启动。

![Navi Proxy 桌面端界面](assets/navi-proxy.png)

> 配置与交叉编译说明见 [tools/proxy-launcher/README.md](tools/proxy-launcher/README.md)。

---

## 快速安装

### 1. 安装 Pi 扩展

```bash
./packages/pi/install-extensions.sh
```

### 2. 安装 Herdr 桌面增强套件

**Windows (PowerShell)**

```powershell
.\herdr\install.ps1
```

**macOS / Linux**

```bash
chmod +x ./herdr/install.sh
./herdr/install.sh
```

### 3. 构建 Navi Proxy（可选，Windows 桌面端）

```bash
cd tools/proxy-launcher
./build-win.sh
```

---

[项目许可证](LICENSE) · [Pi subagent 示例许可证](packages/pi/extensions/subagent/LICENSE)
