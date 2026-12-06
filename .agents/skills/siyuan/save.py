#!/usr/bin/env python3
"""把一个 UTF-8 Markdown 文件写入指定思源笔记本。只使用 Python 标准库。"""

import argparse
import json
import os
import re
import sys
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    # Never forward the token or document to a redirect target.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def api(endpoint, payload):
    base = (os.getenv("SIYUAN_URL") or "http://127.0.0.1:6806").rstrip("/")
    if not base.startswith(("http://", "https://")):
        raise ValueError("SIYUAN_URL 必须为 HTTP(S) 地址")
    headers = {"Content-Type": "application/json"}
    if token := os.getenv("SIYUAN_TOKEN"):
        headers["Authorization"] = f"token {token}"
    req = Request(base + endpoint, json.dumps(payload, ensure_ascii=False).encode(), headers)
    try:
        with build_opener(NoRedirect()).open(req, timeout=30) as response:
            result = json.load(response)
    except HTTPError as exc:
        raise ValueError(f"{endpoint} 返回 HTTP {exc.code}") from None
    except (OSError, HTTPException, ValueError):
        raise ValueError(f"{endpoint} 请求失败或未返回 JSON；请检查连接和配置") from None
    if not isinstance(result, dict) or type(result.get("code")) is not int:
        raise ValueError(f"{endpoint} 响应格式异常")
    if result["code"] != 0:
        raise ValueError(f"{endpoint} 返回错误码 {result['code']}，请核对权限和目标")
    return result.get("data")


def save(notebook, path, markdown):
    if not path.startswith("/") or any(part in ("", ".", "..") for part in path[1:].split("/")):
        raise ValueError("请指定完整的思源文档路径，如 /daily/2026-12-06")
    if not markdown.strip():
        raise ValueError("Markdown 正文为空")
    data = api("/api/notebook/lsNotebooks", {})
    if not isinstance(data, dict) or not isinstance(data.get("notebooks"), list):
        raise ValueError("思源返回的笔记本列表格式异常")
    matches = [n for n in data["notebooks"] if isinstance(n, dict) and n.get("name") == notebook]
    if not matches:
        raise ValueError("找不到指定的笔记本")
    if len(matches) != 1:
        raise ValueError("有多个同名笔记本，未写入")
    book = matches[0]
    if book.get("closed") or not book.get("id"):
        raise ValueError("笔记本已关闭或缺少 ID，未写入")
    doc = api("/api/filetree/createDocWithMd", {"notebook": book["id"], "path": path, "markdown": markdown})
    if not isinstance(doc, str) or not re.fullmatch(r"[0-9]{14}-[a-z0-9]{7}", doc):
        raise ValueError("创建请求未返回有效文档 ID，请核对目标后再操作")
    return f"siyuan://blocks/{doc}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notebook", required=True)
    parser.add_argument("--path", required=True)
    parser.add_argument("--file", type=Path, required=True)
    args = parser.parse_args()
    try:
        markdown = args.file.read_bytes().decode("utf-8")
    except (OSError, UnicodeError):
        sys.exit("无法读取 UTF-8 Markdown 文件")
    try:
        print(save(args.notebook, args.path, markdown))
    except ValueError as exc:
        sys.exit(str(exc))


if __name__ == "__main__":
    main()
