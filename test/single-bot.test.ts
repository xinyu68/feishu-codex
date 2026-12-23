import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { deliverBody, bytes, segments } from '../src/delivery.js';
import type { FeishuTransport } from '../src/types.js';

function directory(t:test.TestContext) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-single-'));
  t.after(()=>{ assert.equal(path.dirname(dir),os.tmpdir());fs.rmSync(dir,{recursive:true,force:true}); });
  return dir;
}

test('multiple Codex applications require selection before any write, legacy group access never expands on upgrade', t=>{
  const dir=directory(t);
  const cfg={appId:'cli_first',appSecret:'first',defaultWorkspace:dir,allowedActors:['ou_first'],adminId:'ou_first',allowedGroups:['oc_team'],
    bots:[{id:'other',name:'研发',appId:'cli_dev',appSecret:'dev',enabled:true,allowedActors:['ou_dev'],allowedGroups:['oc_team']},
      {id:'old',name:'old',engine:'hermes',appId:'cli_old',appSecret:'old'}]};
  const legacy=JSON.stringify(cfg);
  const cfgFile=path.join(dir,'config.json');
  fs.writeFileSync(cfgFile,legacy);
  const selected={chatId:'bot:other:oc_team',actorId:'ou_dev',threadId:'thread2',cwd:dir,chatType:'group'};
  const original=JSON.stringify({conversations:{'bot:other:oc_team':selected,oc_team:{chatId:'oc_team',threadId:'thread1'}},
    threadBindings:{thread1:{chatId:'oc_team'},thread2:selected},consultationSessions:{old:{threadId:'ignore'}},
    seen:{'bot:other:om_input':Date.now()},pendingGroups:[],pendingActors:[]});
  fs.writeFileSync(path.join(dir,'state.json'),original);
  const store=new Store(dir);
  assert.deepEqual(store.choices.map(c=>c.id),['default','other']);
  assert.ok(!JSON.stringify(store.choices).includes('appSecret'));
  assert.equal(store.config.enabled,false);
  assert.throws(()=>store.saveConfig({enabled:true}));
  store.save();
  assert.equal(fs.readFileSync(cfgFile,'utf8'),legacy);
  store.load('other');
  assert.equal(store.config.appId,'cli_dev');
  assert.equal(store.config.adminId,undefined);
  assert.equal(store.config.appSecret,'dev');
  assert.equal(store.config.bots,undefined);
  assert.equal(store.conversation('oc_team').threadId,'thread2');
  assert.equal(store.isAuthorized('oc_team','ou_dev'),false);
  assert.equal(store.isAuthorized('oc_team','new'),false);
  assert.equal(store.isExcludedThread('thread1'),true);
  assert.equal(store.isExcludedThread('ignore'),true);
  assert.equal(store.claim('om_input'),false);
  store.authorizeGroup('default','oc_team',true);
  const reopened=new Store(dir);
  assert.equal(reopened.isAuthorized('oc_team','new'),true);
  assert.equal(reopened.isAuthorized('oc_dm','new'),false);
  assert.equal(fs.readFileSync(path.join(dir,'single-bot-backup/config.json'),'utf8'),legacy);
  assert.equal(fs.readFileSync(path.join(dir,'single-bot-backup/state.json'),'utf8'),original);
});

test('a removed default and only an unsupported application start disconnected',t=>{
  const dir=directory(t);
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({defaultBotRemoved:true,bots:[{id:'old',engine:'hermes',appId:'cli_old',appSecret:'secret',enabled:true}]}));
  const store=new Store(dir);
  assert.deepEqual(store.choices,[]);
  assert.equal(store.config.enabled,false);
  assert.equal(store.config.appId,'');
  assert.ok(!JSON.stringify(store.publicConfig()).includes('secret'));
});

test('long multilingual content splits by wire bytes without loss and each part replies to its source',async()=>{
  const body='\n🙂 你好"\\  '.repeat(2100);
  const parts=segments(body);
  assert.equal(parts.join(''),body);
  assert.ok(parts.length>1 && parts.length<=3);
  assert.ok(parts.every(p=>bytes(p)<=22000 && !p.includes('�')));
  const messages:string[]=[];
  const client={async sendPost(_chat:string,part:string,options:any){
    assert.equal(options.replyTo,'om_exact');
    assert.equal(options.mention?.openId,messages.length===0?'ou_asker':undefined);
    messages.push(part); return 'id-'+messages.length;
  }} as FeishuTransport;
  await deliverBody(client,'oc_team',body,{replyTo:'om_exact',mention:{openId:'ou_asker'}});
  assert.equal(messages.map(s=>s.replace(/^\d+\/\d+\n/,'')).join(''),body);
});

test('oversized code is delivered as exact UTF-8 Markdown, removed locally and rechecked before upload',async()=>{
  const body='Intro\n\n```ts\n'+'const x = "中";\n'.repeat(2100)+'```';
  let uploaded='', file='', valid=true;
  const client={async sendText(_chat:string,_text:string,opt:any){
    if(opt.replyTo)assert.equal(opt.mention?.openId,'ou_asker');
    return 'summary';
  }, async sendFile(_chat:string,f:string,opt:any){
    assert.equal(opt.mention,undefined);
    assert.equal(opt.replyTo,'om_root'); file=f;uploaded=fs.readFileSync(f,'utf8');return 'file';
  }} as FeishuTransport;
  await deliverBody(client,'oc_team',body,{replyTo:'om_root',mention:{openId:'ou_asker'}});
  assert.equal(uploaded,body);
  assert.equal(fs.existsSync(file),false);
  await assert.rejects(deliverBody(client,'oc_team',body,{canSend:()=>valid},()=>{valid=false;}),/撤销/);
});

test('Windows reader locks retry only the final rename and hard failures preserve the original', {skip:process.platform!=='win32'},t=>{
  const dir=directory(t);
  const store=new Store(dir);
  const rename=fs.renameSync;
  let calls=0;
  const stub=t.mock.method(fs,'renameSync',(from:fs.PathLike,to:fs.PathLike)=>{
    if (++calls<3) throw Object.assign(new Error('short lock'),{code:'EPERM'});
    rename(from,to);
  });
  store.saveConfig({botName:'saved'});
  assert.equal(calls,3);
  stub.mock.mockImplementation(()=>{throw Object.assign(new Error('blocked'),{code:'EIO'});});
  assert.throws(()=>store.saveConfig({botName:'lost'}),/blocked/);
  assert.equal(store.config.botName,'saved');
  assert.throws(()=>store.authorizeGroup('default','oc_team',true),/blocked/);
  assert.equal(store.isAuthorized('oc_team','ou_member','group'),false);
  assert.equal(new Store(dir).config.botName,'saved');
  assert.ok(!fs.readdirSync(dir).some(file=>file.endsWith('.tmp')));
});

test('schema two upgrades disable only legacy grants, keeping metadata, settings and existing sessions',t=>{
  const dir=directory(t);
  const file=path.join(dir,'config.json');
  fs.writeFileSync(file,JSON.stringify({schema:2,allowedActors:['ou_owner'],allowedGroups:['oc_old','oc_new'],defaultWorkspace:dir,
    groups:{oc_old:{name:'开发',alias:'研发',mode:'legacy',context:true,epoch:8},oc_new:{mode:'all'}}}));
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({conversations:{oc_old:{cwd:dir,threadId:'original',chatId:'oc_old',chatType:'group'}}}));
  const store=new Store(dir);
  assert.equal(store.isAuthorized('oc_old','ou_owner'),false);
  assert.equal(store.isAuthorized('oc_new','ou_member'),true);
  assert.equal(store.config.groups!.oc_old!.epoch,9);
  assert.equal('context' in store.config.groups!.oc_old!,false);
  assert.equal(store.groupName('oc_old'),'研发');
  assert.equal(store.conversation('oc_old').threadId,'original');
  store.authorizeGroup('default','oc_old',true);
  assert.equal(new Store(dir).isAuthorized('oc_old','ou_member'),true);
});

test('retiring automatic group context preserves permissions, task deduplication and conversation history',t=>{
  const dir=directory(t);
  const configPath=path.join(dir,'config.json'),statePath=path.join(dir,'state.json');
  const group={name:'开发',alias:'研发',mode:'all',epoch:5};
  fs.writeFileSync(configPath,JSON.stringify({schema:2,includeGroupContext:true,allowedActors:['ou_owner'],adminId:'ou_owner',
    allowedGroups:['oc_team'],defaultWorkspace:dir,groups:{oc_team:{...group,context:true}}}));
  const binding={chatId:'oc_team',chatType:'group',actorId:'ou_owner',cwd:dir,groupContextBoundary:{afterSequence:2}};
  const now=new Date().toISOString();
  const operation={id:'om_kept',chatId:'oc_team',threadId:'thread',at:now,updatedAt:now,status:'completed'};
  const history={oc_team:[{role:'user',text:'保留任务',at:now}]};
  const results={om_reply:{chatId:'oc_team',threadId:'thread',text:'保留回复',at:now}};
  fs.writeFileSync(statePath,JSON.stringify({groupMessages:{oc_team:[{text:'普通群消息'}]},groupContextReceipts:{old:{}},
    groupMessageSequence:2,conversations:{oc_team:{...binding,threadId:'thread'}},threadBindings:{thread:binding},history,results,
    operations:{om_kept:{...operation,groupContext:{batchId:'old'}}}}));
  const store=new Store(dir);
  assert.equal(store.isAuthorized('oc_team','ou_member','group'),true);
  assert.equal(store.claim('om_kept'),false);
  const config=JSON.parse(fs.readFileSync(configPath,'utf8')),state=JSON.parse(fs.readFileSync(statePath,'utf8'));
  assert.equal('includeGroupContext' in config,false);
  assert.equal(config.adminId,'ou_owner');
  assert.deepEqual(config.groups.oc_team,group);
  for (const key of ['groupMessages','groupContextReceipts','groupMessageSequence']) assert.equal(key in state,false);
  assert.equal('groupContextBoundary' in state.conversations.oc_team,false);
  assert.equal('groupContextBoundary' in state.threadBindings.thread,false);
  assert.equal(state.threadBindings.thread.chatId,'oc_team');
  assert.equal(state.conversations.oc_team.threadId,'thread');
  assert.deepEqual(state.operations.om_kept,operation);
  assert.deepEqual(state.history,history);
  assert.deepEqual(state.results,results);
});
