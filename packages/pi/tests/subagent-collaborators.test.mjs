import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from './helpers.mjs';

const { default: register } = await load('../subagent/index');

test('bundled collaborators dispatch through one subagent call using the appropriate harness', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-collab-'));
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; });
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR, oldScript = process.argv[1];
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    process.argv[1] = oldScript;
    rmSync(cwd, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = cwd;
  const script = join(cwd, 'fake-pi.cjs');
  writeFileSync(script, `console.log(JSON.stringify({type:'message_end', message:{role:'assistant', content:[{type:'text',text:process.argv.slice(2).join(' ')}]}}))`);
  process.argv[1] = script;
  let tool;
  const signal = new AbortController().signal;
  const bin = join(cwd, 'bin'); mkdirSync(bin);
  process.env.PATH = bin + ':' + oldPath;
  writeFileSync(join(bin, 'agy'), `#!${process.execPath}
    const fs = require('node:fs');
    fs.writeFileSync('argv', JSON.stringify(process.argv.slice(2)));
    const send = m => console.log(JSON.stringify({jsonrpc:'2.0',...m}));
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line);
      if(method==='session/prompt') {
        fs.writeFileSync('prompt',params.prompt[0].text);
        send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'AGY $&'}}}});
      }
      send({id,result:method==='initialize'?{protocolVersion:1}:method==='session/new'?{sessionId:'s'}:{stopReason:'end_turn'}});
    });`, {mode:0o755});
  register({ registerTool(x) { if (x.name === 'subagent') tool = x; }, registerCommand() {}, on() {}, events: { emit() {} } });
  let approved = true;
  const ctx = { cwd, mode: 'tui', hasUI: true, isProjectTrusted: () => true,
    ui: {setWidget(){}, custom: async () => ({allow:approved})}, model: { provider: 'parent', id: 'unused' } };
  const run = params => tool.execute('check', params, signal, undefined, ctx);
  const tasks = [{ agent: 'agy', task: 'Check $(literal)' }, { agent: 'pi', task: 'Check B' }];
  const parallel = await run({ tasks });
  assert.match(parallel.content[0].text, /2\/2 succeeded/);
  assert.match(parallel.content[0].text, /--model zai-coding-cn\/glm-5.4/);
  assert.equal(parallel.details.results[0].finalOutput, 'AGY $&');
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'argv'))), ['acp', '--stdio', '--sandbox']);
  assert.ok(readFileSync(join(cwd, 'prompt'), 'utf8').endsWith('Task: Check $(literal)'));
  assert.equal(parallel.details.results[0].usageReported, false);
  const chain = await run({ chain: [tasks[0], { agent: 'pi', task: 'Use {previous}' }] });
  assert.match(chain.content[0].text, /Task: Use AGY \$&/);
  approved = false;
  const failure = await run(tasks[0]);
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /not approved/);
  ctx.hasUI = false; ctx.isProjectTrusted = () => false;
  assert.equal((await run(tasks[0])).isError, true);
  mkdirSync(join(cwd,'.pi','agents'), {recursive:true});
  writeFileSync(join(cwd,'.pi','agents','local.md'), '---\nname: local\ndescription: test\n---\ntest');
  const denied = await run({agent:'local',task:'stop',agentScope:'project',confirmProjectAgents:false});
  assert.equal(denied.isError, true); assert.match(denied.content[0].text, /not approved/);
});
