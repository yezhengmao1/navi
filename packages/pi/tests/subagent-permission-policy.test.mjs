import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from './helpers.mjs';
const { agyReviewer } = await load('../subagent/permission-policy');

test('only recognized, bounded ACP operations qualify for one-time automatic approval', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-policy-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  for (const d of ['docs','src']) mkdirSync(join(cwd,d));
  writeFileSync(join(cwd,'src/demo.py'),'pass\n');
  symlinkSync(join(cwd,'src/demo.py'),join(cwd,'src/link.py'));
  const classify = agyReviewer(p => p.endsWith('guarded.py') ? 'protected' : null);
  const check = (kind,rawInput,more={}) => classify({kind,rawInput,...more},cwd,()=>assert.fail('unexpected model review'));
  assert.equal(await check('read',{AbsolutePath:join(cwd,'src/demo.py')}),true);
  assert.equal(await check('edit',{TargetFile:'docs/notes.txt',CodeContent:'hello',Overwrite:false}),true);
  assert.equal(await check('execute',{CommandLine:'pwd',Cwd:cwd}),true);
  for (const [kind,input,more] of [
    ['read',{path:'src/link.py'}], ['read',{path:'src/demo.py',extra:'cmd'}],
    ['read',{path:'src/demo.py'},{locations:[{path:'/elsewhere'}]}],
    ['edit',{TargetFile:'docs/guarded.py',CodeContent:'hello',Overwrite:false}],
    ['edit',{TargetFile:'docs/notes.txt',CodeContent:'hello',Overwrite:true}],
    ['edit',{TargetFile:'../outside.md',CodeContent:'hello',Overwrite:false}],
    ['execute',{command:'pwd; rm note',SafeToAutoRun:true}], ['execute',{command:'pwd',Cwd:'/other'}],
    ['execute',{command:'pwd'},{sessionUpdate:'tool_call_update'}],
    ['execute',{command:'pwd; rm note'},{sessionUpdate:'tool_call'}],
    ['other',{command:'pwd'}],
  ]) assert.equal(await check(kind,input,more),false);
  let reason;
  assert.equal(await classify({sessionUpdate:'tool_call',kind:'execute',rawInput:{command:'run-tests'}},cwd,()=>assert.fail(),msg=>{reason=msg}),false);
  assert.match(reason,/只读诊断规则/);
  const edit = {kind:'edit',rawInput:{TargetFile:'src/demo.py',TargetContent:'pass',ReplacementContent:'return 0',AllowMultiple:false}};
  for (const allow of [true,false]) assert.equal(await classify(edit,cwd,async input=>{
    assert.equal(JSON.parse(input).path,'src/demo.py'); return allow;
  }),allow);
  assert.equal(await classify(edit,cwd,async()=>{throw Error('offline')}),false);
});
