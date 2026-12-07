---
name: zotero
description: 通过 Zotero Web API 查看分类树、按分类查条目，或把 arXiv 链接去重导入 Zotero 个人库/群组库。写操作默认预览。
---

# Zotero 分类与导入

- `/skill:zotero` 或 `/skill:zotero collections`：运行 `python3 "<本 skill 目录>/zotero.py" collections`。用绝对路径，取全量分页后的父子树；若有「主题分类」，优先列出其子类，再概括其他目录。
- `/skill:zotero items 分类`：运行 `python3 "<本 skill 目录>/zotero.py" items "分类"`；接受 key、名字或完整路径。重名时请用户选择路径。
- `/skill:zotero add arXiv链接`：运行 `python3 "<本 skill 目录>/zotero.py" add "链接"`。支持可选的 `--collection "分类"`；未传时添加到库而不指定分类。预览不写入；用户明确要求添加该篇时加 `--apply`。按 arXiv 编号或标题查重，已存在则返回 key，不改旧记录。导入的是含作者、摘要和 PDF 链接的预印本，不上传 PDF 文件。
- `/skill:zotero file 条目key 分类`：运行 `python3 "<本 skill 目录>/zotero.py" file 条目key "分类"`，为已有条目追加分类，不移动或复制论文。默认预览；用户明确要求追加时加 `--apply`。若已属于该分类则不写入。
- 两个查询命令都支持 `--json`。分类计数取自 `meta.numItems`，是直接成员数，不含子分类汇总。一个条目可以属于多个分类，不要把成员数相加当作去重论文数。`items` 只列直接顶层条目，不递归，也不限定文献类型。

## API 与配置

仅用 Python 3 标准库，访问 `https://api.zotero.org`，使用 `Zotero-API-Version: 3` 和 `Zotero-API-Key` 请求头。个人库前缀 `/users/{ZOTERO_USER_ID}`；群组库设 `ZOTERO_LIBRARY_TYPE=group`，前缀改为 `/groups/{ZOTERO_GROUP_ID}`。密钥从环境变量 `ZOTERO_API_KEY` 读取，查询仅需读取权限，实际添加还需目标库写权限，无需 WebDAV 或模型密钥。在此仓库若环境未加载且已配置受信任的 `.local/key.sh`，可在同一 shell 中关闭 xtrace 后 source 再运行；不要打印或复制密钥。

- `GET {前缀}/collections`：分页查询所有分类，用 `data.parentCollection` 建树。
- `GET {前缀}/collections/{key}/items/top`：分页查询直属顶层条目。

- `POST {前缀}/items`：仅在 `add --apply` 且未找到重复时新建一个预印本，成功后按 key 回读。

调用由 `zotero_api.py` 封装；arXiv 元数据解析在 `arxiv_item.py`。不要把本机库名、分类 key、API 响应或凭证保存到 skill。此 skill 不执行建类、移动、打标签等写操作。论文 PDF 同步和带引用问答请用 `paper`。
