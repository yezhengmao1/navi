---
name: siyuan
description: 用户要求把 Markdown 日报、分析报告或其他文档归档到指定思源笔记本时使用；直接调用思源 HTTP API，无需 MCP。
---

# 写入思源笔记

仅在用户明确要求或已确认归档时执行。确认笔记本名、文档路径及正文；调用方已确认的无需再问。只写指定的 Markdown，不自动创建笔记本，不通过 MCP 再写一次。

从本 SKILL.md 所在目录定位 `save.py`，用绝对路径运行（示例）：

```bash
python3 /path/to/siyuan/save.py --notebook 'navi' --path '/daily/2026-12-06' --file '/path/to/brief.md'
```

- `--notebook` 是笔记本名称（精确匹配）；`--path` 是以 / 开头的思源文档路径，不是本地文件名；`--file` 是含完整正文的 UTF-8 文件。
- 脚本读取当前环境的 `SIYUAN_URL`（默认 `http://127.0.0.1:6806`）和 `SIYUAN_TOKEN`（实例启用鉴权时必需）。若以前只在 MCP 服务配置里设置了变量，需另在运行 Pi 的环境设置。远程实例请使用 HTTPS，不要让用户在对话或命令行传 token。
- 成功时返回文档链接。笔记本不存在、已关闭或重名时停止，不猜目标。写入报错或超时时，不宣称成功，也不要自动重试；先请用户核对思源里是否已有文档。
