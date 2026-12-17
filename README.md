<p align="center"><img src="assets/logo.svg" width="96" alt="Navi 标志"></p>

# Navi

Navi 是一套基于 [Pi Agent](https://pi.dev/) 和 [Herdr](https://herdr.dev) 的个人 AI 工作流工具，支持终端交互、多 Agent 协作和代码评审。

![Navi 终端界面](assets/navi-terminal.png)

## 目录总览

| 目录 | 说明 |
| --- | --- |
| `packages/pi/` | 通用 Pi Agent 扩展包（界面定制、计划跟踪、子任务、多 Agent 蜂群、安全护栏与主题） |
| `packages/magic-review/` | 面向 Git 提交与 LaTeX 论文的深度代码/文档审查扩展 |
| `herdr/` | Herdr 桌面插件、Ovis 主题、布局与快捷键（[插件图解](herdr/README.md)） |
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

在 Herdr 的同一个窗口里管理多台机器上的 Agent 会话、查看运行状态并评审代码。

![Herdr 工作区与终端](assets/herdr-workspace.png)

![Herdr 协作、评审与监控面板](assets/herdr-panels.png)

- **会话管理**：在侧边栏切换工作区，预览子 Agent，接收任务通知。
- **协作与评审**：分享会话，在代码差异旁批注，将反馈发给 Agent。
- **监控与网络**：查看 AI 额度和服务器负载，一键转发远端端口。
- **文件与预览**：用 Neovim 分屏编辑，直接预览 HTML、PDF、图片和 Markdown。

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
