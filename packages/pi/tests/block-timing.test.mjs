import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load, root, tui } from './helpers.mjs';
const { BlockClock, blockTimingAdapter, messageKey, timingRow, guardTimingLabel, default: register } = await load('block-timing');
const native = path => import(pathToFileURL(join(root, 'dist/modes/interactive', path)).href);
const { initTheme } = await native('theme/theme.js');
initTheme('dark', false);
const { AssistantMessageComponent } = await native('components/assistant-message.js');
const { ToolExecutionComponent } = await native('components/tool-execution.js');
const plain = lines => lines.map(tui.stripTerminalSequences).join('\n');
const message = () => ({ role: 'assistant', provider: 'test', model: 'test', timestamp: 1,
  content: [{ type: 'thinking', thinking: '分析中文' }, { type: 'text', text: 'Hello world' }], stopReason: 'stop' });

test('discovery skips previously decorated content but updateContent decorates new children', () => {
  let reads = 0;
  const m = { ...message(), get content() { reads++; return [{ type: 'text', text: 'hello' }]; } };
  const node = {
    lastMessage: m,
    contentContainer: { children: [{}, { render: () => ['hello'] }] },
    updateContent() { this.contentContainer.children = [{}, { render: () => ['new'] }]; },
  };
  const adapter = blockTimingAdapter(new BlockClock(), s => s);
  const root = { children: [node] };
  adapter.update(root);
  assert.ok(reads > 0);
  reads = 0;
  for (let i = 0; i < 100; i++) adapter.update(root);
  assert.equal(reads, 0, 'unchanged history must not be scanned again');
  node.updateContent();
  assert.ok(reads > 0);
  assert.match(node.contentContainer.children[1].render(80).join('\n'), /Output/);
  adapter.dispose();
});

test('file tool titles lose OSC 8 links without changing colors, output or other tools', () => {
  for (const terminator of ['\x07', '\x1b\\']) {
    for (const toolName of ['read', 'edit', 'write', 'bash']) {
      const path = '\x1b[36m/tmp/file.ts\x1b[39m';
      const linked = `\x1b]8;;file:///tmp/file.ts${terminator}${path}\x1b]8;;${terminator}`;
      const node = { toolName, toolCallId: 'a', updateResult() {}, render: () => [`${toolName} ${linked}`, linked] };
      const original = node.render;
      const adapter = blockTimingAdapter(new BlockClock(), s => s);
      adapter.update({ children: [node] });
      const rendered = node.render(80);
      assert.deepEqual(rendered, [`${toolName} ${toolName === 'bash' ? linked : path}`, linked]);
      adapter.dispose();
      assert.equal(node.render, original);
    }
  }
});

test('unchanged assistant blocks reuse their render array; live labels and content still update', () => {
  const clock = new BlockClock();
  const m = { ...message(), content: [{ type: 'text', text: 'hello' }] };
  let now = 1000, source = Object.freeze(['hello']);
  const child = { render: () => source };
  const node = { lastMessage: m, contentContainer: { children: [{}, child] }, updateContent() {} };
  clock.update(messageKey(m), 'text_start', 0, now);
  const adapter = blockTimingAdapter(clock, s => s, () => now);
  adapter.update({ children: [node] });
  const first = child.render(60);
  assert.strictEqual(child.render(60), first);
  now += 1000;
  const tick = child.render(60);
  assert.match(plain(tick), /Output +1\.0s/);
  assert.match(plain(first), /Output +0\.0s/);
  source = Object.freeze(['new body']);
  assert.equal(child.render(60)[1], 'new body');
  adapter.dispose();
});

test('stable history skips clock and styling work without freezing palette or live timing', () => {
  const clock = new BlockClock(), m = { ...message(), content: [{ type: 'text', text: 'body' }] }, key = messageKey(m);
  const lines = Object.freeze(['body']);
  const child = { render: () => lines };
  const node = { lastMessage: m, contentContainer: { children: [{}, child] }, updateContent() {} };
  let color = 90, palette = {}, styles = 0, reads = 0;
  const adapter = blockTimingAdapter(clock, s => { styles++; return `\x1b[${color}m${s}\x1b[39m`; },
    () => { reads++; return 1500; }, undefined, () => palette);
  adapter.update({ children: [node] });
  const first = child.render(60); assert.match(plain(first), /Output/); styles = 0;
  for (let i = 0; i < 50; i++) assert.strictEqual(child.render(60), first);
  assert.equal(styles, 0); assert.equal(reads, 0);
  color = 32; palette = {};
  assert.ok(child.render(60)[0].includes('\x1b[32m'));
  clock.update(key, 'text_start', 0, 500);
  assert.match(plain(child.render(60)), /1\.0s/);
  assert.equal(reads, 1);
  clock.finish(key, 750);
  assert.match(plain(child.render(60)), /0\.3s/);
  assert.equal(reads, 1);
  adapter.dispose();
});

test('tool redraws reuse native or decorated arrays without hiding result or style changes', () => {
  const clock = new BlockClock();
  let source = Object.freeze(['', 'bash test', 'old body']);
  let style = '';
  const node = { toolName: 'bash', toolCallId: 'a', updateResult() {}, render: () => source };
  const adapter = blockTimingAdapter(clock, s => style + s, () => 1000);
  adapter.update({ children: [node] });
  assert.strictEqual(node.render(60), source, 'untimed bash needs no decoration');
  node.result = { durationMs: 100 };
  const first = node.render(60);
  assert.match(plain(first), /bash test +0\.1s/);
  assert.strictEqual(node.render(60), first);
  style = '\x1b[2m';
  assert.notStrictEqual(node.render(60), first);
  source = Object.freeze(['bash test', 'changed body']);
  const changed = node.render(40);
  assert.match(plain(changed), /^bash test +0\.1s/);
  assert.equal(changed[1], 'changed body');
  assert.equal(first[2], 'old body');
  assert.equal(tui.visibleWidth(changed[0]), 40);
  adapter.dispose();
});

test('turn completion closes only active spans, preserves completed history and clears tracking', () => {
  const clock = new BlockClock();
  // Completed history must never be walked at agent_end, even in huge sessions.
  for (let i = 0; i < 10_000; i++) clock.messages.set(`old-${i}`, {
    values() { throw new Error('historical scan'); },
  });
  clock.update('current', 'thinking_start', 0, 10);
  clock.update('current', 'text_start', 1, 20);
  clock.startTool('done', 10); clock.finishTool('done', 20, 8);
  clock.startTool('running', 15);
  clock.finishActive(50);
  assert.equal(clock.elapsed('current', [0], 100), 10);
  assert.equal(clock.elapsed('current', [1], 100), 30);
  assert.deepEqual(clock.tools.get('done'), { start: 10, end: 20, duration: 8 });
  assert.equal(clock.tools.get('running').end, 50);
  clock.finishActive(100);
  assert.equal(clock.tools.get('running').end, 50);
  clock.finishTool('running', 110, 95);
  assert.deepEqual(clock.tools.get('running'), { start: 15, end: 110, duration: 95 }, 'late final execution timing overrides estimated close');
  const restored = { kind: 'text', start: 60 };
  clock.restoreMessage('restored', new Map([[0, restored]]));
  clock.finishActive(80);
  assert.equal(restored.end, 80);
  clock.startTool('orphan', 90);
  const orphan = clock.tools.get('orphan');
  clock.clear(); clock.finishActive(100);
  assert.equal(orphan.end, undefined);
});

test('stream deltas and finish only inspect active blocks, not completed content in the same message', () => {
  const clock = new BlockClock();
  for (let i = 0; i < 5000; i++) clock.update('long', 'text_start', i, i);
  const history = clock.messages.get('long');
  history[Symbol.iterator] = history.values = () => { throw new Error('historical block traversal'); };
  for (let i = 0; i < 100; i++) clock.update('long', 'text_delta', 4999, 5000 + i);
  clock.update('long', 'thinking_start', 5000, 5100);
  assert.equal(clock.elapsed('long', [4999, 5000], 5200), 201);
  clock.finish('long', 5300);
  assert.equal(clock.elapsed('long', [5000], 9000), 200);
  assert.equal(clock.elapsed('missing', [0], 9000), undefined);
});

test('restored simultaneous active blocks close correctly on transitions and replacement', () => {
  const clock = new BlockClock();
  const a = { kind: 'thinking', start: 10 }, b = { kind: 'text', start: 20 };
  clock.restoreMessage('a', new Map([[0, a], [1, b]]));
  clock.update('a', 'text_delta', 1, 30);
  assert.equal(a.end, 30); assert.equal(b.end, undefined);
  clock.restoreMessage('a', new Map([[2, { kind: 'text', start: 40 }]]));
  clock.finishActive(50);
  assert.equal(b.end, undefined, 'replacement must untrack old open spans');
  assert.equal(clock.elapsed('a', [2], 100), 10);
  clock.update('a', 'text_start', 3, 60);
  clock.clear(); clock.finishActive(80);
  assert.equal(clock.elapsed('a', [3], 100), undefined);
});

test('separate block clocks exclude initial waiting, close on end/transition, freeze on abort', () => {
  const clock = new BlockClock();
  clock.update('a', 'thinking_start', 0, 1000);
  clock.update('a', 'thinking_delta', 0, 1200);
  clock.update('a', 'thinking_end', 0, 1500);
  clock.update('a', 'text_start', 1, 2000);
  clock.update('a', 'text_delta', 1, 2500);
  assert.equal(clock.elapsed('a', [0], 9000), 500);
  assert.equal(clock.elapsed('a', [1], 2600), 600);
  clock.finish('a', 2800);
  assert.equal(clock.elapsed('a', [1], 9999), 800);
  assert.equal(clock.elapsed('unknown', [0], 9999), undefined);
  clock.update('b', 'thinking_delta', 0, 3000);
  clock.update('b', 'text_start', 1, 3100);
  assert.equal(clock.elapsed('b', [0], 9999), 100);
});

test('right aligned annotation fits ANSI and CJK even at narrow widths', () => {
  for (const width of [0, 1, 4, 8, 20, 80]) {
    const row = timingRow('\x1b[36m中文标题很长\x1b[0m', '12.6s', width, s => `\x1b[2m${s}\x1b[0m`);
    assert.equal(tui.visibleWidth(row), width);
  }
});

test('timing labels leave two background-painted columns clear for overlay scrollbars', () => {
  for (const width of [0, 1, 2, 4, 8, 20, 80]) {
    const row = timingRow('bash ' + 'x'.repeat(100), '0.1s', width, s => s,
      s => `\x1b[44m${s}\x1b[49m`);
    const text = tui.stripTerminalSequences(row);
    assert.equal(tui.visibleWidth(row), width);
    assert.ok(text.endsWith(' '.repeat(Math.min(2, width))));
    if (width >= 8) {
      assert.ok(text.endsWith('0.1s  '));
      assert.ok((text.slice(0, -1) + '│').includes('0.1s'));
      assert.ok(row.endsWith('  \x1b[49m'));
    }
  }
});

test('native assistant blocks render timings, survive update/collapse/resize, restore cleanly', () => {
  const m = message();
  const clock = new BlockClock();
  const key = messageKey(m);
  clock.update(key, 'thinking_start', 0, 0);
  clock.update(key, 'thinking_end', 0, 8200);
  clock.update(key, 'text_start', 1, 8300);
  clock.finish(key, 11700);
  const node = new AssistantMessageComponent(m);
  const original = node.updateContent;
  const tree = { getMountedRoots: () => [{ children: [node] }] };
  const adapter = blockTimingAdapter(clock, s => s, () => 15000);
  adapter.update(tree);
  let result = plain(node.render(60));
  assert.match(result, /Thinking +8\.2s/);
  assert.match(result, /\n Output +3\.4s/);
  assert.match(result, /分析中文/);
  node.setHideThinkingBlock(true);
  result = plain(node.render(60));
  assert.match(result, /Thinking\.\.\. +8\.2s/);
  assert.doesNotMatch(result, /分析中文/);
  node.setHideThinkingBlock(false);
  node.invalidate();
  adapter.update(tree);
  result = plain(node.render(60));
  assert.equal((result.match(/8\.2s/g) ?? []).length, 1);
  for (const width of [8, 20, 80]) for (const line of node.render(width)) assert.ok(tui.visibleWidth(line) <= width);
  adapter.dispose();
  assert.equal(node.updateContent, original);
  assert.doesNotMatch(plain(node.render(60)), /8\.2s|3\.4s/);
  assert.equal(m.content[0].thinking, '分析中文');
});

test('tools render without a decorative left rail, preserving native padding, background, body, timing and cache', () => {
  const fg = '\x1b[36m', reset = '\x1b[39m', bg = '\x1b[42m';
  const source = Object.freeze(['', ' bash', `${fg} 好 │ kept${reset}`, 'unindented']);
  for (const shell of ['default', 'self']) {
    const tool = { toolCallId: 'a', toolName: 'bash', getRenderShell: () => shell, outputPad: 1,
      updateResult() {}, render: () => source };
    const adapter = blockTimingAdapter(new BlockClock(), s => s, () => 1000,
      (text, node) => node.getRenderShell?.() === 'self' ? text : `${bg}${text}\x1b[49m`);
    adapter.update({ children: [tool] });
    for (const width of [2, 5, 80]) {
      assert.strictEqual(tool.render(width), source);
    }
    tool.outputPad = 0;
    assert.strictEqual(tool.render(80), source);
    tool.outputPad = 1;
    tool.result = { durationMs: 100 };
    const timed = tool.render(80);
    assert.strictEqual(tool.render(80), timed, 'unchanged timed tool must reuse cached array');
    assert.match(plain(timed), /^\n bash +0\.1s  \n 好 │ kept\nunindented$/);
    assert.equal(timed[2], source[2]);
    assert.equal(timed[3], source[3]);
    assert.equal(timed[1].includes(bg), shell === 'default');
    adapter.dispose();
  }
  const nativeTool = new ToolExecutionComponent('bash', 'n1', { command: 'echo hi' }, { outputPad: 1 }, undefined, { requestRender() {} }, '/tmp');
  nativeTool.updateResult({ content: [{ type: 'text', text: 'col1 │ col2' }], durationMs: 250, isError: false });
  const adapter = blockTimingAdapter(new BlockClock(), s => s);
  adapter.update({ children: [nativeTool] });
  const rendered = nativeTool.render(60);
  assert.strictEqual(nativeTool.render(60), rendered);
  const lines = rendered.map(tui.stripTerminalSequences);
  assert.ok(lines.every(line => !line.startsWith('│')), 'native tool must not add a decorative left rail');
  assert.ok(lines.some(line => line.startsWith(' ') && line.includes('0.3s')));
  assert.ok(lines.some(line => line.includes('col1 │ col2')));
  adapter.dispose();
});

test('native tool blocks use distinct live clocks and persisted final duration', () => {
  const clock = new BlockClock();
  clock.tools.set('a', { start: 1000 });
  clock.tools.set('b', { start: 2000 });
  const a = new ToolExecutionComponent('bash', 'a', { command: 'pwd' }, {}, undefined, { requestRender() {} }, '/tmp');
  const b = new ToolExecutionComponent('read', 'b', { path: 'x' }, {}, undefined, { requestRender() {} }, '/tmp');
  const adapter = blockTimingAdapter(clock, s => s, () => 3500);
  adapter.update({ children: [a, b] });
  assert.match(plain(a.render(60)), /2\.5s/);
  assert.match(plain(b.render(60)), /1\.5s/);
  a.updateResult({ content: [{ type: 'text', text: 'done' }], durationMs: 1234, isError: false });
  clock.clear();
  assert.match(plain(a.render(60)), /1\.2s/);
  a.setExpanded(true);
  assert.match(plain(a.render(60)), /1\.2s/);
  assert.doesNotMatch(plain(b.render(60)), /\d\.\ds/);
  adapter.dispose();
  assert.doesNotMatch(plain(a.render(60)), /1\.2s/);
});

test('consecutive thinking blocks group their own durations; old messages remain unchanged', () => {
  const m = message();
  m.content.splice(1, 0, { type: 'thinking', thinking: '第二段' });
  const clock = new BlockClock();
  clock.update(messageKey(m), 'thinking_start', 0, 0);
  clock.update(messageKey(m), 'thinking_end', 0, 1000);
  clock.update(messageKey(m), 'thinking_start', 1, 1000);
  clock.finish(messageKey(m), 3000);
  const node = new AssistantMessageComponent(m);
  const adapter = blockTimingAdapter(clock, s => s);
  adapter.update({ children: [node] });
  assert.match(plain(node.render(60)), /Thinking +3\.0s/);
  assert.match(plain(node.render(60)), /Output/);
  adapter.dispose();
});

test('lifecycle persists only custom data, restores branch and cleans up', () => {
  const handlers = new Map();
  const entries = [];
  const pi = { events: { on: () => () => {} }, on: (name, fn) => handlers.set(name, fn), appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) };
  const controller = register(pi);
  const ctx = { mode: 'tui', ui: { theme: { fg: (_, s) => s } }, sessionManager: { getBranch: () => entries } };
  const m = message();
  const node = new AssistantMessageComponent(m);
  const tree = { children: [node], requestRender() {} };
  handlers.get('session_start')({}, ctx);
  controller.mount(tree, ctx);
  handlers.get('agent_start')({}, ctx);
  handlers.get('message_update')({ message: m, assistantMessageEvent: { type: 'text_start', contentIndex: 1 } });
  handlers.get('message_end')({ message: m });
  handlers.get('agent_end')();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].customType, 'magic-ui:block-timing');
  assert.match(plain(node.render(60)), /Output +0\.0s/);
  handlers.get('session_switch')({}, ctx);
  assert.match(plain(node.render(60)), /Output +0\.0s/);
  entries.length = 0;
  handlers.get('session_tree')({}, ctx);
  assert.match(plain(node.render(60)), /Output/);
  assert.doesNotMatch(plain(node.render(60)), /0\.0s/);
  handlers.get('session_shutdown')();
});

test('session replacement never reads stale ctx from assistant or tool render callbacks', () => {
  const handlers = new Map();
  const controller = register({ events: { on: () => () => {} }, on: (name, fn) => handlers.set(name, fn) });
  let stale = false;
  const ctx = { get ui() {
    assert.equal(stale, false, 'stale session ctx');
    return { theme: { fg: (_, s) => s, bg: (_, s) => s } };
  } };
  const node = new AssistantMessageComponent(message());
  const tool = { toolCallId: 'a', toolName: 'bash', result: { durationMs: 100 },
    updateResult() {}, render: () => ['bash test'] };
  controller.mount({ children: [node, tool], requestRender() {} }, ctx);
  const children = node.contentContainer.children.filter(child => typeof child.render === 'function');
  stale = true;
  assert.doesNotThrow(() => node.render(80));
  assert.doesNotThrow(() => tool.render(80));
  handlers.get('session_shutdown')();
  for (const child of children) {
    assert.doesNotMatch(plain(child.render(80)), / Output| Thinking$/);
  }
  controller.dispose();
});

test('child wrappers are restored on streaming replacement, detach and disposal', () => {
  for (const action of ['update', 'detach', 'dispose']) {
    let active = true;
    const child = { render: () => ['hello'] };
    const original = child.render;
    const node = { lastMessage: { ...message(), content: [{ type: 'text', text: 'hello' }] },
      contentContainer: { children: [{}, child] },
      updateContent() { this.contentContainer.children = [{}, { render: () => ['new'] }]; } };
    const adapter = blockTimingAdapter(new BlockClock(), s => { assert.ok(active); return s; });
    adapter.update({ children: [node] });
    const wrapped = child.render;
    if (action === 'update') node.updateContent();
    else if (action === 'detach') adapter.update({ children: [] });
    else adapter.dispose();
    active = false;
    assert.equal(child.render, original, action);
    assert.deepEqual(wrapped.call(child, 80), ['hello'], 'retained wrapper must also be inert');
    adapter.dispose();
  }
});

test('guard stages exclude execution while reviewing, waiting, or blocked', () => {
  const guard = { toolCallId: 'a', reviewMs: 1200, waitMs: 0, phase: 'confirm', phaseStarted: 2000 };
  assert.equal(guardTimingLabel(guard, 99999, 7300), '审查 1.2s · 等待确认 5.3s');
  assert.equal(guardTimingLabel({ ...guard, phase: undefined, waitMs: 5300, status: 'passed' }, 100, 9000), '审查 1.2s · 等待确认 5.3s · 执行 0.1s');
  assert.match(guardTimingLabel({ ...guard, phase: undefined, status: 'blocked' }, 99999, 9000), /已阻止$/);
  assert.doesNotMatch(guardTimingLabel({ ...guard, status: 'interrupted' }, 99999, 9000), /执行/);
  assert.equal(guardTimingLabel(undefined, 100, 9000), '0.1s');
});

test('truncated timing titles paint the ellipsis in all tool states and fit narrow widths', () => {
  for (const bg of ['\x1b[44m', '\x1b[42m', '\x1b[41m']) {
    for (const width of [0, 1, 4, 6, 7, 8, 20, 80]) {
      const row = timingRow(`${bg}\x1b[1mbash scp 中文 ${'x'.repeat(100)} (timeout: 120)\x1b[0m`,
        '3.9s', width, s => s, s => `${bg}${s}\x1b[49m`);
      assert.equal(tui.visibleWidth(row), width);
      if (width >= 9) {
        assert.ok(row.includes(`${bg}…`), 'ellipsis must restore the tool background');
      }
    }
  }
});

test('timing tail paints padding and label with the tool background and resets title attributes', () => {
  const backgrounds = { pending: '\x1b[44m', success: '\x1b[42m', error: '\x1b[41m' };
  for (const bg of Object.values(backgrounds)) {
    const row = timingRow(`${bg}\x1b[1mbash\x1b[22m\x1b[49m`, '1.2s', 30,
      s => `\x1b[90m${s}\x1b[39m`, s => `${bg}${s}\x1b[49m`);
    const tail = row.slice(row.lastIndexOf(bg));
    assert.ok(tail.startsWith(bg + '\x1b[22;23;39m'));
    assert.match(tail, / +\x1b\[90m1\.2s/);
    assert.ok(tail.endsWith('\x1b[49m'));
    assert.equal(tui.visibleWidth(row), 30);
  }
});

test('decorate aligns native cursor, thinking groups, whitespace, hidden overrides and empty hidden labels', () => {
  const m = {
    role: 'assistant', provider: 'test', model: 'test', timestamp: 42, stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: '   ' },
      { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} },
      { type: 'thinking', thinking: '  ' },
      { type: 'thinking', thinking: '思路一' },
      { type: 'thinking', thinking: '思路二' },
      { type: 'text', text: '   ' },
      { type: 'text', text: '正文一' },
      { type: 'text', text: '正文二' },
      { type: 'thinking', thinking: '隐藏思考' },
      { type: 'toolCall', id: 'tc2', name: 'read', arguments: {} },
      { type: 'thinking', thinking: '尾思考' },
      { type: 'text', text: ' \n ' },
    ],
  };
  const clock = new BlockClock();
  const key = messageKey(m);
  const record = (type, index, start, duration) => {
    clock.update(key, `${type}_start`, index, start);
    clock.update(key, `${type}_end`, index, start + duration);
  };
  record('thinking', 0, 0, 9900);
  record('thinking', 2, 1000, 500);
  record('thinking', 3, 1500, 1000);
  record('thinking', 4, 2500, 2000);
  record('text', 6, 5000, 4100);
  record('text', 7, 9100, 5200);
  record('thinking', 8, 15000, 6300);
  record('thinking', 10, 22000, 7400);

  const node = new AssistantMessageComponent(m);
  const adapter = blockTimingAdapter(clock, s => s);
  adapter.update({ children: [node] });

  // Collapse only the middle thinking run (run 1), leaving runs 0 and 2 expanded.
  node.thinkingVisibilityOverrides.set(1, true);
  node.updateContent(m);
  const mixed = plain(node.render(60));
  assert.match(mixed, /Thinking +3\.5s[\s\S]*思路一[\s\S]*思路二[\s\S]*Output +4\.1s[\s\S]*正文一[\s\S]*Output +5\.2s[\s\S]*正文二[\s\S]*Thinking\.\.\. +6\.3s[\s\S]*Thinking +7\.4s[\s\S]*尾思考/);
  assert.doesNotMatch(mixed, /9\.9s|隐藏思考/);

  // Hidden thinking runs with an empty label omit both child and spacer in native Pi.
  node.setHiddenThinkingLabel('');
  node.setHideThinkingBlock(true);
  const noLabel = plain(node.render(60));
  assert.match(noLabel, /Output +4\.1s[\s\S]*正文一[\s\S]*Output +5\.2s[\s\S]*正文二/);
  assert.doesNotMatch(noLabel, /3\.5s|6\.3s|7\.4s|Thinking/);

  // Restoring a visible hidden label re-aligns collapsed thinking timings cleanly.
  node.setHiddenThinkingLabel('Thinking...');
  const collapsed = plain(node.render(60));
  assert.match(collapsed, /Thinking\.\.\. +3\.5s[\s\S]*Output +4\.1s[\s\S]*Output +5\.2s[\s\S]*Thinking\.\.\. +6\.3s[\s\S]*Thinking\.\.\. +7\.4s/);

  adapter.dispose();
  assert.doesNotMatch(plain(node.render(60)), /3\.5s|4\.1s|5\.2s|6\.3s|7\.4s/);
});

test('decorate scans many thinking blocks linearly without slicing m.content', () => {
  const runs = 300;
  const rawContent = [];
  const children = [];
  const clock = new BlockClock();
  const m = { role: 'assistant', provider: 'test', model: 'test', timestamp: 99, stopReason: 'stop', content: null };
  const key = messageKey(m);
  const blockChildren = new Map();

  for (let r = 0; r < runs; r++) {
    const idx = rawContent.length;
    rawContent.push({ type: 'thinking', thinking: `thought-${r}` });
    rawContent.push({ type: 'toolCall', id: `tc-${r}`, name: 'bash', arguments: {} });
    clock.update(key, 'thinking_start', idx, r * 1000);
    clock.update(key, 'thinking_end', idx, r * 1000 + (r + 1) * 100);
    children.push({}); // native Spacer before each thinking run
    const child = { render: () => [`body-${r}`] };
    children.push(child);
    blockChildren.set(r, child);
  }
  const finalTextIndex = rawContent.length;
  rawContent.push({ type: 'text', text: 'final answer' });
  rawContent.push({ type: 'text', text: '   ' });
  clock.update(key, 'text_start', finalTextIndex, 900_000);
  clock.update(key, 'text_end', finalTextIndex, 901_200);
  children.push({}); // native Spacer between last thinking run and final text
  const finalChild = { render: () => ['final answer'] };
  children.push(finalChild);

  let sliceCalls = 0;
  let indexReads = 0;
  m.content = new Proxy(rawContent, {
    get(target, prop, receiver) {
      if (prop === 'slice') {
        sliceCalls++;
        return (...args) => Array.prototype.slice.apply(target, args);
      }
      if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads++;
      return Reflect.get(target, prop, receiver);
    },
  });

  const node = { lastMessage: m, contentContainer: { children }, updateContent() {} };
  const adapter = blockTimingAdapter(clock, s => s);
  adapter.update({ children: [node] });

  assert.equal(sliceCalls, 0, 'decorate must not slice m.content for thinking blocks');
  assert.ok(indexReads <= rawContent.length * 2, `expected linear index reads (<= ${rawContent.length * 2}), got ${indexReads}`);
  assert.match(plain(blockChildren.get(0).render(60)), /Thinking +0\.1s +\nbody-0/);
  assert.match(plain(blockChildren.get(150).render(60)), /Thinking +15\.1s +\nbody-150/);
  assert.match(plain(blockChildren.get(runs - 1).render(60)), /Thinking +30\.0s +\nbody-299/);
  assert.match(plain(finalChild.render(60)), /Output +1\.2s +\nfinal answer/);
  adapter.dispose();
});
