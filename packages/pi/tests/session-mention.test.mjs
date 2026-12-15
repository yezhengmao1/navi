import test from 'node:test';
import assert from 'node:assert/strict';
import { load, tui, root } from './helpers.mjs';
import { join } from 'node:path';
const { getAgentDir, SessionManager } = await import(root + '/dist/index.js');
const { loadSessions, mentionAutocomplete, referenceIds, resolveReference, citeSessions, sessionListCache, default: register } = await load('session-mention');

test('default storage is scanned once and a duplicate in the active directory wins', async () => {
  const root = join(getAgentDir(), 'sessions');
  const directory = join(root, '--work--');
  const active = { id: 'a', path: join(directory, 'a.jsonl'), modified: new Date(1) };
  const copy = { ...active, path: join(root, '--other--', 'a.jsonl'), modified: new Date(2) };
  const calls = [];
  const manager = { listAll: async dir => { calls.push(dir); return [copy, active]; } };
  const ctx = { cwd: '/work', sessionManager: { getSessionDir: () => directory } };
  assert.deepEqual(await loadSessions(ctx, manager), [active]);
  assert.deepEqual(calls, [undefined]);
});

test('custom storage wins across projects, keeps default-only sessions and genuine prefix conflicts', async () => {
  const directory = join(getAgentDir(), 'alternate storage');
  const active = { id: 'abc-1', cwd: '/other', path: join(directory, 'a.jsonl'), modified: new Date(1) };
  const copy = { ...active, path: join(getAgentDir(), 'sessions', '--other--', 'a.jsonl'), modified: new Date(4) };
  const fallback = { ...copy, id: 'abc-2', path: '/fallback.jsonl', modified: new Date(2) };
  const customOnly = { ...active, id: 'b', path: join(directory, 'b.jsonl'), modified: new Date(3) };
  const ctx = { cwd: '/work', sessionManager: { getSessionDir: () => directory } };
  const manager = { listAll: async dir => {
    if (dir === undefined) return [copy, fallback];
    assert.equal(dir, directory);
    return [customOnly, active];
  } };
  const sessions = await loadSessions(ctx, manager);
  assert.deepEqual(sessions, [customOnly, fallback, active]);
  assert.equal(resolveReference(sessions, 'abc-1'), active);
  assert.throws(() => resolveReference(sessions, 'abc'), /不唯一/);
});

test('completion stops after 30 results, reuses search metadata, and skips cancelled loads', async () => {
  let reads = 0, loads = 0;
  const sessions = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), cwd: '/work', firstMessage: '',
    get name() { reads++; return 'training'; } }));
  const provider = mentionAutocomplete({}, async () => { loads++; return sessions; }, () => []);
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const first = await provider.getSuggestions(['$'], 0, 1, options);
  assert.equal(first.items.length, 30);
  assert.equal(reads, 30, 'empty query must not inspect all 10,000 sessions');
  await provider.getSuggestions(['$training'], 0, 9, options);
  const warmReads = reads;
  const warm = await provider.getSuggestions(['$train'], 0, 6, options);
  assert.equal(reads, warmReads, 'cached search strings and display items are reused');
  assert.equal(warm.items[0], first.items[0]);
  controller.abort();
  await provider.getSuggestions(['$'], 0, 1, options);
  assert.equal(loads, 3, 'already aborted requests must not load sessions');
});

async function editorHarness(sessions = [{ id: 'abc', name: '候选会话', cwd: '/work' }], activeTools = () => []) {
  const { default: registerEditor } = await load('editor-footer');
  const handlers = new Map();
  const identity = s => s;
  const theme = { borderColor: identity, selectList: { selectedPrefix: identity, selectedText: identity,
    description: identity, scrollInfo: identity, noMatch: identity } };
  let editor;
  const ctx = { mode: 'tui', hasUI: true, ui: {
    theme: { fg: (_, text) => text, bg: (_, text) => text, bold: text => text, style: text => text,
      getBgAnsi: () => '' },
    setEditorComponent(factory) { editor = factory({ requestRender() {}, terminal: { rows: 40 } }, theme, { matches: () => false }); },
    setFooter() {}, setWorkingMessage() {},
  } };
  registerEditor({ on(name, handler) { handlers.set(name, handler); }, events: {
    on() { return () => {}; }, emit(name, event) {
      if (name === 'magic-ui:session-completion') event.provider = mentionAutocomplete(event.provider,
        async () => sessions, activeTools);
    },
  } });
  handlers.get('session_start')({}, ctx);
  editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([], '/tmp'));
  return { editor, ctx };
}

test('real MagicEditor opens dollar candidates and Escape cancels without changing text', async () => {
  const { editor } = await editorHarness();
  editor.handleInput('$');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(editor.isShowingAutocomplete(), true);
  const rendered = editor.render(80).join('\n');
  assert.match(rendered, /候选会话/);
  assert.match(rendered, /引用其他会话/);
  assert.match(rendered, /┌─/);
  assert.match(rendered, /Enter 插入路径引用/);
  assert.equal(editor.getText(), '$', 'one match must not be auto-inserted');
  editor.handleInput('\x1b');
  assert.equal(editor.isShowingAutocomplete(), false);
  assert.equal(editor.getText(), '$');
  editor.handleInput('x');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(editor.getText(), '$x');
});

test('inline picker matches command card across navigation, resizing and filtering; Enter only inserts', async () => {
  const { createSessionPicker } = await load('session-picker');
  const { mentionLabel, mentionPickerOptions } = await load('mention-picker');
  const sessions = Array.from({ length: 24 }, (_, i) => ({ id: `id-${i}`, name: `会话 ${i}`, cwd: '/work', firstMessage: '' }));
  const { editor, ctx } = await editorHarness(sessions);
  let submitted = false, selected;
  editor.onSubmit = () => { submitted = true; };
  const picker = createSessionPicker({ terminal: { rows: 40 }, requestRender() {} }, ctx.ui.theme,
    value => { selected = value; }, sessions.map(mentionLabel), mentionPickerOptions);
  editor.handleInput('$');
  await new Promise(resolve => setTimeout(resolve, 150));
  const card = width => {
    const lines = editor.render(width);
    return lines.slice(lines.findIndex(line => line.startsWith('┌')));
  };
  for (const key of ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[C', '\x1b[C', '\x1b[D']) {
    picker.handleInput(key); editor.handleInput(key);
    for (const width of [24, 80, 140]) {
      assert.deepEqual(card(width), picker.render(width).slice(1));
      assert.ok(editor.render(width).every(line => tui.visibleWidth(line) <= width));
    }
    assert.equal(editor.getText(), '$');
  }
  picker.handleInput('\r'); editor.handleInput('\r');
  const session = sessions.find(s => mentionLabel(s) === selected);
  assert.equal(editor.getText(), `$session:${session.id} `);
  assert.equal(editor.isShowingAutocomplete(), false);
  assert.equal(submitted, false);
  editor.setText('参考 '); editor.handleInput('$'); editor.handleInput('id-23');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.match(card(120).join('\n'), /1 个会话 · 1\/1/);
  assert.match(card(120).join('\n'), /会话 23/);
  editor.handleInput('\t');
  assert.equal(editor.getText(), '参考 $session:id-23 ');
  assert.equal(submitted, false);
});

test('percent uses the live active tool list without scanning sessions or claiming ordinary text', async () => {
  let reads = 0, active = ['read', 'bash'];
  const provider = mentionAutocomplete({ getSuggestions: async () => 'native',
    shouldTriggerFileCompletion: () => false, applyCompletion: () => 'native' },
    () => assert.fail('must not load sessions'), () => { reads++; return active; });
  const controller = new AbortController();
  const suggestions = (text, col = text.length) => provider.getSuggestions([text], 0, col, { signal: controller.signal });
  for (const text of ['100%', 'a%b', '@file', '/help', 'https://host/a%20b']) {
    assert.equal(await suggestions(text), 'native');
    assert.equal(provider.shouldTriggerFileCompletion([text], 0, text.length), false);
  }
  assert.equal(reads, 0);
  assert.equal(provider.shouldTriggerFileCompletion(['%'], 0, 1), true);
  assert.deepEqual((await suggestions('%')).items.map(i => i.value), ['%bash', '%read']);
  active = ['mcp__reader'];
  const { items, prefix } = await suggestions('用 %REA。', 6);
  assert.deepEqual(items.map(i => i.value), ['%mcp__reader']);
  assert.deepEqual(provider.applyCompletion(['用 %REA。'], 0, 6, items[0], prefix),
    { lines: ['用 %mcp__reader 。'], cursorLine: 0, cursorCol: '用 %mcp__reader '.length });
  assert.equal(provider.applyCompletion(['%'], 0, 1, { value: '%file' }, '%'), 'native');
  assert.equal(await suggestions('%bash'), null);
  controller.abort();
  assert.equal(await suggestions('%'), null);
  assert.equal(reads, 3);
});

test('real MagicEditor shows a tool card; Escape keeps the draft and Enter/Tab only insert', async () => {
  const { editor } = await editorHarness([], () => ['read', 'bash']);
  editor.onSubmit = () => assert.fail('selecting a tool must not submit');
  const wait = () => new Promise(resolve => setTimeout(resolve, 150));
  editor.handleInput('%'); await wait();
  assert.match(editor.render(80).join('\n'), /引用工具/);
  editor.handleInput('\x1b');
  assert.equal(editor.isShowingAutocomplete(), false);
  assert.equal(editor.getText(), '%');
  for (const key of ['\r', '\t']) {
    editor.setText('用 '); editor.handleInput('%'); editor.handleInput('re'); await wait();
    assert.match(editor.render(80).join('\n'), /1 个候选/);
    assert.equal(editor.getText(), '用 %re');
    editor.handleInput(key);
    assert.equal(editor.getText(), '用 %read ');
    assert.equal(editor.isShowingAutocomplete(), false);
  }
});

test('an aborted in-flight metadata load cannot reopen dollar suggestions', async () => {
  let finish;
  const provider = mentionAutocomplete({}, () => new Promise(resolve => { finish = resolve; }), () => []);
  const controller = new AbortController();
  const pending = provider.getSuggestions(['$'], 0, 1, { signal: controller.signal });
  controller.abort(); finish([{ id: 'late', name: 'late', cwd: '/work' }]);
  assert.equal(await pending, null);
});

test('unsupported completion internals fall back safely and non-session suggestions are untouched', async () => {
  const { mentionCompletionState } = await load('mention-picker');
  assert.equal(mentionCompletionState({ isShowingAutocomplete: () => true }), undefined);
  assert.equal(mentionCompletionState({ isShowingAutocomplete: () => false }), undefined);
  const item = { value: '/help' };
  assert.equal(mentionCompletionState({ isShowingAutocomplete: () => true,
    autocompleteList: { filteredItems: [item], getSelectedItem: () => item, setSelectedIndex() {} } }), undefined);
});

test('session list cache shares pending requests, expires, changes scope and retries errors', async () => {
  let time = 0, calls = 0, resolve;
  const ctx = { cwd: '/a', sessionManager: { getSessionDir: () => '/sessions' } };
  const cache = sessionListCache(() => { calls++; return new Promise(done => { resolve = done; }); }, () => time, 10);
  const first = cache.get(ctx);
  time = 100;
  assert.equal(cache.get(ctx), first, 'in-flight loads do not expire');
  resolve([{ id: 'a', allMessagesText: 'large transcript' }]);
  assert.deepEqual(await first, [{ id: 'a', allMessagesText: '' }]);
  assert.equal(cache.get(ctx), first);
  time = 111;
  const expired = cache.get(ctx);
  resolve([]); await expired;
  assert.equal(calls, 2);
  const scoped = cache.get({ ...ctx, cwd: '/b' });
  resolve([]); await scoped;
  assert.equal(calls, 3);
  cache.clear();
  const fresh = cache.get(ctx); resolve([]); await fresh;
  assert.equal(calls, 4);
  let attempts = 0;
  const retry = sessionListCache(async () => { if (++attempts === 1) throw new Error('offline'); return []; });
  await assert.rejects(retry.get(ctx), /offline/);
  assert.deepEqual(await retry.get(ctx), []);
});

test('clearing pending session loads does not resurrect stale cache entries', async () => {
  const ctx = { cwd: '/a', sessionManager: { getSessionDir: () => '/sessions' } };
  const resolvers = [];
  const cache = sessionListCache(() => new Promise(done => resolvers.push(done)));
  const old = cache.get(ctx); cache.clear();
  const current = cache.get(ctx);
  resolvers[0]([{ id: 'old' }]); await old;
  resolvers[1]([{ id: 'new' }]); await current;
  assert.equal(cache.get(ctx), current);
});

test('mentions are explicit, deduplicated, and leave file paths/email alone', () => {
  assert.deepEqual(referenceIds('参考 $session:abcd，和 $session:abcd $session:efgh'), ['abcd', 'efgh']);
  assert.deepEqual(referenceIds('@src/file.ts @session:abcd a$session:abcd test@example.com'), []);
});
test('inline dollar completion delegates native input, filters, inserts and cancels stale results', async () => {
  let calls = 0;
  const native = { triggerCharacters: ['#'], getSuggestions: async () => { calls++; return null; },
    applyCompletion: () => 'native', shouldTriggerFileCompletion: () => true };
  const provider = mentionAutocomplete(native, async () => [{ id: 'abc', name: '训练实验', cwd: '/work', firstMessage: '' }], () => []);
  const controller = new AbortController();
  const options = { signal: controller.signal };
  assert.deepEqual(provider.triggerCharacters, ['#', '$', '%']);
  await provider.getSuggestions(['@file'], 0, 5, options);
  assert.equal(calls, 1);
  const suggestions = await provider.getSuggestions(['参考 $训练'], 0, 6, options);
  assert.equal(suggestions.prefix, '$训练');
  assert.equal(suggestions.items[0].value, '$session:abc');
  assert.deepEqual(provider.applyCompletion(['参考 $训练 后文'], 0, 6, suggestions.items[0], '$训练'),
    { lines: ['参考 $session:abc  后文'], cursorLine: 0, cursorCol: 16 });
  assert.equal(provider.shouldTriggerFileCompletion(['$'], 0, 1), true);
  assert.equal(provider.shouldTriggerFileCompletion(['@'], 0, 1), true);
  controller.abort();
  assert.equal(await provider.getSuggestions(['$'], 0, 1, options), null);
  assert.deepEqual(referenceIds('$session:abc @session:old'), ['abc']);
});

test('command and inline picker share local metadata; submitted references cite the local file', async t => {
  const handlers = new Map(), commands = new Map();
  let completion, lists = 0, draft = 'draft';
  const local = { id: 'local-session', path: '/sessions/local.jsonl', name: 'Local session',
    cwd: '/work', firstMessage: '', modified: new Date() };
  t.mock.method(SessionManager, 'listAll', async () => { lists++; return [local]; });
  const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s };
  let commandCard;
  const ctx = { cwd: '/work', mode: 'tui', hasUI: true,
    sessionManager: { getSessionId: () => 'current', getSessionDir: () => join(getAgentDir(), 'sessions', '--work--') },
    ui: { notify() {}, getEditorText: () => draft, setEditorText: text => { draft = text; },
      custom: async factory => {
        let value;
        const picker = factory({ terminal: { rows: 40 }, requestRender() {} }, theme, {}, result => { value = result; });
        commandCard = picker.render(120);
        picker.handleInput('\r');
        return value;
      } },
  };
  register({ events: { on: (_, fn) => { completion = fn; } },
    on: (name, fn) => handlers.set(name, fn), registerCommand: (name, cmd) => commands.set(name, cmd) },
    { scan: async () => ({ sessions: [], warnings: [] }) });
  await commands.get('mention').handler('Local', ctx);
  assert.equal(draft, 'draft $session:local-session ');
  const event = { ctx, provider: {} }; completion(event);
  const result = await event.provider.getSuggestions(['$Local'], 0, 6, { signal: new AbortController().signal });
  assert.match(commandCard.join('\n'), /Local session/);
  assert.ok(commandCard.some(line => line.includes(result.items[0].label)));
  assert.equal(lists, 1);
  const transformed = await handlers.get('input')({ text: draft }, ctx);
  assert.equal(transformed.action, 'transform');
  assert.match(transformed.text, /\/sessions\/local.jsonl/);
});

test('resolve exact and unique prefixes only', () => {
  const sessions = [{ id: 'abcd-1' }, { id: 'abcd-2' }];
  assert.equal(resolveReference(sessions, 'abcd-1'), sessions[0]);
  assert.throws(() => resolveReference(sessions, 'abcd'), /不唯一/);
  assert.throws(() => resolveReference(sessions, 'missing'), /找不到/);
});
test('citation contains only ID and path, never session content or title', () => {
  const result = citeSessions([{ id: 'abcd', path: '/sessions/example.jsonl',
    name: 'secret title', firstMessage: 'secret prompt', allMessagesText: 'secret history'.repeat(10000) }]);
  assert.match(result, /\/sessions\/example.jsonl/);
  assert.match(result, /abcd/);
  assert.doesNotMatch(result, /secret/);
  assert.ok(result.length < 500);
});
test('registers command without replacing editor and leaves ordinary input untouched', async () => {
  const handlers = new Map(); const commands = new Map();
  register({ events: { on() {} }, on: (name, handler) => handlers.set(name, handler), registerCommand: (name, value) => commands.set(name, value) });
  assert.ok(commands.has('mention'));
  for (const event of ['input', 'session_start', 'session_switch', 'session_info_changed', 'session_shutdown']) assert.ok(handlers.has(event));
  assert.equal(await handlers.get('input')({ text: '@src/index.ts explain this' }, {}), undefined);
  for (const text of ['%', '%read', '100%', '@', '@@', '@session:old', '$', '参考 $keyword', '$HOME']) {
    assert.equal(await handlers.get('input')({ text }, {}), undefined);
  }
  assert.equal(await handlers.get('input')({ text: '参考 @ 本地目录' }, {}), undefined);
});
