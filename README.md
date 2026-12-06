<p align="center"><img src="assets/logo.svg" width="96" alt="Navi 标志"></p>

# Navi

Navi 是基于 [Pi Agent](https://pi.dev/) 的个人助手。

![Navi 终端界面：NAVI 字标、已加载的技能与扩展](assets/navi-terminal.png)

## 插件

| 插件 | 功能 |
| --- | --- |
| Magic UI | 折叠工具输出，显示步骤耗时，用选择卡片确认选项；支持引用其他会话。 |
| Magic Plan | 用 `/plan` 指定目标和验收条件，跟踪待办，遇到阻塞时暂停。 |
| Subagent | 将子任务交给独立的 Pi 或 agy，支持并行和串行。也可在当前会话内定时执行，用 `/schedules` 查看。 |
| Safety Guard | 在执行高风险命令、写入敏感路径或清空会话前请求确认。 |
| Magic Review | 审查 Git 提交、提交范围或 LaTeX 项目，对候选问题单独验证并生成报告，不自动修改源码。 |

[项目许可证](LICENSE) · [Pi subagent 示例许可证](packages/pi/extensions/subagent/LICENSE)
