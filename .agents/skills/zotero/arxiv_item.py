"""Build Zotero preprint metadata from arxiv.org citation meta tags."""
from collections import defaultdict
from html.parser import HTMLParser
import re
from urllib.request import urlopen


class CitationTags(HTMLParser):
    def __init__(self):
        super().__init__()
        self.fields = defaultdict(list)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta' and attrs.get('name', '').startswith('citation_'):
            self.fields[attrs['name'][9:]].append(attrs.get('content', ''))


def preprint(source):
    match = re.fullmatch(r'(?:https?://arxiv\.org/(?:pdf|abs)/)?(\d{4}\.\d{4,5})(v\d+)?(?:\.pdf)?', source)
    if not match:
        raise ValueError('请提供 arXiv 编号或 arxiv.org 的 abs/pdf 链接')
    ident, version = match.groups()
    ref = ident + (version or '')
    parser = CitationTags()
    with urlopen(f'https://arxiv.org/abs/{ref}', timeout=30) as response:
        parser.feed(response.read().decode('utf-8'))
    fields = parser.fields
    if not fields['title'] or not fields['author'] or not any(i in (ident, ref) for i in fields['arxiv_id']):
        raise ValueError('arXiv 返回的编号或元数据不完整，未导入')
    authors = []
    for name in fields['author']:
        last, comma, first = name.partition(', ')
        authors.append(dict(creatorType='author', **({'lastName': last, 'firstName': first} if comma else {'name': name})))
    return {'itemType': 'preprint', 'title': fields['title'][0], 'creators': authors,
            'repository': 'arXiv', 'archiveID': ident, 'url': f'https://arxiv.org/pdf/{ref}',
            'date': next(iter(fields['date']), '').replace('/', '-'),
            'abstractNote': next(iter(fields['abstract']), '')}
