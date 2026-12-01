import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './helpers.mjs';
const { default: registerGuard } = await load('../safety-guard');

function harness() {
  const handlers = new Map();
  const emitted = [], blocked = [];
  registerGuard({
    on: (name, fn) => handlers.set(name, fn),
    registerCommand() {}, registerFlag() {}, getFlag: () => true, appendEntry() {},
    // The guard publishes timing and offers each confirmation on agent-team:approval.
    // With no host listening, the approval request is left unhandled and the guard
    // falls through to its normal (dialog or no-UI block) behavior.
    events: {
      emit: (name, data) => {
        if (name === 'herdr:blocked') { blocked.push(data); return; }
        assert.ok(name === 'safety-guard:timing' || name === 'agent-team:approval', `unexpected event ${name}`);
        emitted.push(name);
      },
    },
  });
  const ctx = { cwd: '/tmp', hasUI: false, model: undefined,
    ui: { custom: () => assert.fail('unexpected dialog') },
  };
  const run = (input, toolName = 'bash', toolCallId = 'call') =>
    handlers.get('tool_call')({ toolCallId, toolName, input }, ctx);
  return { ctx, run, emitted, blocked };
}

for (const [toolName, input] of [
  ['bash', { command: 'echo before; rm file; echo after' }],
  ['bash', { command: 'git reset --hard' }],
  ['bash', { command: 'find /' }],
  ['bash', { command: 'echo denied > /etc/passwd' }],
  ['bash', { command: 'echo denied >> ~/.bashrc' }],
  ['write', { path: '/etc/passwd', content: 'content' }],
  ['edit', { path: '/etc/passwd', edits: [{ oldText: 'a', newText: 'b' }] }],
]) {
  test(`no UI blocks ${toolName}: ${input.command ?? input.path}`, async () => {
    assert.equal((await harness().run(input, toolName)).block, true);
  });
}

for (const kind of ['risk', 'load']) {
  for (const review of ['medium', 'high', 'no model', 'no auth', 'malformed', 'offline', 'low']) {
    test(`${kind} review without UI: ${review}`, async () => {
      const { ctx, run } = harness();
      if (review !== 'no model') ctx.model = {};
      ctx.modelRegistry = {
        hasConfiguredAuth: () => review !== 'no auth',
        complete: async () => {
          if (review === 'offline') throw new Error('offline');
          const text = review === 'malformed' ? '?' : JSON.stringify({ [kind]: review, reason: 'reviewed' });
          return { content: [{ type: 'text', text }] };
        },
      };
      const name = review.replaceAll(' ', '-'); // Keep reviewer cache keys distinct.
      const result = await run({ command: kind === 'risk' ? `mv ${name} ${name}-new` : `find / -name ${name}` });
      if (review === 'low') assert.equal(result, undefined);
      else assert.equal(result.block, true);
    });
  }
}

test('move risk review reports a private permission wait to Herdr', async () => {
  const { ctx, run, blocked } = harness();
  Object.assign(ctx, { hasUI: true, mode: 'tui' });
  const label = '等待操作确认';
  ctx.ui.custom = async (_factory, options) => {
    assert.deepEqual(blocked, [{ active: true, label }]);
    assert.deepEqual(options.blocked, { kind: 'permission', message: label });
    return { allow: false };
  };
  const result = await run({ command: 'mv -n -- .pi/collaborators.json "$dest"' });
  assert.equal(result.block, true);
  assert.deepEqual(blocked, [{ active: true, label }, { active: false }]);
});

test('parallel local rejections keep their own feedback', async () => {
  const { ctx, run, blocked } = harness();
  ctx.hasUI = true;
  const decisions = [];
  ctx.ui.custom = () => new Promise(resolve => decisions.push(resolve));
  const calls = ['one', 'two'].map(name => run({ command: `rm ${name}` }, 'bash', name));
  decisions[1]({ allow: false, feedback: 'second decision' });
  await calls[1];
  assert.ok(!blocked.some(event => !event.active));
  decisions[0]({ allow: false, feedback: 'first decision' });
  const [first, second] = await Promise.all(calls);
  assert.deepEqual(blocked.at(-1), { active: false });
  assert.match(first.reason, /first decision/);
  assert.match(second.reason, /second decision/);
});

test('only explicit local consent allows a guarded operation', async () => {
  const { ctx, run } = harness();
  ctx.hasUI = true;
  for (const decision of [undefined, { allow: 'yes' }, { allow: false }, { allow: true }]) {
    ctx.ui.custom = async () => decision;
    const result = await run({ command: 'rm example' });
    if (decision?.allow === true) assert.equal(result, undefined);
    else assert.equal(result.block, true);
  }
});

test('abort during RPC confirmation overrides late consent', async () => {
  const { ctx, run } = harness();
  const controller = new AbortController();
  Object.assign(ctx, { hasUI: true, mode: 'rpc', signal: controller.signal });
  ctx.ui.confirm = async () => { controller.abort(); return true; };
  assert.equal((await run({ command: 'rm example' })).block, true);
});

test('a legacy managed invocation cannot substitute local consent', async () => {
  const { ctx, run } = harness();
  ctx.hasUI = true;
  const original = process.argv;
  try {
    process.argv = [...original, '--team-approval-config', '/unused'];
    assert.equal((await run({ command: 'rm example' })).block, true);
  } finally { process.argv = original; }
});

test('a listening host (Feishu worker) auto-denies a genuine rm without a dialog', async () => {
  // Reproduce the worker's bridge: claim safety-guard approvals and deny with feedback.
  const handlers = new Map();
  let busHandler;
  const feedback = '此会话由飞书驱动：删除已自动拒绝';
  registerGuard({
    on: (name, fn) => handlers.set(name, fn),
    registerCommand() {}, registerFlag() {}, getFlag: () => true, appendEntry() {},
    events: {
      emit: (name, data) => {
        if (name === 'agent-team:approval') busHandler?.(data);
      },
      on: (name, fn) => { if (name === 'agent-team:approval') busHandler = fn; return () => {}; },
    },
  });
  // Install the host listener exactly like plugins/trainflow-feishu/src/worker.ts.
  busHandler = request => {
    if (request?.source !== 'safety-guard' || request.handled) return;
    request.handled = true;
    request.reply({ allow: false, feedback });
  };
  const ctx = { cwd: '/tmp', hasUI: true, ui: { custom: () => assert.fail('worker-driven session must not open a dialog') } };
  const result = await handlers.get('tool_call')({ toolCallId: 'c', toolName: 'bash', input: { command: 'rm important' } }, ctx);
  assert.equal(result.block, true);
  assert.match(result.reason, /删除已自动拒绝/);
});
