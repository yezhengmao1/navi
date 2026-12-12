import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load, root, tui } from './helpers.mjs';
const { initTheme, getThemeByName } = await import(pathToFileURL(join(root, 'dist/modes/interactive/theme/theme.js')).href);
initTheme('dark', false);
const theme = getThemeByName('dark');
const { default: register, compactText, compactThinking } = await load('compact');
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = value => Array.from(segmenter.segment(value), ({ segment }) => segment);
const assertCompactInvariants = (value, maxWidth) => {
  const result = compactText(value, maxWidth);
  const parts = graphemes(value);
  const headParts = graphemes(result.head);
  const tailParts = graphemes(result.tail);
  const rendered = result.head + result.marker + result.tail;
  const limit = Number.isFinite(maxWidth) ? Math.floor(maxWidth) : maxWidth;
  assert.equal(result.head.isWellFormed(), true, 'head must not split surrogate pairs');
  assert.equal(result.marker.isWellFormed(), true, 'marker must be well-formed');
  assert.equal(result.tail.isWellFormed(), true, 'tail must not split surrogate pairs');
  assert.deepEqual(parts.slice(0, headParts.length), headParts, 'head must align to grapheme boundaries');
  assert.deepEqual(tailParts.length ? parts.slice(-tailParts.length) : [], tailParts, 'tail must align to grapheme boundaries');
  assert.ok(headParts.length + tailParts.length <= parts.length, 'head and tail must not overlap');
  assert.equal(result.omitted, parts.length - headParts.length - tailParts.length, 'omitted count must match folded graphemes');
  if (value.length === 0 || tui.visibleWidth(value) <= limit) {
    assert.deepEqual(result, { head: value, marker: '', tail: '', omitted: 0 });
  } else {
    assert.ok(result.omitted > 0);
    const cap = Number.isNaN(limit) ? 0 : Math.max(0, limit);
    assert.ok(tui.visibleWidth(rendered) <= cap,
      `rendered width ${tui.visibleWidth(rendered)} exceeded maxWidth ${maxWidth} for ${JSON.stringify(rendered)}`);
    if (result.marker.includes('folded') || /^ … \d+ … $/.test(result.marker)) {
      assert.ok(result.marker.includes(` ${result.omitted} `), `marker ${JSON.stringify(result.marker)} must match omitted ${result.omitted}`);
    }
  }
  return result;
};
let bash;
register({ registerMarkdownTransformer() {}, registerTool(tool) { bash = tool; } });
const context = () => ({ state: {}, toolCallId: 'test', executionStarted: true, argsComplete: true,
  isPartial: false, expanded: false, showImages: false, isError: false, durationMs: 1234,
  invalidate() {}, lastComponent: undefined, cwd: '/tmp', outputPad: 1 });
const plain = component => component.render(100).map(tui.stripTerminalSequences).join('\n');
const { createBashToolDefinition } = await import(pathToFileURL(join(root, 'dist/index.js')).href);
const nativeBash = createBashToolDefinition('/tmp');
const renderContext = () => ({ ...context(), durationMs: undefined, keyHint: () => 'custom-key to expand' });
const collapsed = { expanded: false, isPartial: false }; const expanded = { ...collapsed, expanded: true };

test('large folded bash previews match the native tail across widths, without changing the expanded result', () => {
  const prefix = 'not in preview '.repeat(320);
  for (const tail of ['    indented\n\n  two\n三🙂\nlast', '\n\n\n\nlast', '界🙂'.repeat(100) + '\nb\nc\nd\nend']) {
    const result = { content: [{ type: 'text', text: `${prefix}\n${tail}\n\n` }] };
    const ctx = renderContext();
    const preview = bash.renderResult(result, collapsed, theme, ctx);
    const original = nativeBash.renderResult(result, collapsed, theme, ctx);
    for (const width of [100, 12, 72]) {
      const lines = preview.render(width);
      assert.equal(lines.length, original.render(width).length);
      assert.deepEqual(lines.slice(-5), original.render(width).slice(-5));
      assert.strictEqual(preview.render(width), lines);
    }
    assert.match(plain(preview), /earlier output folded, custom-key to expand/);
    preview.invalidate();
    assert.deepEqual(preview.render(72).slice(-5), original.render(72).slice(-5));
    const full = bash.renderResult(result, expanded, theme, { ...ctx, lastComponent: preview });
    assert.deepEqual(full.render(80), nativeBash.renderResult(result, expanded, theme, ctx).render(80));
  }
});

test('warnings, controls, partial results, multi-block and single-line output retain native rendering', () => {
  const text = ('large test '.repeat(42) + '\n').repeat(12);
  const ctx = renderContext();
  for (const [value, details, options, extra = []] of [
    [text, { fullOutputPath: '/tmp/saved-output' }, collapsed],
    [text + '\x1b[31mred', {}, collapsed], [text, {}, { ...collapsed, isPartial: true }],
    [text, {}, collapsed, [{ type: 'text', text: 'second block' }]],
    ['a'.repeat(5000), {}, collapsed],
  ]) {
    const result = { content: [{ type: 'text', text: value }, ...extra], details };
    assert.deepEqual(bash.renderResult(result, options, theme, ctx).render(80),
      nativeBash.renderResult(result, options, theme, ctx).render(80));
  }
});

test('thinking tail matches legacy folding without materializing historical lines', () => {
  const legacy = (text, keep) => {
    const lines = text.split('\n');
    if (lines.length <= keep) return text;
    const omitted = lines.length - keep;
    return `⋯ ${omitted} earlier thinking ${omitted === 1 ? 'line' : 'lines'} folded ⋯\n\n${lines.slice(-keep).join('\n')}`;
  };
  const samples = ['', '中文🙂', '\n', 'a\r\nb\r\n', '\n'.repeat(50),
    '分析🙂\n'.repeat(100_000), 'a\nb\nc\nd\ne\nf\ng'];
  for (const text of samples) for (const keep of [1, 2, 6, 100, 0, -1, 2.5, Infinity, NaN]) {
    assert.equal(compactThinking(text, keep), legacy(text, keep));
  }
  for (let count = 0; count < 100; count++) {
    const text = Array.from({ length: count }, (_, i) => i % 3 ? `line ${i}` : '').join('\n');
    assert.equal(compactThinking(text), legacy(text, 6));
  }
});

test('bash timeout title only shows finite positive numbers', () => {
  for (const timeout of [undefined, null, 0, -1, NaN, Infinity, '30']) {
    assert.doesNotMatch(plain(bash.renderCall({ command: 'pwd', timeout }, theme, context())), /timeout/);
  }
  assert.match(plain(bash.renderCall({ command: 'pwd', timeout: 30 }, theme, context())), /timeout 30s/);
});

test('bash omits native duration footer without filtering real output, partial or expanded', () => {
  for (const expanded of [false, true]) for (const isPartial of [false, true]) {
    const ctx = context();
    bash.renderCall({ command: 'pwd' }, theme, ctx);
    const output = plain(bash.renderResult({ content: [{ type: 'text', text: 'Took 0.1s\nElapsed 2s\nreal output' }], details: {} }, { expanded, isPartial }, theme, ctx));
    assert.match(output, /Took 0\.1s/);
    assert.match(output, /Elapsed 2s/);
    assert.match(output, /real output/);
    assert.doesNotMatch(output, /Took 1\.2s/);
    assert.equal(ctx.durationMs, 1234, 'preserve recorded duration for top-right label');
    assert.equal(ctx.state.interval, undefined);
  }
});

test('compactText preserves ASCII semantics at standard widths and digit boundaries', () => {
  const legacyAscii = (value, maxWidth) => {
    if (value.length <= maxWidth) return { head: value, marker: '', tail: '', omitted: 0 };
    let marker = ' … folded … ';
    let omitted = value.length;
    for (let i = 0; i < 4; i++) {
      const contentWidth = Math.max(2, maxWidth - marker.length);
      omitted = value.length - contentWidth;
      marker = ` … ${omitted} chars folded … `;
    }
    const contentWidth = Math.max(2, maxWidth - marker.length);
    const headWidth = Math.max(1, Math.ceil(contentWidth * 0.65));
    const tailWidth = Math.max(1, contentWidth - headWidth);
    omitted = value.length - headWidth - tailWidth;
    marker = ` … ${omitted} chars folded … `;
    const finalContentWidth = Math.max(2, maxWidth - marker.length);
    const finalHeadWidth = Math.max(1, Math.ceil(finalContentWidth * 0.65));
    const finalTailWidth = Math.max(1, finalContentWidth - finalHeadWidth);
    omitted = value.length - finalHeadWidth - finalTailWidth;
    marker = ` … ${omitted} chars folded … `;
    return { head: value.slice(0, finalHeadWidth), marker, tail: value.slice(-finalTailWidth), omitted };
  };

  for (const length of [0, 1, 79, 80, 81, 82, 100, 157, 158, 159, 160, 1057, 1058, 1059, 5000]) {
    const value = Array.from({ length }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    const result = assertCompactInvariants(value, 80);
    assert.deepEqual(result, legacyAscii(value, 80));
    if (length > 80) assert.equal(tui.visibleWidth(result.head + result.marker + result.tail), 80);
  }

  for (const maxWidth of [0, -1, NaN, 1, 2, 5, 10, 21, 22, 23, 25, 40, Infinity]) {
    for (const value of ['', 'a', 'ab', 'abcde', 'echo hello world foo bar baz qux']) {
      assertCompactInvariants(value, maxWidth);
    }
  }
});

test('compactText folds wide characters by terminal column width instead of UTF-16 length', () => {
  const exact = '中'.repeat(40);
  assert.deepEqual(assertCompactInvariants(exact, 80), { head: exact, marker: '', tail: '', omitted: 0 });

  const over = '中'.repeat(41);
  const folded = assertCompactInvariants(over, 80);
  assert.equal(folded.marker, ` … ${folded.omitted} chars folded … `);
  assert.ok(folded.head.length > 0 && folded.tail.length > 0);

  const exactPlusAscii = '中'.repeat(40) + '!';
  assert.ok(assertCompactInvariants(exactPlusAscii, 80).omitted > 0);

  const mixed = 'git commit -m "修复终端宽字符、全角ＡＢＣ１２３、日本語、한글标题截断与对齐问题" --amend --no-edit';
  for (const width of [80, 60, 41, 40, 26, 25, 24, 15, 10, 5, 4, 3, 2, 1, 0]) {
    assertCompactInvariants(mixed, width);
  }

  // Tight width with wide endpoints preserves both ends when first + last fit.
  const tight = assertCompactInvariants('中'.repeat(20), 25);
  assert.equal(tight.head, '中');
  assert.equal(tight.tail, '中');
  assert.equal(tight.omitted, 18);
  assert.equal(tight.marker, ' … 18 chars folded … ');
});

test('compactText keeps emoji surrogate pairs, modifiers, flags, and ZWJ sequences intact', () => {
  const exactEmoji = '🙂'.repeat(40);
  assert.deepEqual(assertCompactInvariants(exactEmoji, 80), { head: exactEmoji, marker: '', tail: '', omitted: 0 });

  const overEmoji = '🙂'.repeat(41);
  const foldedEmoji = assertCompactInvariants(overEmoji, 80);
  assert.equal(foldedEmoji.marker, ` … ${foldedEmoji.omitted} chars folded … `);

  const exactFamily = '👨‍👩‍👧‍👦'.repeat(40);
  assert.equal(exactFamily.length, 440);
  assert.deepEqual(assertCompactInvariants(exactFamily, 80), { head: exactFamily, marker: '', tail: '', omitted: 0 });

  const overFamily = '👨‍👩‍👧‍👦'.repeat(45);
  const foldedFamily = assertCompactInvariants(overFamily, 80);
  assert.ok(foldedFamily.head.length > 0 && foldedFamily.tail.length > 0);
  assert.equal(foldedFamily.marker, ` … ${foldedFamily.omitted} chars folded … `);

  const rich = 'echo ' + '🚀✨☀️❤️1️⃣👍🏽👩🏻‍💻🇨🇳🏳️‍🌈🙂'.repeat(6) + ' --done';
  for (const width of [80, 79, 61, 40, 26, 25, 24, 15, 10, 5, 3, 2, 1, 0]) {
    assertCompactInvariants(rich, width);
  }
});

test('compactText keeps combining grapheme clusters intact and measures them by display columns', () => {
  const exactCombining = 'e\u0301'.repeat(80);
  assert.equal(exactCombining.length, 160);
  assert.deepEqual(assertCompactInvariants(exactCombining, 80), { head: exactCombining, marker: '', tail: '', omitted: 0 });

  const overCombining = 'e\u0301'.repeat(81);
  const folded = assertCompactInvariants(overCombining, 80);
  assert.equal(folded.head.endsWith('e\u0301'), true);
  assert.equal(folded.tail.startsWith('e\u0301'), true);
  assert.equal(folded.omitted, 22);
  assert.equal(folded.marker, ' … 22 chars folded … ');

  const samples = [
    'a\u0301\u0302'.repeat(90),
    '\u1100\u1161'.repeat(50),
    'क\u094D\u0937कि'.repeat(30),
    'prefix_' + '\u200b'.repeat(20) + '中e\u0301🙂'.repeat(25) + '_suffix',
  ];
  for (const sample of samples) {
    for (const width of [80, 45, 25, 12, 5, 2, 1]) {
      assertCompactInvariants(sample, width);
    }
  }
});

test('bash renderCall compacts wide/emoji titles safely while executing the unmodified command', async () => {
  const payload = '中文🚀👨‍👩‍👧‍👦e\u0301'.repeat(16);
  const command = `printf '%s' '${payload}'`;
  const args = { command };
  const component = bash.renderCall(args, theme, context());
  const lines = component.render(85).map(tui.stripTerminalSequences);
  assert.equal(lines.length, 1, 'compacted title must fit within bash prefix + 80 columns on a single row');
  const rendered = lines[0].trimEnd();
  assert.equal(args.command, command, 'renderCall must not mutate args.command');
  assert.equal(rendered.isWellFormed(), true);
  assert.ok(rendered.startsWith('bash printf'));
  assert.match(rendered, / … \d+ chars folded … /);
  assert.ok(tui.visibleWidth(rendered) <= tui.visibleWidth('bash ') + 80);

  const executed = await bash.execute('call-unicode', { command });
  assert.equal(executed.content[0]?.text, payload);
});
