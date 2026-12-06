#!/usr/bin/env python3
"""Small AList v3 client for alist.yezhem.com (Python standard library)."""
import argparse
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

BASE = 'https://alist.yezhem.com'
MAX_BYTES = 2 * 1024 * 1024


class AListError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward credentials to another URL.


def request(endpoint, payload=None, token=None):
    headers = {'Accept': 'application/json'}
    if token:
        headers['Authorization'] = token  # AList v3 expects the raw token.
    body = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(payload).encode()
    req = Request(BASE + endpoint, data=body, headers=headers)
    try:
        with build_opener(NoRedirect()).open(req, timeout=12) as response:
            raw = response.read(MAX_BYTES + 1)
    except HTTPError as exc:
        raise AListError(f'AList HTTP {exc.code}；请检查权限和服务状态。') from None
    except (URLError, OSError, ValueError):
        raise AListError('AList 请求未完成；请检查网络和凭证格式。') from None
    if len(raw) > MAX_BYTES:
        raise AListError('响应过大；列目录时请减小 --limit。')
    try:
        obj = json.loads(raw)
    except (ValueError, UnicodeError):
        raise AListError('服务未返回有效 JSON。') from None
    code = obj.get('code') if isinstance(obj, dict) else None
    if code in (401, 403):
        raise AListError(f'AList 拒绝访问（{code}）；请检查 ALIST_TOKEN 或账号对目标路径的权限。')
    if code != 200:
        # Some backend messages contain signed URLs or credential details.
        raise AListError(f'AList API 错误（code={code if type(code) is int else "未知"}）；请检查路径、账号权限和挂载状态。')
    return obj.get('data')


def auth():
    if token := os.getenv('ALIST_TOKEN'):
        return token
    user, password = os.getenv('ALIST_USERNAME'), os.getenv('ALIST_PASSWORD')
    if not user and not password:
        return None
    if not user or not password:
        raise AListError('请同时设置 ALIST_USERNAME 和 ALIST_PASSWORD，或使用 ALIST_TOKEN。')
    data = request('/api/auth/login', {'username': user, 'password': password})
    if not isinstance(data, dict) or not isinstance(data.get('token'), str) or not data['token']:
        raise AListError('登录未返回 token。')
    return data['token']


def name(value):
    if value in ('', '.', '..') or any(c in '/\\' or ord(c) < 32 or ord(c) == 127 for c in value):
        raise argparse.ArgumentTypeError('名称必须是单个文件名，不能包含路径分隔符、控制字符或 . / ..。')
    return value


def path(value):
    if not value.startswith('/'):
        raise argparse.ArgumentTypeError('使用 AList 绝对路径，例如 /资料。')
    return '/' + '/'.join(name(part) for part in value.split('/') if part)


def parser():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('status')
    ls = sub.add_parser('ls'); ls.add_argument('path', nargs='?', default='/', type=path)
    ls.add_argument('--page', type=int, default=1); ls.add_argument('--limit', type=int, default=50)
    sub.add_parser('stat').add_argument('path', type=path)
    for cmd in ('mkdir', 'rename'):
        p = sub.add_parser(cmd); p.add_argument('path', type=path)
        if cmd == 'rename':
            p.add_argument('new_name', type=name)
        p.add_argument('--apply', action='store_true', help='实际执行（默认只预览）')
    return ap


def entry(data):
    if not isinstance(data, dict) or not isinstance(data.get('name'), str):
        raise AListError('文件元数据格式异常。')
    return {k: data.get(k) for k in ('name', 'is_dir', 'size', 'modified')}


def execute(a):
    if a.cmd == 'status':
        data = request('/api/public/settings')
        if not isinstance(data, dict):
            raise AListError('公开设置格式异常。')
        return {'site': BASE, 'version': data.get('version'), 'public_api': 'ok'}
    if a.cmd in ('mkdir', 'rename'):
        if a.path == '/':
            raise AListError('不允许修改根目录。')
        if a.cmd == 'rename' and a.path.rsplit('/', 1)[-1] == a.new_name:
            raise AListError('新旧名称相同。')
        payload = {'path': a.path}
        if a.cmd == 'rename':
            payload['name'] = a.new_name
        if not a.apply:
            return {'preview': True, 'operation': a.cmd, **payload}
        token = auth()
        if not token:
            raise AListError('写操作必须设置 ALIST_TOKEN 或 AList 用户名和密码环境变量。')
        request('/api/fs/' + a.cmd, payload, token)
        return {'applied': True, 'operation': a.cmd, **payload}
    if a.cmd == 'stat':
        return entry(request('/api/fs/get', {'path': a.path}, auth()))
    if a.page < 1 or not 1 <= a.limit <= 200:
        raise AListError('--page 必须为正整数，--limit 范围为 1–200。')
    data = request('/api/fs/list', {'path': a.path, 'page': a.page, 'per_page': a.limit, 'refresh': False}, auth())
    if not isinstance(data, dict) or 'content' not in data or not isinstance(data['content'], (list, type(None))):
        raise AListError('目录列表格式异常。')
    return {'path': a.path, 'page': a.page, 'total': data.get('total'), 'entries': [entry(x) for x in data['content'] or []]}


if __name__ == '__main__':
    try:
        print(json.dumps(execute(parser().parse_args()), ensure_ascii=False))
    except AListError as exc:
        print(exc, file=sys.stderr)
        sys.exit(1)
