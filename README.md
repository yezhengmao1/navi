<p align="center"><img src="assets/logo.svg" width="96" alt="Navi 标志"></p>

# Navi

Navi 是基于 [Pi Agent](https://pi.dev/) 的终端个人助手。

![Navi 终端界面](assets/navi-terminal.png)

## Pi 扩展

Navi 配置了 5 个扩展：

- **Magic UI**：定制 Pi 的终端界面和交互。
  - **启动页**：显示 NAVI 标志和紧凑的扩展列表。
  - **状态栏**：显示当前模型、工作目录、上下文占用和今日 token 用量。
  - **消息折叠**：收起过长的 Bash 命令和思考文本，方便浏览对话。
  - **步骤计时**：显示思考、回复和工具调用的耗时，单独标出等待确认的时间。
  - **选择卡片**：在终端里回答单选、多选或是非题，一次提交。
  - **快捷引用**：用 `@` 引用文件，`$` 或 `/mention` 引用会话，`%` 点名工具或协作者。
  - **外部会话**：用 `/session add codex` 注册本地 Codex 会话目录，之后可在 Pi 中引用。
  - **额度查询**：选中受支持的 Codex 模型即显示剩余额度和距重置的小时数（如接口提供），每 5 分钟刷新，也可用 `/quota` 手动刷新。
  - **会话同步**：用 `/confab` 将当前会话分支同步到 Confab，默认关闭。
- **Magic Plan**：用 `/plan` 设定目标和验收条件，跟踪待办事项。
- **Subagent**：把子任务交给 Pi 或 agy，支持并行、串行和会话内定时执行。
- **Safety Guard**：执行高风险命令或写入敏感路径前请求确认。
- **Magic Review**：审查 Git 提交或 LaTeX 论文，验证发现的问题，不自动修改源码。

[项目许可证](LICENSE) · [Pi subagent 示例许可证](packages/pi/extensions/subagent/LICENSE)
