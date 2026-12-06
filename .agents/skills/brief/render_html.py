"""Render one complete brief.md into the bundled, self-contained HTML layout."""
import argparse
from datetime import date
from html import escape
from pathlib import Path
import re
from urllib.parse import urlparse

from markdown_it import MarkdownIt
from markdown_it.token import Token

TEMPLATE = Path(__file__).resolve().parent / 'assets' / 'brief-template.html'
BLOCK = re.compile(r'<!-- brief:(date|meta|nav|body) -->.*?<!-- /brief:\1 -->', re.S)

WEEKDAYS_ZH = ('星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日')

RULE_LINE_RE = re.compile(r'^[ \t]*[─━═\-]{8,}[ \t]*$')
BOX_RULE_LINE_RE = re.compile(r'^[ \t]*[─━═]{6,}[ \t]*$')

PRIMARY_TITLE_KEYS = ('标题', '仓库', '话题', '产品')
FIELD_KEYS = (
    '#', '序号', '排名',
    '标题', '仓库', '话题', '产品',
    '译名', '译题',
    '作者', '摘要', '简介',
    '链接', '原文', '讨论', '代码',
    '来源', '分类', '标签', '语言', '时间', '日期', '热度', '说明', '备注',
)
FIELD_RE = re.compile(
    r'^([ \t]*)('
    + '|'.join(re.escape(k) for k in sorted(FIELD_KEYS, key=len, reverse=True))
    + r')[ \t]*[:：][ \t]*(.*)$'
)

METRIC_ICONS = r'(?:💬|🔥|⭐|🔀|👍|🔺|⬆️|⬆|▲)'
TRAILING_METRICS_RE = re.compile(
    rf'\s*[\(（]\s*({METRIC_ICONS}\s*[^\s()（）]+(?:\s+{METRIC_ICONS}\s*[^\s()（）]+)*)\s*[\)）]\s*$'
)
SINGLE_METRIC_RE = re.compile(rf'({METRIC_ICONS})\s*([^\s()（）]+)')

BARE_URL_RE = re.compile(r'(?<![^\s：:（(])(https?://[^\s<>）】》」』"\'，。；]+)')
MD_LINK_ONLY_RE = re.compile(r'^\[[^\]]*\]\(([^)\s]+)\)$')
ANGLE_URL_RE = re.compile(r'^<([^>\s]+)>$')
CJK_RE = re.compile(r'[\u4e00-\u9fff]')


def is_safe_url(url):
    """Allow only http(s) and in-page hash destinations; reject active or unknown schemes."""
    if not url:
        return False
    stripped = url.strip()
    if any(ch.isspace() or ord(ch) < 32 for ch in stripped):
        return False
    return stripped.startswith(('https://', 'http://', '#'))


def make_markdown():
    md = MarkdownIt('commonmark', {'html': False, 'breaks': True}).enable('table').disable('image')
    # Original links are for readers; source material must never load resources or run code.
    md.validateLink = is_safe_url
    return md


def link_source_urls(children):
    """Auto-link bare http(s) URLs in inline text tokens outside existing links."""
    inside_link = False
    for token in children:
        if token.type in ('link_open', 'link_close'):
            inside_link = token.type == 'link_open'
            yield token
            continue
        if token.type == 'text' and not inside_link and 'http' in token.content:
            pos = 0
            text = token.content
            for match in BARE_URL_RE.finditer(text):
                url = match.group(1).rstrip('.,;:!?)')
                if not is_safe_url(url):
                    continue
                start = match.start(1)
                end = start + len(url)
                if start > pos:
                    yield Token('text', '', 0, content=text[pos:start])
                yield Token('link_open', 'a', 1, attrs={'href': url, 'rel': 'noopener noreferrer'})
                yield Token('text', '', 0, content=url)
                yield Token('link_close', 'a', -1)
                pos = end
            if pos < len(text):
                yield Token('text', '', 0, content=text[pos:])
            continue
        yield token


def decorate_tokens_links(tokens):
    """Apply bare-URL auto-linking and safe rel attributes to a token list."""
    for token in tokens:
        if token.type == 'inline' and token.children:
            token.children = list(link_source_urls(token.children))
            for child in token.children:
                if child.type == 'link_open':
                    href = child.attrGet('href') or ''
                    if href.startswith(('http://', 'https://')):
                        child.attrSet('rel', 'noopener noreferrer')
    return tokens


def render_inline_safe(md, text):
    """Render inline Markdown safely with HTML disabled, images disabled, and bare URLs linked."""
    env = {}
    tokens = md.parseInline(text.strip(), env)
    decorate_tokens_links(tokens)
    return md.renderer.render(tokens, md.options, env)


def render_markdown_tokens(md, tokens, env):
    """Render a slice of MarkdownIt tokens after applying safe link decoration."""
    decorate_tokens_links(tokens)
    return md.renderer.render(tokens, md.options, env)


def render_markdown_text(md, text):
    """Parse and render a standalone Markdown snippet safely."""
    env = {}
    tokens = md.parse(text, env)
    return render_markdown_tokens(md, tokens, env)


def plain_heading_text(inline_token):
    if not inline_token or not inline_token.children:
        return inline_token.content.strip() if inline_token else ''
    return ''.join(
        t.content for t in inline_token.children if t.type in ('text', 'code_inline')
    ).strip()


def split_top_level_blocks(tokens):
    """Group a flat MarkdownIt token stream into top-level balanced blocks."""
    blocks = []
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if tok.nesting == 0:
            blocks.append([tok])
            i += 1
            continue
        depth = tok.nesting
        j = i + 1
        while j < n and depth > 0:
            depth += tokens[j].nesting
            j += 1
        blocks.append(tokens[i:j])
        i = j
    return blocks


def parse_entry_chunk(chunk):
    """Parse a single key-value entry block; return None if it is not a recognized digest item."""
    raw_lines = [ln.rstrip() for ln in chunk.splitlines() if ln.strip()]
    if not raw_lines:
        return None

    fields = []
    base_indent = None
    for line in raw_lines:
        indent = len(line.expandtabs(4)) - len(line.expandtabs(4).lstrip(' '))
        match = FIELD_RE.match(line)
        is_continuation = (
            fields
            and base_indent is not None
            and indent > base_indent + 2
        )
        if match and not is_continuation:
            key = match.group(2)
            val = match.group(3).strip()
            if base_indent is None:
                base_indent = indent
            else:
                base_indent = min(base_indent, indent)
            fields.append([key, val])
        else:
            if not fields:
                return None
            prev_val = fields[-1][1]
            stripped = line.strip()
            fields[-1][1] = f'{prev_val}\n{stripped}' if prev_val else stripped

    if len(fields) < 2:
        return None

    keys = {k for k, _ in fields}
    if not any(k in keys for k in PRIMARY_TITLE_KEYS):
        return None

    return fields


def classify_paragraph(block_tokens):
    """Classify a top-level paragraph block into structured entries, rules, or fallback Markdown."""
    inline = block_tokens[1] if len(block_tokens) >= 2 and block_tokens[1].type == 'inline' else None
    if inline is None:
        return [('markdown_tokens', block_tokens)]

    raw = inline.content
    lines = raw.splitlines()
    if lines and all(BOX_RULE_LINE_RE.match(ln) or not ln.strip() for ln in lines):
        return [('rule', None)]

    chunks = []
    current = []
    saw_box_rule = False
    for line in lines:
        if BOX_RULE_LINE_RE.match(line):
            saw_box_rule = True
            if current:
                chunks.append('\n'.join(current))
                current = []
        else:
            current.append(line)
    if current:
        chunks.append('\n'.join(current))

    if not chunks:
        return [('rule', None)]

    parsed_any = False
    results = []
    for chunk in chunks:
        if not chunk.strip():
            continue
        parsed = parse_entry_chunk(chunk)
        if parsed is not None:
            parsed_any = True
            results.append(('entry', parsed))
        else:
            results.append(('markdown_text', chunk))

    if not parsed_any:
        if saw_box_rule and len(chunks) == 1:
            return [('markdown_tokens', block_tokens)]
        return [('markdown_tokens', block_tokens)]

    return results


def extract_metrics(text):
    """Extract trailing parenthesized icon metrics like '(💬 24 🔥 137)'."""
    match = TRAILING_METRICS_RE.search(text)
    if not match:
        return text.strip(), []
    metrics = SINGLE_METRIC_RE.findall(match.group(1))
    clean = text[:match.start()].strip()
    return clean, metrics


def clean_url_value(raw_val):
    """Extract a URL from plain text, <url>, or [label](url)."""
    val = raw_val.strip()
    if not val:
        return ''
    m_md = MD_LINK_ONLY_RE.match(val)
    if m_md:
        return m_md.group(1).strip()
    m_ang = ANGLE_URL_RE.match(val)
    if m_ang:
        return m_ang.group(1).strip()
    return val


def display_host(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host.startswith('www.'):
        host = host[4:]
    return host or url


def format_primary_link_label(url, kind):
    parsed = urlparse(url)
    host = display_host(url)
    path = (parsed.path or '').strip('/')

    if host == 'arxiv.org' or host.endswith('.arxiv.org'):
        m = re.search(r'(?:abs|pdf)/([^/?#]+)', parsed.path or '')
        if m:
            arxiv_id = m.group(1).removesuffix('.pdf')
            return f'arXiv · <span class="link-host">{escape(arxiv_id)}</span>'
        return f'arXiv · <span class="link-host">{escape(host)}</span>'

    if kind == 'repo' and host == 'github.com' and path and path.count('/') == 1:
        return f'GitHub · <span class="link-host">{escape(path)}</span>'

    if host == 'zhihu.com' or host.endswith('.zhihu.com'):
        return f'知乎话题 · <span class="link-host">{escape(host)}</span>'

    if host == 'producthunt.com' or host.endswith('.producthunt.com'):
        return f'Product Hunt · <span class="link-host">{escape(host)}</span>'

    return f'原文 · <span class="link-host">{escape(host)}</span>'


def format_discuss_link_label(url):
    host = display_host(url)
    if host == 'news.ycombinator.com':
        return 'HN 讨论'
    return f'讨论 · <span class="link-host">{escape(host)}</span>'


def render_entry(fields, md):
    """Render one parsed structured digest entry into semantic publication HTML."""
    field_map = {}
    extras = []
    consumed = {
        '#', '序号', '排名',
        '标题', '仓库', '话题', '产品',
        '译名', '译题',
        '作者', '摘要', '简介',
        '链接', '原文', '讨论', '代码',
    }
    for k, v in fields:
        if k in consumed and k not in field_map:
            field_map[k] = v
        else:
            extras.append((k, v))

    rank_raw = (field_map.get('#') or field_map.get('序号') or field_map.get('排名') or '').strip().lstrip('#')
    rank_text = ''
    is_top = False
    if rank_raw:
        if rank_raw.isdigit():
            rank_num = int(rank_raw)
            rank_text = f'{rank_num:02d}'
            is_top = rank_num <= 3
        else:
            rank_text = rank_raw

    if '仓库' in field_map:
        kind = 'repo'
        raw_title = field_map['仓库']
    elif '话题' in field_map:
        kind = 'topic'
        raw_title = field_map['话题']
    elif '产品' in field_map:
        kind = 'product'
        raw_title = field_map['产品']
    else:
        kind = 'item'
        raw_title = field_map.get('标题', '')

    title_lines = [ln.strip() for ln in raw_title.splitlines() if ln.strip()]
    first_line = title_lines[0] if title_lines else ''
    clean_title, metrics = extract_metrics(first_line)
    subtitle = (field_map.get('译名') or field_map.get('译题') or '').strip()

    if not subtitle and len(title_lines) > 1:
        rest = ' '.join(title_lines[1:]).strip()
        if not metrics:
            rest, metrics = extract_metrics(rest)
        subtitle = rest
    elif not subtitle and kind == 'product' and ' / ' in clean_title:
        left, right = clean_title.split(' / ', 1)
        if CJK_RE.search(right):
            clean_title, subtitle = left.strip(), right.strip()

    primary_url_raw = field_map.get('链接') or field_map.get('原文') or ''
    primary_url = clean_url_value(primary_url_raw)
    primary_safe = is_safe_url(primary_url)

    discuss_url_raw = field_map.get('讨论') or ''
    discuss_url = clean_url_value(discuss_url_raw)
    discuss_safe = is_safe_url(discuss_url)

    code_url_raw = field_map.get('代码') or ''
    code_url = clean_url_value(code_url_raw)
    code_safe = is_safe_url(code_url)

    if kind == 'repo' and '/' in clean_title and clean_title.count('/') == 1:
        owner, repo = clean_title.split('/', 1)
        title_inner = (
            f'<span class="repo-owner">{escape(owner)}</span>'
            f'<span class="repo-sep">/</span>'
            f'<span class="repo-name">{escape(repo)}</span>'
        )
    else:
        title_inner = escape(clean_title)

    if primary_safe:
        esc_url = escape(primary_url, quote=True)
        title_html = f'<a href="{esc_url}" rel="noopener noreferrer">{title_inner}</a>'
    else:
        title_html = title_inner

    metrics_html = ''
    if metrics:
        pills = []
        for icon, val in metrics:
            if icon in ('🔥', '🔺', '⬆️', '⬆', '▲'):
                cls = 'metric metric-hot'
            elif icon in ('⭐', '👍'):
                cls = 'metric metric-star'
            else:
                cls = 'metric'
            pills.append(f'<span class="{cls}">{escape(icon)} {escape(val)}</span>')
        metrics_html = f'<div class="entry-metrics">{"".join(pills)}</div>'

    authors = (field_map.get('作者') or '').strip()
    summary = (field_map.get('摘要') or field_map.get('简介') or '').strip()

    # Long author lists or items with abstracts get a dedicated quiet row; short handles sit in footer.
    inline_author = (
        bool(authors)
        and not summary
        and len(authors) <= 32
        and not any(sep in authors for sep in (',', '，', '、', ';'))
    )

    body_parts = [
        f'<div class="entry-head"><h4 class="entry-title">{title_html}</h4>{metrics_html}</div>'
    ]
    if subtitle:
        body_parts.append(f'<p class="entry-zh">{escape(subtitle)}</p>')
    if authors and not inline_author:
        body_parts.append(
            f'<p class="entry-authors"><span class="field-tag">作者</span>{escape(authors)}</p>'
        )
    if summary:
        body_parts.append(f'<p class="entry-summary">{render_inline_safe(md, summary)}</p>')

    for k, v in extras:
        if v:
            body_parts.append(
                f'<p class="entry-extra"><span class="field-tag">{escape(k)}</span>{render_inline_safe(md, v)}</p>'
            )

    foot_parts = []
    if primary_url:
        if primary_safe:
            esc_url = escape(primary_url, quote=True)
            label_html = format_primary_link_label(primary_url, kind)
            foot_parts.append(
                f'<a class="action-link action-origin" href="{esc_url}" title="{esc_url}" rel="noopener noreferrer">{label_html}</a>'
            )
        else:
            foot_parts.append(f'<span class="meta-author">链接：{escape(primary_url_raw)}</span>')

    if discuss_url:
        if discuss_safe:
            esc_url = escape(discuss_url, quote=True)
            label_html = format_discuss_link_label(discuss_url)
            foot_parts.append(
                f'<a class="action-link action-discuss" href="{esc_url}" title="{esc_url}" rel="noopener noreferrer">{label_html}</a>'
            )
        else:
            foot_parts.append(f'<span class="meta-author">讨论：{escape(discuss_url_raw)}</span>')

    if code_url:
        if code_safe:
            esc_url = escape(code_url, quote=True)
            host = display_host(code_url)
            foot_parts.append(
                f'<a class="action-link action-discuss" href="{esc_url}" title="{esc_url}" rel="noopener noreferrer">代码 · <span class="link-host">{escape(host)}</span></a>'
            )
        else:
            foot_parts.append(f'<span class="meta-author">代码：{escape(code_url_raw)}</span>')

    if inline_author:
        foot_parts.append(f'<span class="meta-author">作者 · {escape(authors)}</span>')

    if foot_parts:
        body_parts.append(f'<div class="entry-foot">{"".join(foot_parts)}</div>')

    classes = ['entry']
    if kind == 'repo':
        classes.append('entry-repo')
    if is_top:
        classes.append('is-top')
    if not rank_text:
        classes.append('entry-unranked')

    rank_html = f'<div class="entry-rank">{escape(rank_text)}</div>' if rank_text else ''
    return (
        f'<article class="{" ".join(classes)}">'
        f'{rank_html}'
        f'<div class="entry-body">{"".join(body_parts)}</div>'
        f'</article>'
    )


def format_editorial_date(day):
    """Format YYYY-MM-DD into a refined Chinese periodical date string."""
    try:
        d = date.fromisoformat(day)
        return f'{d.year} 年 {d.month} 月 {d.day} 日 · {WEEKDAYS_ZH[d.weekday()]}'
    except ValueError:
        return day


def render_section_items(items, md, env, has_entries):
    """Render classified blocks within a section or subsection with lead/list/prose grouping."""
    out = []
    idx = 0
    n = len(items)

    # Leading prose before the first structured entry or subsection becomes an editorial lead note.
    if has_entries:
        lead_html = []
        while idx < n and items[idx][0] in ('markdown_tokens', 'markdown_text'):
            kind, payload = items[idx]
            if kind == 'markdown_tokens':
                first_tok = payload[0]
                if first_tok.type not in ('paragraph_open', 'blockquote_open'):
                    break
                lead_html.append(render_markdown_tokens(md, payload, env))
            else:
                lead_html.append(render_markdown_text(md, payload))
            idx += 1
        if lead_html:
            out.append(('lead', ''.join(lead_html)))

    entry_buf = []
    prose_buf = []

    def flush_entries():
        if entry_buf:
            out.append(('entries', '<div class="entry-list">\n' + '\n'.join(entry_buf) + '\n</div>'))
            entry_buf.clear()

    def flush_prose():
        if prose_buf:
            out.append(('prose', f'<div class="prose">{"".join(prose_buf)}</div>'))
            prose_buf.clear()

    while idx < n:
        kind, payload = items[idx]
        if kind == 'entry':
            flush_prose()
            entry_buf.append(render_entry(payload, md))
        elif kind == 'rule':
            # Suppress redundant box-drawing separators right next to structured entries.
            prev_is_entry = bool(entry_buf)
            next_is_entry = idx + 1 < n and items[idx + 1][0] == 'entry'
            if not prev_is_entry and not next_is_entry:
                flush_entries()
                prose_buf.append('<hr class="soft-rule">')
        elif kind == 'markdown_tokens':
            flush_entries()
            prose_buf.append(render_markdown_tokens(md, payload, env))
        elif kind == 'markdown_text':
            flush_entries()
            prose_buf.append(render_markdown_text(md, payload))
        idx += 1

    flush_entries()
    flush_prose()
    return out


def render(source, day):
    md = make_markdown()
    env = {}
    tokens = md.parse(source, env)

    if (
        len(tokens) >= 3
        and tokens[0].type == 'heading_open'
        and tokens[0].tag == 'h1'
        and tokens[1].content.strip() in (f'每日简报 — {day}', f'每日简报 · {day}', f'每日简报 - {day}')
    ):
        tokens = tokens[3:]  # The page header already identifies the brief and date.

    top_blocks = split_top_level_blocks(tokens)

    preamble = []
    sections = []
    current_section = None

    for block in top_blocks:
        first = block[0]
        if first.type == 'heading_open' and first.tag == 'h2':
            sec_idx = len(sections) + 1
            sec_id = f'section-{sec_idx}'
            label = plain_heading_text(block[1]) if len(block) > 1 else f'栏目 {sec_idx}'
            current_section = {
                'index': sec_idx,
                'id': sec_id,
                'label': label,
                'intro_items': [],
                'subsections': [],
            }
            sections.append(current_section)
            continue

        if current_section is None:
            preamble.append(block)
            continue

        if first.type == 'heading_open' and first.tag == 'h3':
            sub_idx = len(current_section['subsections']) + 1
            sub_id = f"{current_section['id']}-{sub_idx}"
            sub_label = plain_heading_text(block[1]) if len(block) > 1 else f'小节 {sub_idx}'
            current_section['subsections'].append({
                'id': sub_id,
                'label': sub_label,
                'items': [],
            })
            continue

        target = (
            current_section['subsections'][-1]['items']
            if current_section['subsections']
            else current_section['intro_items']
        )

        if first.type == 'paragraph_open':
            target.extend(classify_paragraph(block))
        else:
            target.append(('markdown_tokens', block))

    if not sections:
        raise ValueError('日报缺少信息源标题（## 来源名）')

    meta_pills = []
    nav_parts = []
    body_parts = []

    if preamble:
        pre_html = ''.join(render_markdown_tokens(md, b, env) for b in preamble)
        body_parts.append(f'<div class="section-lead">{pre_html}</div>')

    total_entries = 0
    for sec in sections:
        intro_entries = sum(1 for k, _ in sec['intro_items'] if k == 'entry')
        sub_entry_counts = [
            sum(1 for k, _ in sub['items'] if k == 'entry') for sub in sec['subsections']
        ]
        sec_entries = intro_entries + sum(sub_entry_counts)
        total_entries += sec_entries

        count_badge = (
            f'<span class="section-count">{sec_entries} 条</span>' if sec_entries > 0 else ''
        )
        pill_count = (
            f' <span class="issue-pill-count">{sec_entries}</span>' if sec_entries > 0 else ''
        )
        nav_count = (
            f'<span class="nav-count">{sec_entries}</span>' if sec_entries > 0 else '<span class="nav-count"></span>'
        )

        meta_pills.append(
            f'<a class="issue-pill" href="#{sec["id"]}">{escape(sec["label"])}{pill_count}</a>'
        )
        nav_parts.append(
            f'<a class="nav-sec" href="#{sec["id"]}">'
            f'<span class="nav-num">{sec["index"]:02d}</span>'
            f'<span class="nav-label">{escape(sec["label"])}</span>'
            f'{nav_count}</a>'
        )

        sec_html = [
            f'<section class="brief-section" id="{sec["id"]}">',
            f'<div class="section-head">'
            f'<h2><span class="section-num">{sec["index"]:02d}</span>{escape(sec["label"])}</h2>'
            f'{count_badge}'
            f'</div>',
        ]

        rendered_intro = render_section_items(
            sec['intro_items'], md, env, has_entries=sec_entries > 0
        )
        for kind, chunk_html in rendered_intro:
            if kind == 'lead':
                sec_html.append(f'<div class="section-lead">{chunk_html}</div>')
            else:
                sec_html.append(chunk_html)

        for sub, sub_count in zip(sec['subsections'], sub_entry_counts):
            sub_nav_count = f'<span class="nav-count">{sub_count}</span>' if sub_count > 0 else ''
            nav_parts.append(
                f'<a class="nav-sub" href="#{sub["id"]}">'
                f'<span>{escape(sub["label"])}</span>{sub_nav_count}</a>'
            )
            sub_badge = f'<span class="sub-count">{sub_count} 条</span>' if sub_count > 0 else ''
            sec_html.append(
                f'<div class="sub-head" id="{sub["id"]}">'
                f'<h3>{escape(sub["label"])}</h3>{sub_badge}</div>'
            )
            rendered_sub = render_section_items(
                sub['items'], md, env, has_entries=sub_count > 0
            )
            for kind, chunk_html in rendered_sub:
                if kind == 'lead':
                    sec_html.append(f'<div class="sub-lead">{chunk_html}</div>')
                else:
                    sec_html.append(chunk_html)

        sec_html.append('</section>')
        body_parts.append('\n'.join(sec_html))

    summary_text = f'本期 {len(sections)} 个栏目'
    if total_entries > 0:
        summary_text += f' · 收录 {total_entries} 条'
    meta_html = (
        f'<span class="issue-summary">{escape(summary_text)}</span>\n'
        + '\n'.join(meta_pills)
    )

    blocks = {
        'date': escape(format_editorial_date(day)),
        'meta': meta_html,
        'nav': '\n'.join(nav_parts),
        'body': '\n'.join(body_parts),
    }
    template = TEMPLATE.read_text(encoding='utf-8').replace('{{日期}}', escape(day))
    return BLOCK.sub(lambda match: blocks[match[1]], template)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--date', required=True, type=date.fromisoformat)
    cli.add_argument('markdown', type=Path)
    cli.add_argument('output', type=Path)
    args = cli.parse_args()
    page = render(args.markdown.read_text(encoding='utf-8'), args.date.isoformat())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open('x', encoding='utf-8') as out:
        out.write(page)
    print(args.output.resolve())
