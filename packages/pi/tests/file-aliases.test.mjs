import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { load, tui } from './helpers.mjs';

const { fileAliasAutocomplete } = await load('file-aliases');
test('global @ aliases coexist with native files and insert only the configured path', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-file-alias-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true }); });
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, 'magic-ui'));
  const config = join(dir, 'magic-ui/file-aliases.json');
  const notices = [], ctx = { ui: { notify: x => notices.push(x) } };
  const native = new tui.CombinedAutocompleteProvider([], dir);
  const local = { label: 'environment.md', value: '@environment.md' };
  native.getSuggestions = async ([line], _, col) => line.slice(0, col).endsWith('@env') ? { prefix: '@env', items: [local] } : null;
  assert.equal(fileAliasAutocomplete(native, ctx), native);
  writeFileSync(config, JSON.stringify({ 'environment.md': '/not read/environment.md' }));
  const provider = fileAliasAutocomplete(native, ctx), controller = new AbortController();
  const get = (text, col = text.length) => provider.getSuggestions([text], 0, col, { signal: controller.signal });
  for (const text of ['@', '@ENVIRONMENT.MD']) assert.match((await get(text)).items[0].label, /全局/);
  const text = '参考 @env，继续', col = '参考 @env'.length;
  const { items, prefix } = await get(text, col);
  assert.equal(items[1], local);
  const inserted = '参考 @"/not read/environment.md" ';
  assert.deepEqual(provider.applyCompletion([text], 0, col, items[0], prefix),
    { lines: [inserted + '，继续'], cursorLine: 0, cursorCol: inserted.length });
  for (const text of ['email@environment.md', '@src/environment.md', '@missing', '$env', '%env']) assert.equal(await get(text), null);
  controller.abort(); assert.equal(await get('@'), null);
  writeFileSync(config, JSON.stringify({ bad: 'relative.md' }));
  assert.equal(fileAliasAutocomplete(native, ctx), native); assert.equal(notices.length, 1);
});
