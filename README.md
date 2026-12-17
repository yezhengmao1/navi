<p align="center"><img src="assets/logo.svg" width="96" alt="Navi 标志"></p>

# Navi

Navi 是基于 [Pi Agent](https://pi.dev/) 构建的个人 AI 工作流套件，整合了 **Pi 终端扩展** 与 **[Herdr](https://herdr.dev) 桌面端增强插件套件**，提供从单会话终端交互、多 Agent 蜂群协作到桌面可视化监控、代码评审、实时分享与手绘桌宠陪伴的一体化体验。

![Navi 终端界面](assets/navi-terminal.png)

## 目录总览

| 目录 | 说明 |
| --- | --- |
| `packages/pi/` | 通用 Pi Agent 扩展包（界面定制、计划跟踪、子任务、多 Agent 蜂群、安全护栏与主题） |
| `packages/magic-review/` | 面向 Git 提交与 LaTeX 论文的深度代码/文档审查扩展 |
| `herdr/` | Herdr 桌面端 **19 个自定义插件**、3 套 Ovis 配色主题、自定义布局与快捷键（[逐一插件图解](herdr/README.md)） |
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

为 [Herdr](https://herdr.dev) 桌面端打造的全功能增强工作台，内置 **19 个自定义插件**、**Ovis 主题套件**（`ovis-night` / `ovis-dark` / `ovis-light`）与增强布局 `main-custom.json`。以下演示界面均使用脱敏 Mock 数据渲染。

### 一图看懂工作台全景

![Herdr 增强工作台全景](assets/herdr-workspace.png)

> 左：融合悬浮侧边栏 & Swarm 子树 · 顶栏：AI 额度 / 服务器监控 / 端口转发 / 同步 / **Share** / 便签 / **桌宠头像** / Files / **Review** · 中：灵动岛通知、Pi 终端与输入框**悬浮桌宠** · 右：Files 文件树与 Neovim RPC 分屏。

### 核心插件精选（Share · Review · 桌宠 · 额度 · 监控 · 端口转发）

![Herdr 核心插件精选](assets/herdr-panels.png)

| 模块 | 代表插件 | 一句话速览 |
| --- | --- | --- |
| **协作与评审** | `herdr-share` · `review-board` · `swarm-board` | 零 SSH 密钥 Relay 协作分享（支持 `control` / `view` / `full`）、类 GitLab 双栏 Diff 行内批注与一键导出给 Agent、多 Agent 蜂群任务板 |
| **桌宠与交互** | `navi-pet` · `sheet-side-plus` · `toast-plus` · `picker-plus` · `peek-plus` | 24 套纯手绘逐帧立绘悬浮桌宠（自由拖拽 + 灵动岛气泡联动 + Pi/agy 问答）、Edge 风格悬浮侧边栏、顶部居中灵动岛通知 |
| **监控与网络** | `ai-quota` · `server-monitor` · `port-tunnel` · `webdav-sync` | 顶栏悬停即查 Antigravity/Codex 额度与远端 CPU/内存/网速/GPU、免 `ss`/`netstat` 一键端口映射、全量配置 WebDAV 同步 |
| **文件与预览** | `files-plus` · `html-viewer` · `pdf-viewer` · `image-viewer` · `memo-pad` | Neovim RPC 同实例秒切分屏、`Ctrl+Click` 直开 HTML / PDF / 图片 / Markdown 预览、浮窗/标签双模式备忘录 |

### 悬浮桌宠 · 24 套纯手绘逐帧立绘 (`navi-pet`)

角色支持按 Agent 运行状态、灵动岛通知与心情自动切换 **24 种纯手绘动作**（每种 3 帧逐帧动画，共 72 帧），默认停靠在输入框上方，支持全窗口自由拖拽与一键回输入框：

![Navi Pet 24 套纯手绘立绘一览](assets/herdr/navi-pet-sprites.png)

> 全部 **19 个插件的独立截图、功能拆解与快捷键说明**，请查看 [herdr/README.md](herdr/README.md)。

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

---

[项目许可证](LICENSE) · [Pi subagent 示例许可证](packages/pi/extensions/subagent/LICENSE)
