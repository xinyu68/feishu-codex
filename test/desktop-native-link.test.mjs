import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { startHost, runtimeProbe } from '../desktop/host.mjs';
import { availableSessions, matchSession, sessionSecret } from '../desktop/native-link.mjs';
import { desktopMode, writePermission } from '../desktop/lifecycle.mjs';
import { WebsocketCodexConnection, desktopEndpoint } from '../src/codex-websocket.ts';
import { assertWriteAllowed } from '../src/write-gate.ts';

const url = 'ws://127.0.0.1:30218';
test('detached CLI follows Store package changes and repairs incomplete copies', {skip:process.platform !== 'win32'}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-cli-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const probe = path.join(dir, 'probe.exe');
  const harness = path.join(dir, 'probe.cs');
  await fs.writeFile(harness, 'class Probe { static void Main(string[] args) { System.Console.Write(DesktopLink.CachedCli(args[0], args[1])); } }');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo','/main:Probe','/out:' + probe, path.resolve('scripts/DesktopLink.cs'), harness], {windowsHide:true});
  const prepare = pkg => execFileSync(probe, [dir, path.join(dir, pkg)], {encoding:'utf8',windowsHide:true,stdio:'pipe'});
  for (const version of ['old', 'new']) {
    const source = path.join(dir, version, 'app', 'resources');
    await fs.mkdir(source, {recursive:true});
    await fs.writeFile(path.join(source, 'codex.exe'), version);
    await fs.writeFile(path.join(source, 'codex-code-mode-host.exe'), 'helper-' + version);
  }
  const old = prepare('old');
  const current = prepare('new');
  assert.notEqual(current, old);
  assert.equal(await fs.readFile(old, 'utf8'), 'old');
  assert.equal(await fs.readFile(current, 'utf8'), 'new');
  assert.equal(await fs.readFile(path.join(path.dirname(current), 'codex-code-mode-host.exe'), 'utf8'), 'helper-new');
  await fs.truncate(current);
  assert.equal(await fs.readFile(prepare('new'), 'utf8'), 'new');
});

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-native-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const native = path.join(dir, 'desktop', 'native');
  const folder = path.join(native, 'link-A1234567890123456789');
  await fs.mkdir(folder, {recursive:true});
  const root = {pid:10,exe:'ChatGPT.exe',startedAt:'2026-01-01T00:00:00Z'};
  const record = {version:1,url,server:15,proxy:14,launcher:13,cli:'C:\\official\\codex.exe',entry:path.join(folder,'desktop-link.cjs')};
  const snapshot = {desktopRoots:[root],processes:[
    root,{pid:11,parentPid:10,exe:'ChatGPT.exe'},
    {pid:13,parentPid:11,exe:path.join(folder,'feishu-codex-link.exe')},
    {pid:14,parentPid:13,exe:path.join(folder,'node.exe'),commandLine:'"'+record.entry+'"'},
    {pid:15,parentPid:14,exe:record.cli,startedAt:root.startedAt,commandLine:'codex.exe app-server --ws-token-file session-14.key'}
  ],connections:[
    {pid:15,state:'Listen',localPort:30218,localAddress:'127.0.0.1'},
    {pid:14,state:'Established',remotePort:30218,remoteAddress:'127.0.0.1'}
  ]};
  const write=(name,item)=>fs.writeFile(path.join(native,name),typeof item==='string'?item:JSON.stringify(item));
  await write('session-14.json',record);
  await write('session-14.key','K'.repeat(43));
  return {dir,native,root,record,snapshot,write};
}

test('desktop ownership requires the live package, launcher, proxy, server and both ends of the socket',async t=>{
  const {native,snapshot}=await setup(t);
  const sessions=await availableSessions(native);
  assert.equal(matchSession(snapshot,sessions)?.server,15);
  for(const mutate of [
    s=>s.unknownDesktop=true, s=>s.desktopRoots.push({pid:99}),
    s=>s.processes[2].parentPid=13, s=>s.processes[3].exe='node.exe',
    s=>s.processes[4].exe='other.exe', s=>s.processes[4].commandLine='app-server',
    s=>s.connections[0].pid=17, s=>s.connections[0].localAddress='0.0.0.0',
    s=>s.connections[1].state='TimeWait', s=>s.connections[1].remotePort=1234,
  ]){
    const changed=structuredClone(snapshot);mutate(changed);
    assert.equal(matchSession(changed,sessions),null,String(mutate));
  }
  assert.equal(matchSession(snapshot,[...sessions,...sessions]),null);
});

test('untrusted descriptors, unsafe discovery addresses and invalid credentials fail closed',async t=>{
  const {native,write,record}=await setup(t);
  for(const fields of [{proxy:1},{url:'ws://remote:8080'},{url:'ws://127.0.0.1:80'},{url:url+'/other'},{entry:path.join(native,'desktop-link.cjs')},{cli:null}]){
    await write('session-14.json',{...record,...fields});
    assert.deepEqual(await availableSessions(native),[]);
  }
  await write('session-14.key','short');
  await assert.rejects(sessionSecret(native,14));
  for(const fields of [{url,proxy:'../'},{url:'ws://127.0.0.1:9',proxy:14},{url,proxy:14}]){
    await write('active.json',fields);
    assert.throws(()=>desktopEndpoint(native),/尚未连接/);
  }
});

test('each new client reads a rotated endpoint and authenticates without putting secrets in the URL',async t=>{
  const {native,write}=await setup(t);
  for(const proxy of [14,17]){
    const token=String.fromCharCode(65+proxy).repeat(43);
    const server=new WebSocketServer({host:'127.0.0.1',port:0,verifyClient:({req})=>req.url==='/' && req.headers.authorization==='Bearer '+token});
    await once(server,'listening');
    const address='ws://127.0.0.1:'+server.address().port;
    server.on('connection',socket=>socket.on('message',msg=>{
      const q=JSON.parse(msg);
      if(q.id!==undefined) socket.send(JSON.stringify({id:q.id,result:{userAgent:'official',requiresOpenaiAuth:false}}));
    }));
    await write('active.json',{url:address,proxy});
    await write('session-'+proxy+'.key',token);
    try{
      await assert.rejects(runtimeProbe(address,{account:true}));
      assert.equal((await runtimeProbe(address,{credential:token,account:true})).authenticated,true);
      const client=new WebsocketCodexConnection(undefined,3000,native);
      try {await client.initialize();assert.equal(client.initialized.userAgent,'official');}
      finally{await client.close();}
    }finally{server.close();}
  }
});

test('native desktop alone owns the server, regardless of port records and launch order',async t=>{
  const {root,snapshot}=await setup(t);
  assert.equal(desktopMode({...snapshot,unknownDesktop:true}).identityPending,true);
  assert.equal(desktopMode({...snapshot,unknownDesktop:true,desktopRoots:[root,{pid:99}]}).identityPending,false);
  const unresolved = {...snapshot,nativeSession:null};
  assert.equal(desktopMode(unresolved,30218,root).mode,'unknown');
  assert.equal(desktopMode({...unresolved,desktopRoots:[{...root,startedAt:new Date().toISOString()}]}).mode,'starting');
  const cli = {...snapshot.processes.at(-1),commandLine:'codex.exe app-server'};
  const mode = (parentPid, args = '') => desktopMode({...unresolved,processes:[
    ...snapshot.processes.slice(0,3), {...cli,parentPid,commandLine:cli.commandLine+args}
  ]}).mode;
  assert.equal(mode(11),'independent');
  assert.equal(mode(13),'independent');
  assert.equal(mode(99),'unknown');
  assert.equal(mode(11,' --print-startup-config'),'unknown');
  assert.equal(mode(11,' --listen ws://127.0.0.1:0'),'unknown');
  assert.equal(desktopMode({...snapshot,desktopRoots:[],nativeSession:null}).mode,'closed');
  assert.equal(desktopMode({...snapshot,nativeSession:{server:15}}).mode,'shared');
});

for(const desktopFirst of [true,false]) test('host attaches, disconnects and resumes with desktopFirst='+desktopFirst,{skip:process.platform!=='win32'},async t=>{
  const {dir,native,snapshot,write}=await setup(t);
  const root=path.join(dir,'product');
  const saved=path.join(dir,'desktop');
  await fs.writeFile(path.join(saved,'deployment.json'),JSON.stringify({state:'active',productRoot:root}));
  await fs.writeFile(path.join(dir,'runtime.json'),'invalid legacy config must be ignored');
  const identity={pid:process.pid,exe:process.execPath,startedAt:new Date().toISOString()};
  const service={pid:999833,exe:process.execPath,startedAt:identity.startedAt,commandLine:'"'+path.join(root,'build','server','server.js')+'"'};
  await fs.writeFile(path.join(saved,'bridge-identity.json'),JSON.stringify(service));
  const bridge=http.createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url==='/health'?{name:'feishu-codex',pid:service.pid}:{activeWork:false,conversations:[],pendingRequests:[]}));
  });
  bridge.listen(0,'127.0.0.1'); await once(bridge,'listening');
  t.after(()=>bridge.close());
  const bridgePort=bridge.address().port;
  const tmp=http.createServer();tmp.listen(0,'127.0.0.1');await once(tmp,'listening');
  const port=tmp.address().port;await new Promise(resolve=>tmp.close(resolve));
  let connected=desktopFirst,auth=true,launches=0,desktopPackagePath='ChatGPT.exe';
  const identityChecks = [];
  const host=await startHost({root,dataDir:dir,port,bridgePort,codexHome:path.join(dir,'home'),linkEntry:'test',pollMs:60000,
    inspector:async()=>({
      unknownDesktop: identityChecks.shift() ?? false,
      processes:[identity,service,...(connected?snapshot.processes:[])],
      desktopRoots:connected?snapshot.desktopRoots:[],desktopPackagePath,
      connections:[{pid:service.pid,state:'Listen',localAddress:'127.0.0.1',localPort:bridgePort},...(connected?snapshot.connections:[])],
    }),
    spawnProcess:()=>{throw Error('unexpected launch')},
    runPowerShell:async(script,args)=>{
      assert.equal(path.basename(script),'launch-native.ps1');launches++;
      await fs.writeFile(args.at(-1),JSON.stringify({started:true}));
    },
    runtimeProbe:async(address,opts)=>{
      assert.equal(address,url);assert.equal(opts.credential,'K'.repeat(43));
      return opts.idle?{ready:true,active:1}:{ready:true,authenticated:auth};
    }
  });
  t.after(()=>{host.server.close();host.server.closeAllConnections()});
  await host.whenIdle();
  const {token}=JSON.parse(await fs.readFile(path.join(saved,'host-control.json')));
  const control=async action=>(await fetch('http://127.0.0.1:'+port+'/control',{method:'POST',headers:{'X-Host-Token':token},body:JSON.stringify({action})})).json();
  if(!desktopFirst){
    assert.equal((await control('checkWrite')).canWrite,false);
    await control('openCodex'); await control('openCodex');
    assert.equal(launches,1);
    connected=true;
  }
  assert.equal((await control('retry')).canWrite,true);
  assert.equal(desktopEndpoint(native).url,url+'/');
  const revision=desktopEndpoint(native).revision;
  assert.match(revision,/^[a-f0-9]{32}$/);
  // A transient path lookup failure during polling must not drop the endpoint.
  identityChecks.push(true, true, false);
  assert.equal((await control('retry')).canWrite,true);
  assert.equal(identityChecks.length, 0);
  assert.equal(desktopEndpoint(native).revision,revision);
  desktopPackagePath='updated/ChatGPT.exe';
  await control('retry');
  const updatedRevision = desktopEndpoint(native).revision;
  assert.notEqual(updatedRevision,revision);
  if (!desktopFirst) {
    const gate = path.join(saved, 'host-state.json');
    // Let the host's 500 ms process snapshot expire before the live write check.
    await new Promise(resolve => setTimeout(resolve, 550));
    identityChecks.push(true, false);
    await assertWriteAllowed(gate);
    assert.equal(identityChecks.length, 0);
    assert.equal(desktopEndpoint(native).revision, updatedRevision);

    identityChecks.push(true, true, true, true, false);
    const paused = await control('retry');
    assert.equal(paused.canWrite, false);
    assert.equal(paused.desktop.identityPending, true);
    assert.equal(identityChecks.length, 1);
    assert.throws(() => desktopEndpoint(native));
    const waiting = assertWriteAllowed(gate);
    assert.equal((await control('retry')).canWrite, true);
    await waiting;
  }
  assert.match((await control('shutdownAll')).error,/任务正在运行/);
  assert.equal((await control('checkWrite')).canWrite,true);
  auth=false;
  assert.equal((await control('retry')).canWrite,false);
  assert.throws(()=>desktopEndpoint(native));
  auth=true;connected=false;
  assert.equal((await control('retry')).canWrite,false);
  connected=true;
  assert.equal((await control('retry')).canWrite,true);
  assert.equal(launches,desktopFirst?0:1);
  await write('session-14.key','bad');
  assert.equal((await control('retry')).canWrite,false);
});

for (const readyAt of [32, 65]) test(`cold desktop connects after ${readyAt}s without manual retry`, {skip:process.platform!=='win32'}, async t => {
  const {dir, native, snapshot, root} = await setup(t);
  const product = path.join(dir, 'product'), saved = path.join(dir, 'desktop');
  await fs.writeFile(path.join(saved, 'deployment.json'), JSON.stringify({state:'active',productRoot:product}));
  const base = Date.now();
  root.startedAt = new Date(base).toISOString();
  let seconds = 0, poll, inspections = 0, spawns = 0, auth = true;
  t.mock.method(Date,'now',()=>base + seconds*1000);
  t.mock.method(performance,'now',()=>seconds*1000);
  t.mock.method(globalThis,'setInterval',(callback,ms)=>{ assert.equal(ms,1000); poll = callback; });
  t.mock.method(http.Server.prototype,'listen',function (_port,_host,ready) { queueMicrotask(ready); return this; });
  const own = {pid:process.pid,exe:process.execPath,startedAt:root.startedAt};
  const service = {...own,pid:999834,parentPid:own.pid,commandLine:'"'+path.join(product,'build','server','server.js')+'"'};
  t.mock.method(globalThis,'fetch',async()=>Response.json({name:'feishu-codex',pid:service.pid}));
  const host = await startHost({root:product,dataDir:dir,codexHome:path.join(dir,'home'),linkEntry:'test',
    inspector:async()=>{
      inspections++;
      return {
        processes:[own,...(spawns?[service]:[]),...(seconds >= readyAt ? snapshot.processes : [root])],
        desktopRoots:[root],
        connections:[...(seconds >= 12 ? [{pid:service.pid,state:'Listen',localAddress:'127.0.0.1',localPort:8790}] : []),
          ...(seconds >= readyAt ? snapshot.connections : [])],
      };
    },
    spawnProcess:()=>{
      spawns++;
      const child = Object.assign(new EventEmitter(),{pid:service.pid,exitCode:null,signalCode:null});
      queueMicrotask(()=>child.emit('spawn'));
      return child;
    },
    runPowerShell:async()=>assert.fail('unexpected desktop launch'),
    runtimeProbe:async()=>({ready:true,authenticated:auth}),
  });
  t.after(()=>host.server.close());
  await host.whenIdle();
  const advance = async time => {
    seconds = time;
    poll();
    await host.whenIdle();
    return JSON.parse(await fs.readFile(path.join(saved,'host-state.json'),'utf8'));
  };
  for (const time of [1,2,12,15,18,29,30,31,...(readyAt>60?[32,59,60]:[])]) {
    const before = inspections;
    const state = await advance(time);
    assert.equal(inspections,before+1);
    assert.equal(state.bridge.state,time < 12 ? 'starting' : 'ready');
    assert.equal(state.state,time < 60 ? 'starting' : 'paused');
    assert.equal(state.desktop.mode,time < 60 ? 'starting' : 'unknown');
    assert.equal(state.canWrite,false);
    assert.match(state.reason,time < 30 ? /正在启动 Codex/ : time < 60 ? /启动时间较长/ : /等待超时/);
    assert.equal(writePermission({...state,runtime:{state:'ready'}}).canWrite,false);
    assert.throws(()=>desktopEndpoint(native));
  }
  assert.equal((await advance(readyAt)).canWrite,true);
  assert.equal(desktopEndpoint(native).url,url+'/');
  const before = inspections;
  await advance(readyAt+1);
  assert.equal(inspections,before);
  auth = false;
  const failed = await advance(readyAt+5);
  assert.equal(failed.state,'paused');
  assert.match(failed.reason,/登录/);
  assert.equal(spawns,1);
  const log = await fs.readFile(path.join(saved,'host.log'),'utf8');
  assert.match(log,/飞书消息服务启动计时：就绪，耗时 12000ms/);
  assert.ok(log.includes('等待会话 '+readyAt*1000+'ms'));
});
