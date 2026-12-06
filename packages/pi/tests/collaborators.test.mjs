import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from './helpers.mjs';

const { default: register } = await load('session-mention');

test('global citations work across projects; trusted overrides are searchable plain draft text', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-collaborators-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, '.pi'));
  const config = join(cwd, '.pi', 'collaborators.json');
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(cwd, 'agent');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  await mkdir(join(agentDir, 'magic-ui'), { recursive: true });
  const globalConfig = join(agentDir, 'magic-ui', 'collaborators.json');
  let wrap, input, trusted = true;
  const notices = [];
  const ctx = { cwd, isProjectTrusted: () => trusted, ui: { notify: msg => notices.push(msg) } };
  register({ events: { on(_, fn) { wrap = fn; } }, on(name, fn) { if (name === 'input') input = fn; },
    registerCommand() {}, getActiveTools: () => ['read'] });
  const attach = () => { const event = { ctx, provider: {} }; wrap(event); return event.provider; };
  const get = (provider, text) => provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal });
  assert.deepEqual((await get(attach(), '%')).items.map(i => i.value), ['%read']);
  await writeFile(globalConfig, JSON.stringify({ agy: 'Antigravity', pi: 'Global Pi' }));
  const globalItems = ['%agy (Antigravity)', '%pi (Global Pi)', '%read'];
  assert.deepEqual((await get(attach(), '%')).items.map(i => i.value), globalItems);
  await writeFile(config, JSON.stringify({ pi: 'Pi agent · glm-5.4', read: 'shadow' }));
  trusted = false;
  assert.deepEqual((await get(attach(), '%')).items.map(i => i.value), globalItems);
  trusted = true;
  const provider = attach();
  assert.deepEqual((await get(provider, '%')).items.map(i => i.value), ['%agy (Antigravity)', '%pi (Pi agent · glm-5.4)', '%read']);
  const { items, prefix } = await get(provider, '%GLM');
  assert.equal(items.length, 1);
  assert.match(items[0].label, /\[协作\] pi/);
  const { lines } = provider.applyCompletion(['用 %GLM看看'], 0, 6, items[0], prefix);
  assert.equal(lines[0], '用 %pi (Pi agent · glm-5.4) 看看');
  assert.equal(await input({ text: lines[0] }, ctx), undefined);
  await writeFile(config, JSON.stringify({ pi: '角色 vendor/model' }));
  for (const prefix of ['%角色', '%vendor/model']) assert.equal((await get(attach(), prefix)).items[0].value, '%pi (角色 vendor/model)');
  assert.deepEqual(notices, []);
  for (const bad of ['{', '[]', '{"pi":"a\\nb"}']) {
    await writeFile(config, bad);
    assert.deepEqual((await get(attach(), '%')).items.map(i => i.value), globalItems);
  }
  assert.equal(notices.length, 3);
});
