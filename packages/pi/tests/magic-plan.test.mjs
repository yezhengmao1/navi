import test from 'node:test';
import assert from 'node:assert/strict';
import { load, tui } from './helpers.mjs';

const { default: register } = await load('../magic-plan/index');
const txt = text => ({ type: 'text', text });
const response = (status = 'done', reason = '实际结果符合验收条件') => ({ stopReason: 'stop',
  content: [txt(JSON.stringify({ status, reason }))], usage: { output: 5 } });
function setup(branch = []) {
  const hooks = {}, commands = {}, sent = [], reviews = [], tools = {}, widgets = {}, notices = [];
  let active = ['bash'];
  let aborts = 0;
  const ctx = { mode: 'tui', ui: { setStatus() {}, setWidget(k, v) {
    widgets[k] = typeof v === 'function' ? v({}, { fg: (_, s) => s }).render(60) : v;
  }, notify(s) { notices.push(s); } }, sessionManager: { getBranch: () => branch },
    model: {}, modelRegistry: { complete: async (...args) => { reviews.push(args); return response(); } },
    abort: () => aborts++, isIdle: () => true, hasPendingMessages: () => false };
  register({ on: (n, h) => hooks[n] = h, registerCommand: (n, c) => commands[n] = c.handler,
    registerTool: t => tools[t.name] = t, getActiveTools: () => active, setActiveTools: names => active = names,
    appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }), sendMessage: (...args) => sent.push(args) });
  assert.deepEqual(Object.keys(commands), ['plan']);
  const fire = (n, e = {}) => hooks[n](e, ctx);
  const turn = (content = [txt('交付结果')], toolResults = [], usage = { output: 3 }, outcome = 'completed') =>
    fire('turn_end', { message: { role: 'assistant', content, usage }, toolResults, outcome });
  const bash = (command, isError = false, output = 'test result', id = 'a') => turn(
    [{ type: 'toolCall', id: 'a', name: 'bash', arguments: { command } }],
    [{ toolName: 'bash', toolCallId: id, isError, content: [txt(output)] }]);
  fire('session_start');
  return { branch, ctx, fire, turn, bash, reviews, sent, widgets, notices, active: () => active,
    todos: items => tools.magic_plan_todos.execute('id', { items }, undefined, undefined, ctx), aborts: () => aborts, plan: s => commands.plan(s, ctx),
    state: () => branch.at(-1)?.data, settle: (overrides = {}) => fire('agent_before_settle', {
      outcome: 'completed', context: { pendingMessages: [], canContinue: true }, entries: [], continue: false, ...overrides }) };
}

test('explicit start only; no go alias, default cap, self-report tool or per-turn reviewer', async () => {
  const h = setup();
  for (const s of ['', 'status', '--tokens 0 run', '--tokens 2k', '--x bad', 'work ::']) await h.plan(s);
  assert.equal(h.sent.length, 0); assert.equal(await h.settle(), undefined);
  await h.plan('修复 CI'); await h.plan('不替换');
  assert.equal(h.state().goal, '修复 CI'); assert.equal(h.state().budget, null);
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0][1].triggerTurn, true);
  h.bash('npm test'); h.turn([txt('测试结果见上')], [], { output: 2_000_000 });
  await h.settle({ continue: true }); await h.settle({ context: { pendingMessages: [{}] } });
  h.ctx.hasPendingMessages = () => true; await h.settle(); assert.equal(h.reviews.length, 0);
  h.ctx.hasPendingMessages = () => false; await h.settle(); h.fire('agent_settled', { aborted: false });
  assert.equal(h.state().status, 'done'); assert.equal(h.state().used, 2_000_008);
  const [, context] = h.reviews[0]; assert.deepEqual(context.tools, []);
  const input = JSON.parse(context.messages[0].content);
  assert.equal(input.observations[0].command, 'npm test'); assert.equal(input.finalAnswer, '测试结果见上');
  await h.settle(); assert.equal(h.reviews.length, 1);
});

test('exact successful standalone check is sufficient; wrong, failed, mismatched or stale evidence is not', async () => {
  for (const attempt of [h => h.bash('npm test'), h => h.bash('npm test || true'), h => h.bash('npm test', true),
    h => h.bash('npm test', false, '', 'wrong'), h => { h.bash('npm test'); h.bash('touch changed'); },
    h => h.turn([txt('npm test passed')])].entries()) {
    const [i, run] = attempt, h = setup(); await h.plan('CI :: npm test'); run(h); h.turn();
    if (!(await h.settle())?.continue) h.fire('agent_settled', { aborted: false });
    assert.equal(h.state().status, i === 0 ? 'done' : 'active'); assert.equal(h.reviews.length, i === 0 ? 0 : 1);
  }
});

test('continue preserves prior drafts; repeated rejected submission with identical observations pauses', async () => {
  const h = setup(); await h.plan('修复 CI'); h.bash('npm test', true); h.turn();
  h.ctx.modelRegistry.complete = async () => response('continue', '需要通过测试');
  const prior = { type: 'custom', customType: 'prior', data: {} }, next = await h.settle({ entries: [prior] });
  assert.equal(next.entries[0], prior); assert.match(next.entries[1].content, /需要通过测试/); assert.equal(next.continue, true);
  h.bash('npm test', true); h.turn(); assert.equal(await h.settle(), undefined); assert.equal(h.state().status, 'paused');
});

test('fail closed on blocked, malformed, timeout/error, truncation or unexpected tool call', async () => {
  for (const r of [response('blocked'), response('unknown'), { ...response(), stopReason: 'length' },
    { ...response(), content: [txt('maybe')] }, { ...response(), content: [...response().content, { type: 'toolCall' }] }, null]) {
    const h = setup(); await h.plan('任务'); h.turn();
    h.ctx.modelRegistry.complete = async () => { if (!r) throw Error('unavailable'); return r; };
    assert.equal(await h.settle(), undefined); assert.equal(h.state().status, 'paused');
  }
});

test('explicit soft output budget counts judge and executor, missing usage pauses only with budget', async () => {
  for (const [arg, usage, status] of [['--tokens 1k run', { output: 999, input: 2e6 }, 'active'],
    ['--tokens 1k run', { output: 1000 }, 'paused'], ['--tokens 1k run', {}, 'paused'], ['run', {}, 'active']]) {
    const h = setup(); await h.plan(arg); h.turn([], [], usage); assert.equal(h.state().status, status);
    if (arg.includes('--tokens') && status === 'active') {
      await h.settle(); assert.equal(h.state().status, 'paused'); assert.equal(h.state().used, 1004);
      await h.plan('resume'); assert.equal(h.sent.length, 1);
    }
  }
});

test('restored branches pause without traffic, old goals ignored, abort/denial never reviewed', async () => {
  const original = setup(); await original.plan('branch A'); const h = setup([...original.branch]);
  assert.equal(h.state().status, 'paused'); assert.equal(h.sent.length, 0); await h.plan('resume');
  h.fire('tool_execution_end', { result: { terminate: true }, isError: true }); h.turn();
  assert.equal(h.state().status, 'paused'); assert.equal(h.aborts(), 1); await h.settle(); assert.equal(h.reviews.length, 0);
  await h.plan('resume'); h.fire('agent_settled', { aborted: true }); assert.equal(h.state().status, 'paused');
  await h.plan('clear'); assert.equal(h.state(), null); h.branch.push({ type: 'custom', customType: 'magic-go', data: original.state() });
  h.fire('session_tree'); await h.settle(); assert.equal(h.reviews.length, 0); assert.equal(original.state().status, 'active');
});

test('multi-step checklist is visible, branch-local and editable only during an active plan', async () => {
  const h = setup(), items = [{ title: '定位失败', status: 'doing' }, { title: '修复并复测', status: 'pending' }];
  await assert.rejects(h.todos(items)); await h.plan('修复 CI');
  assert.match(h.sent[0][0].content, /简单目标直接执行；多步目标先用 magic_plan_todos/);
  assert.deepEqual(h.active(), ['bash', 'magic_plan_todos']);
  for (const invalid of [[], [{ title: ' ', status: 'done' }], [{ title: 'x\ny', status: 'pending' }],
    Array(9).fill(items[0]), [{ title: 'x', status: 'unknown' }]]) await assert.rejects(h.todos(invalid));
  await h.todos(items); assert.match(h.widgets['magic-plan'].join('\n'), / 进行中 · 定位失败/);
  const fork = setup([...h.branch]); assert.equal(fork.state().status, 'paused');
  assert.deepEqual(fork.active(), ['bash']); assert.equal(fork.widgets['magic-plan'], undefined); await assert.rejects(fork.todos(items));
  await fork.plan('resume'); assert.match(fork.sent.at(-1)[0].content, /进行中 · 定位失败/);
  await fork.todos(items.map(t => ({ ...t, status: 'done' }))); await fork.plan('status');
  assert.match(fork.notices.at(-1), /TODO 2\/2\n已完成 · 定位失败/); assert.equal(fork.state().status, 'active');
  assert.match(h.widgets['magic-plan'][2], / TODO 0\/2/);
  await fork.plan('clear'); assert.equal(fork.widgets['magic-plan'], undefined); await assert.rejects(fork.todos(items));
});

test('TODO card uses Nerd Font status glyphs, theme colors and column-safe scheduling frame', async () => {
  const { renderTodoWidget } = await load('../magic-plan/todos');
  const items = ['pending', 'doing', 'done'].map(status => ({ status, title: '确认第 62 层及 max 的统计口径'.repeat(2) }));
  const theme = { fg: (color, text) => `\x1b[${{ border: 90, muted: 37, accent: 36, success: 32, dim: 2, text: 39 }[color]}m${text}\x1b[0m` };
  assert.deepEqual(renderTodoWidget(items, 0, theme), []);
  for (const width of [1, 5, 6, 17, 40, 120]) {
    const lines = renderTodoWidget(items, width, theme);
    assert.equal(lines[0], ''); assert.equal(lines.length, width < 6 ? 5 : 7);
    assert.ok(lines.slice(1).every(line => tui.visibleWidth(line) === width));
    if (width >= 6) assert.match(lines[1], /┌─+┐/);
  }
  const wide = renderTodoWidget(items, 120, theme).join('\n');
  for (const s of ['36m TODO 1/3', '37m 待办', '36m 进行中', '32m 已完成']) assert.ok(wide.includes(s));
  const h = setup(); h.ctx.mode = 'rpc'; await h.plan('任务'); await h.todos(items);
  assert.equal(h.widgets['magic-plan'][0], 'TODO 1/3'); assert.match(h.widgets['magic-plan'][2], /^进行中 · /);
});

test('TODO-only changes neither count as evidence nor invalidate a real acceptance check', async () => {
  const update = async h => {
    const items = [{ title: '验收已过（自述）', status: 'done' }];
    const result = await h.todos(items);
    h.turn([{ type: 'toolCall', id: 't', name: 'magic_plan_todos', arguments: { items } }],
      [{ toolCallId: 't', toolName: 'magic_plan_todos', content: result.content, isError: false }]);
  };
  const h = setup(); await h.plan('CI :: npm test'); await update(h); h.turn();
  assert.equal((await h.settle()).continue, true); // Judge says done, mandatory check still missing.
  const input = JSON.parse(h.reviews[0][1].messages[0].content);
  assert.deepEqual(input.observations, []); assert.equal(input.newEvidence, false);
  await update(h); h.turn(); await h.settle(); assert.equal(h.state().status, 'paused');
  await h.plan('resume'); h.bash('npm test'); await update(h); h.turn();
  await h.settle(); h.fire('agent_settled', { aborted: false }); assert.equal(h.state().status, 'done');
  assert.equal(h.reviews.length, 2); assert.deepEqual(h.active(), ['bash']); assert.equal(h.widgets['magic-plan'], undefined);
  await h.plan('简单任务'); assert.equal(h.state().todos, undefined);
});

test('abort at the final boundary wins even after a successful review', async () => {
  const h = setup(); await h.plan('任务'); h.turn(); await h.settle();
  h.fire('agent_settled', { aborted: true }); assert.equal(h.state().status, 'paused');
});

test('clearing or pausing while a review is in flight cannot revive it', async () => {
  for (const action of ['clear', 'pause']) {
    const h = setup(); await h.plan('任务'); h.turn(); let finish, signal;
    h.ctx.modelRegistry.complete = (_m, _c, opts) => { signal = opts.signal; return new Promise(resolve => finish = resolve); };
    const pending = h.settle(); h.ctx.isIdle = () => false; await h.plan(action); assert.equal(signal.aborted, true);
    finish(response('continue')); assert.equal(await pending, undefined); assert.equal(h.state()?.status, action === 'clear' ? undefined : 'paused');
  }
});
