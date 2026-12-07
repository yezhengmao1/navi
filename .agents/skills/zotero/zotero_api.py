"""Zotero Web API v3 client. Uses the current library environment."""
from collections import defaultdict
import json
import os
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen


def _request(path, params=None, payload=None, *, method=None, version=None):
    kind = os.getenv('ZOTERO_LIBRARY_TYPE', 'user')
    if kind not in ('user', 'group'):
        raise ValueError('ZOTERO_LIBRARY_TYPE 应为 user 或 group')
    var = 'ZOTERO_GROUP_ID' if kind == 'group' else 'ZOTERO_USER_ID'
    ident, key = os.getenv(var, ''), os.getenv('ZOTERO_API_KEY')
    if not re.fullmatch(r'[0-9]+', ident) or not key:
        raise ValueError(f'请在环境中设置 {var}（数字）和 ZOTERO_API_KEY')
    base = f'https://api.zotero.org/{kind}s/{ident}/{path}'
    if params:
        base += '?' + urlencode(params)
    headers = {'Zotero-API-Key': key, 'Zotero-API-Version': '3'}
    body = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(payload).encode()
    if version is not None:
        headers['If-Unmodified-Since-Version'] = str(version)
    with urlopen(Request(base, headers=headers, data=body, method=method), timeout=30) as response:
        return None if response.status == 204 else json.load(response)


def _pages(path, **params):
    start = 0
    while True:
        batch = _request(path, dict(params, limit=100, start=start))
        yield from batch
        if len(batch) < 100:
            break
        start += len(batch)


def list_collections():
    """Return the collection tree in display order, with full paths."""
    children = defaultdict(list)
    for row in _pages('collections'):
        children[row['data']['parentCollection']].append(row)

    def visit(parent, ancestors):
        for row in sorted(children[parent], key=lambda r: r['data']['name'].casefold()):
            name = row['data']['name']
            path = (*ancestors, name)
            yield {'key': row['key'], 'parent': parent or None, 'depth': len(ancestors),
                   'name': name, 'path': '/'.join(path), 'numItems': row['meta']['numItems']}
            yield from visit(row['key'], path)
    return list(visit(False, ()))


def _resolve(selector):
    if re.fullmatch(r'[A-Z0-9]{8}', selector):
        return selector
    matches = [r for r in list_collections() if selector in (r['name'], r['path'])]
    if not matches:
        raise ValueError(f'未找到分类：{selector}')
    if len(matches) > 1:
        choices = '、'.join(f"{r['path']} [{r['key']}]" for r in matches)
        raise ValueError(f'分类重名，请指定路径或 key：{choices}')
    return matches[0]['key']


def add_preprint(item, collection=None, apply=False):
    """Deduplicate by arXiv ID or exact normalized title before creating one record."""
    title = ' '.join(item['title'].casefold().split())
    ident = item['archiveID']
    pattern = re.compile(r'(?<![\d.])' + re.escape(ident) + r'(?:v\d+)?(?![\d.])')
    for term in (ident, item['title']):
        for row in _pages('items/top', q=term, qmode='everything'):
            d = row['data']
            if d['itemType'] in ('attachment', 'note', 'annotation'):
                continue
            ids = ' '.join(d.get(k, '') for k in ('url', 'DOI', 'archiveID', 'extra'))
            if pattern.search(ids) or ' '.join(d.get('title', '').casefold().split()) == title:
                return {'status': 'exists', 'key': row['key'], 'title': d['title']}
    if collection:
        item = dict(item, collections=[_resolve(collection)])
    if not apply:
        return {'status': 'preview', 'item': item}
    result = _request('items', payload=[item])
    if not result.get('successful', {}).get('0'):
        raise ValueError(f"Zotero 未确认创建：{result.get('failed', {})}")
    key = result['successful']['0']['key']
    saved = _request(f'items/{key}')
    return {'status': 'created', 'key': saved['key'], 'title': saved['data']['title'],
            'url': saved['data']['url'], 'collections': saved['data']['collections']}


def file_item(item_key, collection, apply=False):
    """Add an existing item to a collection without moving it or duplicating it."""
    if not re.fullmatch(r'[A-Z0-9]{8}', item_key):
        raise ValueError('请提供 8 位条目 key')
    target = _resolve(collection)
    path = f'items/{item_key}'
    row = _request(path)
    before = row['data']['collections']
    result = {'key': item_key, 'title': row['data']['title'], 'collection': target}
    if target in before:
        return dict(result, status='exists', collections=before)
    after = [*before, target]
    if not apply:
        return dict(result, status='preview', collections=after)
    _request(path, payload={'collections': after}, method='PATCH', version=row['version'])
    saved = _request(path)['data']['collections']
    if not set(after).issubset(saved):
        raise ValueError('回读未能确认分类，请检查条目')
    return dict(result, status='added', collections=saved)


def list_items(collection):
    """Return direct top-level items by collection key, name or path."""
    key = _resolve(collection)
    return [{'key': r['key'], 'type': r['data']['itemType'], 'title': r['data'].get('title', '')}
            for r in _pages(f'collections/{key}/items/top')]
