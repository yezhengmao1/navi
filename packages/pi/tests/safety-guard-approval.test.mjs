import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { root } from './helpers.mjs';

const require = createRequire(join(root, 'package.json'));
const { createJiti } = require('jiti');
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': join(root, 'dist/index.js'),
  '@earendil-works/pi-tui': require.resolve('@earendil-works/pi-tui'),
  '@earendil-works/pi-ai': join(root, '../pi-ai/dist/index.js'),
  'typebox': require.resolve('typebox'),
} });
const guard = await jiti.import(fileURLToPath(new URL('../extensions/safety-guard.ts', import.meta.url)));
const { confirmOrFeedback, setApprovalResolver, deletionConfirmationBody } = guard;

const terminalCtx = (onDialog) => ({
  hasUI: true, mode: 'tui', cwd: '/work', signal: undefined,
  ui: { custom: async (factory) => { onDialog(); return new Promise(() => {}); } },
});

test('a host resolver decides without a terminal dialog; the agent gets denial feedback', async () => {
  let dialogs = 0;
  const seen = [];
  setApprovalResolver(req => { seen.push(req); return { allow: false, feedback: '此会话无人确认：删除已拒绝' }; });
  try {
    const result = await confirmOrFeedback(terminalCtx(() => dialogs++), '🚫 删除操作', '/work/build', { yes: '允许', no: '拒绝' }, 'bash');
    assert.deepEqual(result, { allow: false, feedback: '此会话无人确认：删除已拒绝' });
    assert.equal(dialogs, 0, 'resolver must suppress the blocking dialog');
    assert.deepEqual(seen, [{ title: '🚫 删除操作', body: '/work/build', toolName: 'bash' }]);
  } finally { setApprovalResolver(undefined); }
});

test('an undecided resolver falls through to the normal dialog', async () => {
  let dialogs = 0;
  setApprovalResolver(() => undefined);
  try {
    const pending = confirmOrFeedback(terminalCtx(() => dialogs++), 't', 'b', undefined, 'bash');
    await Promise.race([pending, new Promise(r => setTimeout(r, 20))]);
    assert.equal(dialogs, 1, 'unhandled requests still reach the dialog');
  } finally { setApprovalResolver(undefined); }
});

test('with no resolver installed, behavior is unchanged (dialog shown)', async () => {
  let dialogs = 0;
  const pending = confirmOrFeedback(terminalCtx(() => dialogs++), 't', 'b');
  await Promise.race([pending, new Promise(r => setTimeout(r, 20))]);
  assert.equal(dialogs, 1);
});

test('a resolver that allows is honored without a dialog', async () => {
  let dialogs = 0;
  setApprovalResolver(() => ({ allow: true }));
  try {
    const result = await confirmOrFeedback(terminalCtx(() => dialogs++), 't', 'b', undefined, 'bash');
    assert.deepEqual(result, { allow: true });
    assert.equal(dialogs, 0);
  } finally { setApprovalResolver(undefined); }
});

test('source regexes no longer misread shell assignments as deletions', () => {
  const src = readFileSync(new URL('../extensions/safety-guard.ts', import.meta.url), 'utf8');
  const grab = name => {
    const m = src.match(new RegExp(`const ${name} =\\s*(/.*/[a-z]*);`));
    assert.ok(m, `${name} regex present`);
    return eval(m[1]);
  };
  const RM = grab('RM_RE'), DT = grab('DELETE_TOOLS_RE'), MV = grab('MV_RE');
  // The exact heredoc assignment that triggered the false prompt.
  assert.equal(RM.test('rm=[k for k in prev if k not in cur]'), false);
  assert.equal(DT.test('rmdir=1'), false);
  assert.equal(MV.test('mv=5'), false);
  // Real deletions and moves must still be detected.
  for (const s of ['rm -rf build', '  rm file', 'sudo rm /x', 'echo hi && rm y', '/usr/bin/rm z']) assert.equal(RM.test(s), true, s);
  for (const s of ['unlink f', 'rmdir d', 'shred s', 'trash t']) assert.equal(DT.test(s), true, s);
  for (const s of ['mv a b', 'sudo mv x y']) assert.equal(MV.test(s), true, s);
});
