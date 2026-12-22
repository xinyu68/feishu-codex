import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CompatibilityMonitor, inspectSession, inspectProtocol, checkRuntimeFiles } from '../src/compatibility.js';

async function temp(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'feishu-selfcheck-'));
  t.after(() => rm(directory, {recursive:true,force:true}));
  return directory;
}
const ok = { status: 'ok' as const, detail: 'ok' };
const revision = '1'.repeat(32);
const binding = { desktop: 'OpenAI.Codex_26.123.5.1_x64/app/Codex.exe', revision };
const healthy = { files: async () => {}, helper: async () => {}, schema: async () => ({context:true,resume:true}), live: async () => ({threads:ok,browsers:ok}) };

test('exporter checks start, steer and resume independently and does not rely on a user agent', async t => {
  const d = await temp(t);
  const fake = path.join(d,'export.cjs');
  await writeFile(fake, [
    "const fs=require('node:fs'), path=require('node:path'), args=process.argv.slice(2);",
    "if (args.slice(1,5).join(' ') !== 'app-server generate-json-schema --experimental --out') process.exit(2);",
    "const out=path.join(args[5],'v2'); fs.mkdirSync(out);",
    "for (const name of ['ThreadRead','ThreadResume','TurnStart','TurnSteer']) {",
    " const entry={properties:{kind:{enum:['application']},value:{type:'string'}}};",
    " const properties=args[0]===name?{}:{additionalContext:{additionalProperties:entry},includeTurns:{},excludeTurns:{},threadId:{},input:{}};",
    " fs.writeFileSync(path.join(out,name+'Params.json'),JSON.stringify({properties}));",
    "}",
  ].join('\n'));
  assert.deepEqual(await inspectProtocol(process.execPath,[fake,'none']),{context:true,resume:true});
  assert.deepEqual(await inspectProtocol(process.execPath,[fake,'TurnSteer']),{context:false,resume:true});
  assert.equal((await inspectProtocol(process.execPath,[fake,'TurnStart'])).context,false);
  assert.deepEqual(await inspectProtocol(process.execPath,[fake,'ThreadResume']),{context:true,resume:false});
});

test('old results never unlock new messages and repeated checks coalesce', async t => {
  const directory=await temp(t);
  const bind=async (id:string)=>writeFile(path.join(directory,'active.json'), JSON.stringify({...binding,revision:id}));
  await bind(revision);
  let release!: (p:{context:boolean;resume:boolean})=>void;
  const pending=new Promise<{context:boolean;resume:boolean}>(resolve=>{release=resolve;});
  let calls=0;
  const monitor=new CompatibilityMonitor(directory,()=>{}, {...healthy,
    schema:async()=> ++calls===1 ? pending : {context:true,resume:true}});
  monitor.refresh(); monitor.refresh(true);
  const old=monitor.requireContext(revision);
  const newer='2'.repeat(32);
  await bind(newer);
  assert.equal(await monitor.requireContext(newer),true);
  release({context:false,resume:false});
  await assert.rejects(old,/未提交/);
  await new Promise(setImmediate);
  assert.equal(monitor.report?.items.length,5);
  assert.equal(monitor.report?.version,'26.123.5.1');
  assert.ok(monitor.report?.items.every(item=>item.status==='ok'));
  monitor.refresh();
  assert.equal(calls,2);
  monitor.refresh(true);
  assert.equal(await monitor.requireContext(newer),true);
  assert.equal(calls,3);
  await rm(path.join(directory,'active.json'));
  await assert.rejects(monitor.requireContext(newer),/连接已变化/);
  assert.equal(monitor.report,undefined);
});

test('failed schema checks block prompt submission, while browser failures alone do not',async t=>{
  const directory=await temp(t);
  await writeFile(path.join(directory,'active.json'),JSON.stringify(binding));
  let fail=true;
  const monitor=new CompatibilityMonitor(directory,()=>{}, {...healthy,
    schema:async()=>{if(fail)throw Error('private path');return {context:true,resume:true};},
    live:async()=>({threads:ok,browsers:{status:'warning',detail:'not available'}})});
  await assert.rejects(monitor.requireContext(revision),/隐藏指令/);
  await new Promise(setImmediate);
  assert.ok(monitor.report?.items.some(item=>item.status==='error'));
  assert.doesNotMatch(JSON.stringify(monitor.report),/private path/);
  fail=false;
  monitor.refresh(true);
  assert.equal(await monitor.requireContext(revision),true);
  await new Promise(setImmediate);
  assert.equal(monitor.report?.items.filter(item=>item.status!=='ok').length,1);
});

test('check only reads metadata and the official browser tool, never reads turns or resumes', async () => {
  const methods:string[]=[];
  const result=await inspectSession({request:async(method,params)=>{
    methods.push(method);
    if(method==='thread/loaded/list')return {data:['active']};
    if(method==='thread/read'){assert.deepEqual(params,{threadId:'active',includeTurns:false});return {thread:{id:'active'}};}
    assert.deepEqual(params,{serverName:'cua_repl',limit:1});
    return {data:[{name:'cua_repl',runtimeStatus:'connected',tools:{js:{name:'js'}}}]};
  }});
  assert.deepEqual(methods.sort(),['mcpServerStatus/list','thread/loaded/list','thread/read']);
  assert.equal(result.threads.status,'ok');assert.equal(result.browsers.status,'ok');
  const empty=await inspectSession({request:async()=>({data:[]})});
  assert.equal(empty.threads.status,'ok');
  assert.equal(empty.browsers.status,'warning');
  const offline=await inspectSession({request:async()=>{throw Error('offline');}});
  assert.equal(offline.threads.status,'error');
  assert.equal(offline.browsers.status,'warning');
});

test('a pending Store switch, same-size stale binary or unverified launcher cannot pass',async t=>{
  const directory=await temp(t);
  const desktop=path.join(directory,'app','ChatGPT.exe'),cli=path.join(directory,'cli.exe');
  await mkdir(path.join(directory,'app','resources'),{recursive:true});
  await writeFile(path.join(directory,'app','resources','codex.exe'),'new');
  await writeFile(cli,'old');
  const args={desktop,cli,revision,launcher:cli,installed:desktop};
  await assert.rejects(checkRuntimeFiles({...args,installed:desktop+'x'},directory),/registration/);
  await assert.rejects(checkRuntimeFiles(args,directory),/backend/);
  await writeFile(cli,'new');
  await assert.rejects(checkRuntimeFiles(args,directory),/launcher/);
});

test('a failed detached helper is reported even when the browser plugin is listed and automatically retried once',async t=>{
  const directory=await temp(t);
  await writeFile(path.join(directory,'active.json'),JSON.stringify(binding));
  t.mock.timers.enable({apis:['Date'],now:10000});
  let attempts=0;
  const monitor=new CompatibilityMonitor(directory,()=>{}, {...healthy, helper:async()=>{attempts++;throw Error('launch failure');}});
  monitor.refresh();
  await new Promise(setImmediate);
  assert.equal(monitor.report?.items.find(item=>item.title==='浏览器工具')?.status,'warning');
  assert.equal(await monitor.requireContext(revision),true);
  assert.equal(attempts,1);
  t.mock.timers.tick(16000);
  monitor.refresh();
  await new Promise(setImmediate);
  t.mock.timers.tick(60000);
  monitor.refresh();
  await new Promise(setImmediate);
  assert.equal(attempts,2);
});
