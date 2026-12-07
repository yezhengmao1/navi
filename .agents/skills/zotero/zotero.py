"""Zotero 分类查询与 arXiv 条目导入。"""
import argparse
import json
import sys
from urllib.error import HTTPError, URLError

from arxiv_item import preprint
from zotero_api import add_preprint, file_item, list_collections, list_items


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='cmd', required=True)
    collections = sub.add_parser('collections', help='列出完整分类树')
    items = sub.add_parser('items', help='列出分类内直属的顶层条目')
    items.add_argument('collection', help='分类 key、名字或完整路径')
    for cmd in (collections, items):
        cmd.add_argument('--json', action='store_true')
    add = sub.add_parser('add', help='按 arXiv 编号或链接导入预印本（默认预览）')
    add.add_argument('source')
    add.add_argument('--collection', help='分类 key、名字或完整路径')
    add.add_argument('--apply', action='store_true', help='执行添加')
    file_cmd = sub.add_parser('file', help='为已有条目追加分类，保留原分类')
    file_cmd.add_argument('item_key')
    file_cmd.add_argument('collection')
    file_cmd.add_argument('--apply', action='store_true', help='执行追加')
    args = parser.parse_args()
    if args.cmd == 'file':
        print(json.dumps(file_item(args.item_key, args.collection, args.apply), ensure_ascii=False, indent=2))
        return
    if args.cmd == 'add':
        print(json.dumps(add_preprint(preprint(args.source), args.collection, args.apply), ensure_ascii=False, indent=2))
        return
    rows = list_collections() if args.cmd == 'collections' else list_items(args.collection)
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    elif args.cmd == 'collections':
        for r in rows:
            print(f"{'  ' * r['depth']}{r['name']} ({r['numItems']}) [{r['key']}]")
    else:
        for r in rows:
            print(f"{r['key']}\t{r['type']}\t{r['title']}")


if __name__ == '__main__':
    try:
        main()
    except HTTPError as exc:
        sys.exit(f'HTTP {exc.code} ({exc.url.split("/")[2]})，请检查权限、编号或稍后重试')
    except (URLError, TimeoutError, ValueError) as exc:
        sys.exit(str(exc))
