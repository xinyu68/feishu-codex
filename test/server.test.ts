import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { sendMessageToFeishu } from '../src/message-client.js';
import { Store } from '../src/store.js';
import type { CodexRunInput, CodexRuntime, FeishuOptions, RuntimeEvent } from '../src/types.js';

async function fixture(t: test.TestContext, feishu?: NonNullable<Parameters<typeof startServer>[0]['feishu']>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-codex-http-'));
  const secret = 'integration-secret-that-must-stay-local';
  const seed = new Store(directory);
  seed.saveConfig({ appId: 'cli_1234567890abcdef', appSecret: secret, enabled: false, defaultWorkspace: directory });
  const runs: CodexRunInput[] = [];
  let closeCount = 0;
  let statusCount = 0;
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const codex: CodexRuntime = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async run(input) {
      runs.push(input);
      input.onThread?.(input.threadId || 'fake-thread');
      return { threadId: input.threadId || 'fake-thread', text: '本机预览回复' };
    },
    async stop() {}, async release() {},
    async close() { closeCount++; },
    async models() { return [{ id: 'fake-model', name: 'Fake model', efforts: ['low'], defaultEffort: 'low' }]; },
    async history() { return []; },
    async status() { statusCount++; return { available: true, authenticated: true, version: 'test-runtime' }; },
  };
  const app = await startServer({ port: 0, dataDir: directory, codex, feishu });
  t.after(async () => {
    await app.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('feishu-codex-http-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.port}`;
  const stateResponse = await fetch(`${base}/api/state`);
  const state = await stateResponse.json() as { csrfToken: string };
  const request = async (endpoint: string, body: unknown, method = 'POST', extraHeaders: Record<string, string> = {}) => {
    return fetch(`${base}${endpoint}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': state.csrfToken, ...extraHeaders },
      body: JSON.stringify(body),
    });
  };
  return { app, directory, base, secret, runs, codex, request, token: state.csrfToken, emitRuntime(event: RuntimeEvent) { for (const listener of listeners) listener(event); }, get closeCount() { return closeCount; }, get statusCount() { return statusCount; } };
}

test('state and config responses mask credentials while reporting the injected runtime', async t => {
  const h = await fixture(t);
  h.app.store.log('warn', `测试日志包含 ${h.secret}`);
  const response = await fetch(`${h.base}/api/state`);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(h.secret), false);
  const state = JSON.parse(text);
  assert.equal('appSecret' in state.config, false);
  assert.equal(state.config.hasSecret, true);
  assert.equal(state.config.enabled, false);
  assert.equal(state.connection.status, 'stopped');
  assert.equal(state.codex.authenticated, true);
  assert.equal(state.codex.version, 'test-runtime');
  assert.equal(h.statusCount, 1);
  assert.ok(state.csrfToken.length >= 32);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);
});

test('confirmed shutdown bypasses busy task checks but still requires the management token', async t => {
  const h = await fixture(t);
  h.app.bridge.hasActiveWork = () => true;
  const blocked = await h.request('/api/shutdown', {});
  assert.equal(blocked.status, 409);
  const unauthenticated = await fetch(`${h.base}/api/shutdown`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }) });
  assert.equal(unauthenticated.status, 403);
  const confirmed = await h.request('/api/shutdown', { confirmed: true });
  assert.equal(confirmed.status, 200);
  // Close before fixture cleanup so the scheduled close cannot outlive its data.
  await h.app.close();
});

test('mutations reject missing or stale CSRF tokens and non-JSON payloads', async t => {
  const h = await fixture(t);
  const missing = await fetch(`${h.base}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ progress: false }) });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json() as any).error.length > 0, true);
  const wrong = await h.request('/api/config', { progress: false }, 'PUT', { 'X-Bridge-Token': 'incorrect' });
  assert.equal(wrong.status, 403);
  const contentType = await h.request('/api/config', { progress: false }, 'PUT', { 'Content-Type': 'text/plain' });
  assert.equal(contentType.status, 415);
  assert.equal(h.app.store.config.progress, true);
});

test('foreign origins and rebinding Host headers cannot read or mutate local state', async t => {
  const h = await fixture(t);
  const foreignRead = await fetch(`${h.base}/api/state`, { headers: { Origin: 'https://attacker.example' } });
  assert.equal(foreignRead.status, 403);
  const foreignWrite = await h.request('/api/config', { progress: false }, 'PUT', { Origin: 'https://attacker.example' });
  assert.equal(foreignWrite.status, 403);
  // fetch normalizes Host, so use HTTP directly to exercise rebinding protection.
  const rebindStatus = await new Promise<number | undefined>((resolve, reject) => {
    http.get(`${h.base}/api/state`, { headers: { Host: 'attacker.example' } }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    }).on('error', reject);
  });
  assert.equal(rebindStatus, 403);
  const sameOrigin = await h.request('/api/config', { progress: false }, 'PUT', { Origin: h.base });
  assert.equal(sameOrigin.status, 200);
  assert.equal(h.app.store.config.progress, false);
});

test('notification duration settings validate and persist without enabling the listener', async t => {
  const h = await fixture(t);
  for (const patch of [{ desktopNotificationMode: 'unknown' }, { desktopNotificationMode: null }, ...[0, -1, 1.5, 1441, '3', null].map(desktopNotificationMinMinutes => ({ desktopNotificationMinMinutes }))]) {
    assert.equal((await h.request('/api/config', patch, 'PUT')).status, 400);
  }
  const response = await h.request('/api/config', { desktopNotificationMode: 'long', desktopNotificationMinMinutes: 3 }, 'PUT');
  assert.equal(response.status, 200);
  const saved = (await response.json() as any).config;
  assert.equal(saved.desktopNotificationMode, 'long');
  assert.equal(saved.desktopNotificationMinMinutes, 3);
  assert.equal(saved.enabled, false);
  assert.equal(new Store(h.directory).config.desktopNotificationMinMinutes, 3);
});

test('saving blank secrets preserves the existing credential and never enables a listener', async t => {
  const h = await fixture(t);
  const response = await h.request('/api/config', { appSecret: '   ', progress: false, enabled: true }, 'PUT');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.config.hasSecret, true);
  assert.equal('appSecret' in body.config, false);
  assert.equal(h.app.store.config.appSecret, h.secret);
  assert.equal(h.app.store.config.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.directory, 'config.json'), 'utf8')).appSecret, h.secret);
});

test('credential verification connects once, masks the secret, and respects a manual disconnect', async t => {
  const events: string[] = [];
  const h = await fixture(t, {
    async verifyCredentials(appId) { events.push(`verify:${appId}`); },
    createTransport(options) { return {
      async start() { events.push(`start:${options.appId}`); options.onStatus('connected'); },
      async close() { events.push(`close:${options.appId}`); options.onStatus('stopped'); },
      async sendText() { return ''; }, async sendCard() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
      async updateCard() {}, async startTyping() { return async () => {}; },
    }; },
  });
  const appId = 'cli_abcdef0123456789';
  const response = await h.request('/api/credentials', { appId, appSecret: 'new-secret' });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.connection.status, 'connected');
  assert.equal(body.config.enabled, true);
  assert.equal(body.config.appId, appId);
  assert.equal('appSecret' in body.config, false);
  assert.deepEqual(events, [`verify:${appId}`, `start:${appId}`]);
  await h.request('/api/connection', { enabled: false });
  await h.request('/api/config', { model: 'other-model' }, 'PUT');
  assert.equal(h.app.store.config.enabled, false);
  assert.deepEqual(events, [`verify:${appId}`, `start:${appId}`, `close:${appId}`]);
});

test('invalid replacement leaves the old listener intact; failed new socket restores it', async t => {
  const events: string[] = [];
  const oldId = 'cli_1234567890abcdef';
  const newId = 'cli_abcdef0123456789';
  const h = await fixture(t, {
    async verifyCredentials(appId, appSecret) { events.push(`verify:${appId}`); if (appSecret === 'invalid') throw new Error('rejected'); },
    createTransport(options) { return {
      async start() { events.push(`start:${options.appId}`); options.onStatus(options.appId === newId ? 'error' : 'connected'); },
      async close() { events.push(`close:${options.appId}`); options.onStatus('stopped'); },
      async sendText() { return ''; }, async sendCard() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
      async updateCard() {}, async startTyping() { return async () => {}; },
    }; },
  });
  assert.equal((await h.request('/api/connection', { enabled: true })).status, 200);
  h.app.store.saveConfig({ adminId: 'ou_group_only' });
  const invalid = await h.request('/api/credentials', { appId: newId, appSecret: 'invalid' });
  assert.equal(invalid.status, 503);
  assert.deepEqual(events, [`start:${oldId}`, `verify:${newId}`]);
  assert.equal(h.app.store.config.appId, oldId);
  assert.equal(h.app.store.config.appSecret, h.secret);
  assert.equal((await (await fetch(`${h.base}/api/state`)).json() as any).connection.status, 'connected');

  const socketFailure = await h.request('/api/credentials', { appId: newId, appSecret: 'valid' });
  assert.equal(socketFailure.status, 503);
  assert.deepEqual(events, [`start:${oldId}`, `verify:${newId}`, `verify:${newId}`, `close:${oldId}`, `start:${newId}`, `close:${newId}`, `start:${oldId}`]);
  assert.equal(h.app.store.config.appId, oldId);
  assert.equal(h.app.store.config.appSecret, h.secret);
  assert.equal(h.app.store.config.enabled, true);
  assert.equal(h.app.store.config.adminId, 'ou_group_only');
  assert.equal((await (await fetch(`${h.base}/api/state`)).json() as any).connection.status, 'connected');
});

test('config and command endpoints validate schemas and reject invalid workspaces', async t => {
  const h = await fixture(t);
  const invalidCases: Array<[string, unknown, string?]> = [
    ['/api/config', { defaultWorkspace: 'relative/path' }, 'PUT'],
    ['/api/config', { defaultWorkspace: path.join(h.directory, 'does-not-exist') }, 'PUT'],
    ['/api/config', { defaultWorkspace: path.join(h.directory, 'config.json') }, 'PUT'],
    ['/api/config', { progress: 'yes' }, 'PUT'],
    ['/api/config', { autoNotifyDesktop: 'yes' }, 'PUT'],
    ['/api/config', { appId: 'wrong' }, 'PUT'],
    ['/api/config', { appSecret: 123 }, 'PUT'],
    ['/api/config', { allowedActors: ['oc_chat'] }, 'PUT'],
    ['/api/config', [], 'PUT'],
    ['/api/config', null, 'PUT'],
    ['/api/actors', { actorId: 'ou_person', allow: 'true' }],
    ['/api/actors', { actorId: 'oc_group', allow: true }],
    ['/api/config',{adminId:'ou_unauthorized'},'PUT'],
    ['/api/groups',{chatId:'bad',allow:true}],
    ['/api/groups', { chatId: 'oc_team', allow: true, alias: 'x'.repeat(81) }],
    ['/api/connection', { enabled: 'true' }],
  ];
  for (const [endpoint, body, method] of invalidCases) {
    const response = await h.request(endpoint, body, method);
    assert.equal(response.status, 400, `${endpoint}: ${JSON.stringify(body)}`);
    assert.ok((await response.json() as any).error);
  }
  assert.equal(h.app.store.config.defaultWorkspace, h.directory);
  assert.equal(h.app.store.isAuthorized('oc_team', 'ou_member', 'group'), false);
  assert.equal(h.runs.length, 0);
});

test('malformed JSON and missing required query arguments return useful client errors', async t => {
  const h = await fixture(t);
  const response = await fetch(`${h.base}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': h.token }, body: '{broken' });
  assert.equal(response.status, 400);
  assert.match((await response.json() as any).error, /JSON/);
  for (const path of ['history','sessions','projects','bots','local-rooms']) assert.equal((await fetch(h.base+'/api/'+path)).status,404);
  for (const path of ['bind','answer','new','send','stop']) assert.equal((await h.request('/api/'+path,{})).status,404);
  assert.equal((await fetch(`${h.base}/api/not-a-route`)).status, 404);
});

test('actor authorization and model listing use local state and the injected runtime', async t => {
  const h = await fixture(t);
  h.app.store.pendingActor('ou_alice', 'oc_chat');
  assert.equal((await h.request('/api/actors', { actorId: 'ou_alice', allow: true })).status, 200);
  assert.deepEqual(h.app.store.config.allowedActors, ['ou_alice']);
  assert.equal(h.app.store.state.pendingActors.length, 0);
  assert.equal((await h.request('/api/actors', { actorId: 'ou_alice', allow: true })).status, 200);
  assert.deepEqual(h.app.store.config.allowedActors, ['ou_alice']);
  const models = await (await fetch(`${h.base}/api/models`)).json() as any;
  assert.equal(models.models[0].id, 'fake-model');
  assert.equal((await h.request('/api/actors', { actorId: 'ou_alice', allow: false })).status, 200);
  assert.deepEqual(h.app.store.config.allowedActors, []);
});

test('service lock rejects duplicate instances and clean close releases the lock', async t => {
  const h = await fixture(t);
  assert.equal(fs.existsSync(path.join(h.directory, 'service.lock')), true);
  await assert.rejects(startServer({ port: 0, dataDir: h.directory, codex: h.codex }), /服务已运行/);
  await h.app.close();
  await h.app.close();
  assert.equal(h.closeCount, 1);
  assert.equal(fs.existsSync(path.join(h.directory, 'service.lock')), false);
  assert.equal(h.app.server.listening, false);
});

test('shutdown closes a browser preconnect socket without waiting for an HTTP request', async t => {
  const h = await fixture(t);
  const accepted = new Promise<void>(resolve => h.app.server.once('connection', () => resolve()));
  const socket = net.connect({ host: '127.0.0.1', port: h.app.port });
  const socketClosed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  // A forced server close can surface ECONNRESET before the close event on Windows.
  socket.on('error', () => {});
  await Promise.all([
    accepted,
    new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }),
  ]);
  const shutdown = h.app.close();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([shutdown, socketClosed]),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Shutdown hung on a socket with no HTTP request')), 1000); }),
    ]);
    assert.equal(socket.destroyed, true);
    assert.equal(h.app.server.listening, false);
    assert.equal(fs.existsSync(path.join(h.directory, 'service.lock')), false);
  } finally {
    clearTimeout(timer);
    socket.destroy();
    // Let even a regressed implementation release its listener/lock after failure.
    await shutdown;
  }
});

test('SSE reconnect starts with snapshot invalidation and strips raw runtime payloads', async t => {
  const h = await fixture(t);
  const abort = new AbortController();
  const response = await fetch(`${h.base}/api/events`, { signal: abort.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
  const reader = response.body!.getReader();
  try {
    const initial = new TextDecoder().decode((await reader.read()).value);
    assert.match(initial, /reconnect/);
    h.emitRuntime({ method: 'item/agentMessage/delta', threadId: 'thread-test', params: { delta: 'not-for-event-stream', secret: h.secret } });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /event: runtime/);
    assert.match(next, /thread-test/);
    assert.equal(next.includes(h.secret), false);
    assert.equal(next.includes('not-for-event-stream'), false);
    await h.app.close();
    assert.equal((await reader.read()).done, true);
  } finally { abort.abort(); reader.releaseLock(); }
});

test('compiled static assets are served with correct types while private files remain inaccessible', async t => {
  const h = await fixture(t);
  // Default static resolution works for source tests and the packaged build/server layout.
  const response = await fetch(`${h.base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  for (const resource of ['/package.json', '/.env', '/src/server.ts', '/assets/%2e%2e%5cpackage.json']) {
    assert.equal((await fetch(`${h.base}${resource}`)).status, 404, resource);
  }
});

for (const previousAppId of ['', 'cli_1234567890abcdef']) test(
  previousAppId ? 'successful app replacement resets stale bindings' : 'first setup clears stale bindings', async t => {
    const appId = 'cli_abcdef0123456789';
    const identity = { openId: 'ou_new_bot', name: 'Codex' };
    const h = await fixture(t, {
      async verifyCredentials() {},
      createTransport(options) { return {
        async start() { options.onBotIdentity?.(identity); options.onStatus('connected'); },
        async close() { options.onStatus('stopped'); },
        async sendText() { return ''; }, async sendCard() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
        async updateCard() {}, async startTyping() { return async () => {}; },
      }; },
    });
    h.app.store.saveConfig({ appId: previousAppId, appSecret: previousAppId ? 'old-secret' : '', allowedActors: ['ou_old'], allowedGroups: ['oc_old'] });
    h.app.store.saveConfig({ adminId: 'ou_old' });
    h.app.store.conversation('oc_old', 'ou_old', undefined, 'group').threadId = 'old-thread';
    const response = await h.request('/api/credentials', { appId, appSecret: 'new-secret' });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(h.app.store.state.conversations.oc_old, undefined);
    assert.deepEqual(h.app.store.config.allowedActors, []);
    assert.deepEqual(h.app.store.config.allowedGroups, []);
    assert.equal(h.app.store.config.adminId, undefined);
    assert.deepEqual(h.app.store.adminCandidates(), []);
  });

test('directory identity cache, one-step first authorization and manual alias preserve the real account',async t=>{
  const h=await fixture(t);
  const {store,bridge}=h.app;
  store.pendingActor('ou_member','oc_dm');
  let calls=0;
  bridge.transport={async userInfo(){calls++;return {name:'姓名',avatar:'https://example.feishu.cn/profile'};}} as any;
  assert.ok(await bridge.refreshActor('ou_member'));
  assert.ok(await bridge.refreshActor('ou_member'));
  assert.equal(calls,1);
  assert.equal((await h.request('/api/actors',{actorId:'ou_member',alias:'本地备注'})).status,200);
  assert.equal((await h.request('/api/actors',{actorId:'ou_member',allow:true,setup:true})).status,200);
  assert.equal(store.config.adminId,'ou_member');
  assert.equal(store.config.desktopNotificationTarget?.chatId,'oc_dm');
  assert.equal(store.actorName('ou_member'),'本地备注');
  bridge.transport!.userInfo=async()=>{throw Error('permission');};
  assert.equal(await bridge.refreshActor('ou_member',true),false);
  assert.equal(store.config.actors!.ou_member!.name,'姓名');
  assert.equal(store.actorName('ou_member'),'本地备注');
  bridge.transport=undefined;
  await h.request('/api/actors',{actorId:'ou_member',allow:false});
  assert.equal(store.config.adminId,'ou_member');
  assert.equal(store.isAuthorized('oc_dm','ou_member','p2p'),false);
  assert.deepEqual(store.notificationTargets(),[]);
  assert.deepEqual(new Store(h.directory).adminCandidates(),['ou_member']);
});

test('records recover only exact unambiguous user turns and never execute them',async t=>{
  const h=await fixture(t);
  const {store}=h.app;
  const c=store.conversation('oc_dm','ou_user',h.directory,'p2p');
  c.threadId='historical';c.title='订单排查';
  store.rememberThread(c);
  for(const turnId of ['turn','ambiguous'])store.operation('om_'+turnId,{source:'feishu',chatId:c.chatId,actorId:c.actorId,cwd:c.cwd,threadId:c.threadId,turnId,status:'completed'});
  for(const mode of ['start','steer'] as const) store.operation('om_'+mode,{source:'feishu',chatId:c.chatId,actorId:c.actorId,cwd:c.cwd,threadId:c.threadId,turnId:'pair',mode,status:'completed'});
  h.codex.history=async()=>[
    {turnId:'pair',role:'user',text:'【飞书消息】\n\n开始调查'},
    {turnId:'pair',role:'user',text:'【飞书消息】\n\n追加范围'},
    {turnId:'turn',role:'user',text:'【飞书消息】\n\n排查订单'},
    {turnId:'turn',role:'assistant',text:'已完成',phase:'final_answer'},
    {turnId:'ambiguous',role:'user',text:'Alice'},
    {turnId:'ambiguous',role:'user',text:'Bob'},
    {turnId:'other',role:'user',text:'unrelated'}
  ];
  assert.equal((await h.request('/api/records',{})).status,200);
  const detail=async(id:string)=>await (await h.request('/api/records/detail',{id})).json() as any;
  const row=await detail('om_turn');
  assert.equal(row.request,'排查订单');
  assert.equal(row.result,'已完成');
  assert.equal(row.title,'订单排查');
  assert.equal((await detail('om_ambiguous')).request,undefined);
  assert.equal((await detail('om_start')).request,'开始调查');
  assert.equal((await detail('om_steer')).request,'追加范围');
  assert.equal((await h.request('/api/open-thread',{threadId:'../untrusted'})).status,400);
  assert.equal(h.runs.length,0);
});

test('group records recover sender-prefixed prompts without instructions and ignore local previews', async t => {
  const h = await fixture(t);
  const { store } = h.app;
  store.authorizeGroup('default', 'oc_team', true);
  const c = store.conversation('oc_team', 'ou_user', h.directory, 'group');
  c.threadId = 'historical-group';
  store.rememberThread(c);
  for (const turnId of ['member', 'admin', 'local']) {
    store.operation('om_' + turnId, { source: 'feishu', chatId: c.chatId, actorId: c.actorId, cwd: c.cwd, threadId: c.threadId, turnId, status: 'completed' });
  }
  h.codex.history = async () => [
    { turnId: 'member', role: 'user', text: '【飞书群聊 · 李四 · 普通成员】\n<feishu_instructions>"只读"</feishu_instructions>\n\n查日志' },
    { turnId: 'admin', role: 'user', text: '【飞书群聊 · 李四 · 管理员】\n\n继续' },
    { turnId: 'local', role: 'user', text: '【本地预览】\n\n测试' },
  ];
  assert.equal((await h.request('/api/records', {})).status, 200);
  const detail = async (id: string) => await (await h.request('/api/records/detail', { id })).json() as { request?: string };
  assert.equal((await detail('om_member')).request, '查日志');
  assert.equal((await detail('om_admin')).request, '继续');
  assert.equal((await detail('om_local')).request, undefined);
});

test('group reset checks the current thread before changing directory and preserves the private default',async t=>{
  const h=await fixture(t);
  const {store}=h.app;
  store.authorizeGroup('default','oc_team',true);
  const c=store.conversation('oc_team','ou_user',h.directory,'group');
  c.threadId='original';store.rememberThread(c);
  const dir=path.join(h.directory,'group-dir');fs.mkdirSync(dir);
  assert.equal((await h.request('/api/groups/reset',{groupWorkspace:dir,sessions:{oc_team:'wrong'}})).status,409);
  assert.equal(c.threadId,'original');
  assert.equal(store.groupWorkspace('oc_team'),h.directory);
  assert.equal((await h.request('/api/groups/reset',{groupWorkspace:dir,sessions:{oc_team:'original'}})).status,200);
  assert.equal(c.threadId,undefined);
  assert.equal(c.cwd,dir);
  assert.equal(store.config.defaultWorkspace,h.directory);
  assert.equal((await h.request('/api/config',{groupWorkspace:'relative'},'PUT')).status,400);
});

test('hourly cleanup uses the last update, keeps active work, and removes expired rows from list and detail',async t=>{
  const now=Date.now(), hour=3_600_000;
  t.mock.timers.enable({apis:['Date','setInterval'],now});
  const h=await fixture(t);
  const {store}=h.app;
  const at=new Date(now-30*24*hour).toISOString();
  const base={at,updatedAt:at,source:'feishu',chatId:'oc_dm',actorId:'ou_me',cwd:h.directory,revision:0} as const;
  for(const status of ['received','submitting','submitted','completed','failed','uncertain'] as const) {
    store.state.operations[status]={...base,id:status,status};
  }
  store.state.operations.recent={...base,id:'recent',status:'completed',updatedAt:new Date(Date.parse(at)+hour+1).toISOString()};
  store.state.operations.local={...base,id:'local',status:'completed',source:'management'};
  store.save();
  t.mock.timers.tick(hour);
  assert.deepEqual(Object.keys(store.state.operations).sort(),['local','received','recent','submitted','submitting']);
  const state=await (await fetch(h.base+'/api/state')).json() as any;
  assert.equal(state.operations.length,4);
  assert.equal((await h.request('/api/records/detail',{id:'failed'})).status,404);
  assert.equal((await h.request('/api/records/detail',{id:'recent'})).status,200);
  t.mock.timers.tick(hour);
  assert.equal(store.state.operations.recent,undefined);
  assert.equal(h.runs.length,0);
});

test('shutdown rechecks approvals that appeared after the host idle check', async t => {
  const h = await fixture(t);
  const state = await (await fetch(h.base + '/api/idle-state')).json() as { pendingRequests: unknown[] };
  assert.deepEqual(state.pendingRequests, []);
  h.app.bridge.pendingRequests = () => [{
    id: 'approval', kind: 'approval', title: '确认', text: '测试', chatId: 'oc_fixture', actorId: 'ou_me', createdAt: new Date().toISOString()
  }];
  assert.equal((await h.request('/api/shutdown', {})).status, 409);
  assert.equal(h.closeCount, 0);
});

test('shutdown lets a new local MCP send finish before accepting exit', async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<string>();
  const h = await fixture(t, { createTransport(options) { return {
    async start() { options.onStatus('connected'); }, async close() {},
    async sendCard() { started.resolve(); return release.promise; },
    async sendText() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
    async updateCard() {}, async startTyping() { return async () => {}; },
  }; } });
  const { store } = h.app;
  const target = { chatId: 'oc_fixture', actorId: 'ou_me', botAppId: store.config.appId };
  store.saveConfig({ allowedActors: [target.actorId] });
  store.conversation(target.chatId, target.actorId, h.directory, 'p2p');
  store.saveConfig({ desktopNotificationTarget: target });
  assert.equal((await h.request('/api/connection', { enabled: true })).status, 200);
  const state = await (await fetch(h.base + '/api/idle-state')).json() as { activeWork: boolean };
  assert.equal(state.activeWork, false);
  const send = sendMessageToFeishu({ text: '测试消息', request_id: 'test-shutdown' }, { port: h.app.port });
  try {
    await Promise.race([started.promise, send]);
    assert.equal((await h.request('/api/shutdown', {})).status, 409);
  } finally {
    release.resolve('om_sent');
    assert.equal((await send).status, 'sent');
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal((await h.request('/api/shutdown', {})).status, 200);
  assert.equal((await fetch(h.base + '/health')).status, 503);
});

test('group sync on connection, reconnect and manual refresh respects current transport and permissions', async t => {
  let client!: FeishuOptions;
  let groups = [{ chatId: 'oc_team', name: '原群' }];
  let fail = false;
  const h = await fixture(t, { createTransport(options) {
    client = options;
    return {
      async start() { options.onStatus('connected'); }, async close() { options.onStatus('stopped'); },
      async listGroups() { if (fail) throw new Error('timeout'); return groups; },
      async sendText() { return ''; }, async sendCard() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
      async updateCard() {}, async startTyping() { return async () => {}; },
    };
  } });
  const sync = () => h.request('/api/groups/sync', {});
  assert.equal((await sync()).status, 503);
  assert.equal((await h.request('/api/connection', { enabled: true })).status, 200);
  const { store } = h.app;
  assert.equal(store.config.groups?.oc_team?.mode, 'off');
  assert.equal((await h.request('/api/groups', { chatId: 'oc_team', allow: true })).status, 200);
  groups.push({ chatId: 'oc_test', name: '新群' });
  const manual = await (await sync()).json() as { added: number; message: string };
  assert.equal(manual.added, 1);
  assert.match(manual.message, /新增 1 个群/);
  assert.ok(store.isAuthorized('oc_team', 'ou_new'));
  assert.equal(store.config.groups?.oc_test?.mode, 'off');
  fail = true;
  assert.equal((await sync()).status, 503);
  assert.ok(store.isAuthorized('oc_team', 'ou_new'));
  fail = false;
  client.onStatus('connecting');
  groups = [{ chatId: 'oc_team', name: '改名' }];
  client.onStatus('connected');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(store.groupName('oc_team'), '改名');
  assert.equal(store.knownGroups().has('oc_test'), false);
  await client.onGroupEvent!({ kind: 'removed', chatId: 'oc_team' });
  assert.equal((await h.request('/api/groups', { chatId: 'oc_team', allow: true })).status, 409);
  const state = await (await fetch(h.base + '/api/state')).json() as any;
  assert.ok(state.groupsSyncedAt);
  assert.deepEqual(state.config.allowedGroups, []);
  assert.equal(state.config.departedGroupNames.oc_team, '改名');
  assert.equal((await h.request('/api/connection', { enabled: false })).status, 200);
  await client.onGroupEvent!({ kind: 'added', chatId: 'oc_team' });
  assert.equal(store.knownGroups().size, 0);
});

test('reconnecting the same socket invalidates the old in-flight group snapshot', async t => {
  const stale = Promise.withResolvers<void>();
  const h = await fixture(t);
  let calls = 0;
  h.app.bridge.transport = {
    async listGroups() {
      if (++calls === 1) { await stale.promise; return [{ chatId: 'oc_old' }]; }
      return [{ chatId: 'oc_new' }];
    },
  } as any;
  const previous = h.app.bridge.syncGroups();
  h.app.bridge.cancelGroupSync();
  await h.app.bridge.syncGroups();
  stale.resolve();
  await assert.rejects(previous, /连接已变化/);
  assert.deepEqual([...h.app.store.knownGroups()], ['oc_new']);
  h.app.bridge.transport = undefined;
});

test('three instruction fields can be saved, validated and reset independently', async t => {
  const h = await fixture(t);
  const defaults = h.app.store.publicConfig().instructionDefaults;
  assert.deepEqual(Object.keys(defaults).sort(), ['commonInstructions', 'privateRoleInstructions', 'roleInstructions']);
  assert.match(defaults.roleInstructions, /普通成员/);
  assert.equal(defaults.privateRoleInstructions, '');
  const edited = { commonInstructions: '通用', privateRoleInstructions: '个人', roleInstructions: '团队' };
  assert.equal((await h.request('/api/config', edited, 'PUT')).status, 200);
  const saved = new Store(h.directory).publicConfig();
  for (const key of Object.keys(edited) as (keyof typeof edited)[]) {
    assert.equal(saved[key], edited[key]);
    assert.equal((await h.request('/api/config', { [key]: 7 }, 'PUT')).status, 400);
    assert.equal((await h.request('/api/config', { [key]: 'a'.repeat(key === 'roleInstructions' ? 13001 : 12001) }, 'PUT')).status, 400);
    const reset = await h.request('/api/config', { [key]: '   ' }, 'PUT');
    assert.equal((await reset.json() as any).config[key], defaults[key]);
  }
  assert.equal(new Store(h.directory).publicConfig().roleInstructions, defaults.roleInstructions);
});

test('permission checks run in the background, coalesce, and never expose credentials or obsolete app results', async t => {
  const slow = Promise.withResolvers<void>();
  const clients: FeishuOptions[] = [];
  const checks: string[] = [];
  let unavailable = false;
  const h = await fixture(t, {
    async verifyCredentials() {},
    createTransport(options) {
      clients.push(options);
      return {
        async start() { options.onStatus('connected'); }, async close() { options.onStatus('stopped'); },
        async checkPermissions() {
          checks.push(options.appId);
          if (clients[0] === options) {
            await slow.promise;
            return { note: '上一个应用' };
          }
          if (unavailable) throw new Error('error containing ' + options.appSecret);
          return { scopes: [], events: [], callbacks: [], privateMetadata: options.appSecret };
        },
        async sendText() { throw new Error('must not send'); }, async sendCard() { throw new Error('must not send'); },
        async sendImage() { return ''; }, async sendFile() { return ''; }, async updateCard() {},
        async startTyping() { return async () => {}; },
      };
    },
  });
  const state = async () => {
    const response = await (await fetch(h.base + '/api/state')).text();
    assert.doesNotMatch(response, /new-permission-secret|privateMetadata|上一个应用/);
    return JSON.parse(response);
  };
  const check = () => h.request('/api/permissions/check', {});
  assert.equal((await check()).status, 409);
  assert.equal((await h.request('/api/connection', { enabled: true })).status, 200);
  assert.equal((await state()).permissionCheck.checking, true);
  assert.equal((await check()).status, 200);
  assert.equal(checks.length, 1);
  const appId = 'cli_abcdef0123456789';
  assert.equal((await h.request('/api/credentials', { appId, appSecret: 'new-permission-secret' })).status, 200);
  slow.resolve();
  clients[0]!.onPermissionError?.();
  clients[1]!.onStatus('connecting');
  clients[1]!.onStatus('connected');
  const result = await state();
  assert.equal(result.connection.status, 'connected');
  assert.equal(result.permissionCheck.checking, false);
  assert.ok(result.permissionCheck.checkedAt);
  assert.ok(result.permissionCheck.items.some((item: { required: boolean; status: string }) => item.required && item.status === 'missing'));
  assert.deepEqual(checks, ['cli_1234567890abcdef', appId]);
  unavailable = true;
  clients[1]!.onPermissionError?.();
  const failed = await state();
  assert.equal(failed.connection.status, 'connected');
  assert.match(failed.permissionCheck.note, /重新检测/);
  assert.deepEqual(failed.permissionCheck.items, []);
  clients[1]!.onPermissionError?.();
  assert.equal((await h.request('/api/permissions/check', {}, 'POST', { 'X-Bridge-Token': 'wrong' })).status, 403);
  assert.equal(checks.length, 3);
  unavailable = false;
  assert.equal((await check()).status, 200);
  assert.equal((await state()).permissionCheck.note, undefined);
  assert.equal(checks.length, 4);
  await h.request('/api/connection', { enabled: false });
  assert.equal((await state()).permissionCheck, undefined);
  assert.equal((await check()).status, 409);
});

test('administrator choices are known Feishu users and do not grant private or notification access', async t => {
  const h = await fixture(t);
  const { store } = h.app;
  store.pendingActor('ou_owner', 'oc_dm');
  store.authorize('ou_owner', true);
  const originalTarget = store.config.desktopNotificationTarget;
  assert.equal(originalTarget?.actorId, 'ou_owner');
  store.pendingActor('ou_pending', 'oc_pending');
  store.pendingActor('ou_foreign', 'oc_foreign', 'other');
  store.updateActor('ou_cached', { name: '仅有缓存' });
  store.authorizeGroup('default', 'oc_team', true);
  for (const actorId of ['ou_member', 'not-a-user', 'ou_owner']) {
    store.operation(actorId, { actorId, chatId: 'oc_team', source: 'feishu', status: 'completed' });
  }
  store.operation('local', { actorId: 'ou_local', chatId: 'oc_team', source: 'management' });
  store.operation('old', { actorId: 'ou_revoked', chatId: 'oc_old_private', source: 'feishu' });
  const state = await (await fetch(h.base + '/api/state')).json() as { adminCandidates: string[] };
  assert.deepEqual(state.adminCandidates.sort(), ['ou_member', 'ou_owner', 'ou_pending']);
  const choose = (adminId: string) => h.request('/api/config', { adminId }, 'PUT');
  for (const actor of ['not-a-user', 'ou_cached', 'ou_foreign', 'ou_local', 'ou_revoked']) {
    assert.equal((await choose(actor)).status, 400);
  }
  assert.equal((await choose('ou_pending')).status, 200);
  assert.equal(store.state.pendingActors.some(a => a.actorId === 'ou_pending'), true);
  await h.request('/api/actors', { actorId: 'ou_pending', allow: false });
  assert.equal(store.config.adminId, 'ou_pending');
  assert.equal((await choose('ou_member')).status, 200);
  assert.equal(store.config.adminId, 'ou_member');
  assert.equal(store.isAuthorized('oc_other', 'ou_member', 'p2p'), false);
  assert.equal((await choose('')).status, 200);
  assert.equal(store.config.adminId, undefined);
  assert.deepEqual(store.config.allowedActors, ['ou_owner']);
  assert.deepEqual(store.config.allowedGroups, ['oc_team']);
  assert.deepEqual(store.config.desktopNotificationTarget, originalTarget);
});

test('a stale first setup cannot replace an existing authorization or notification recipient', async t => {
  const h = await fixture(t);
  const { store } = h.app;
  store.pendingActor('ou_new', 'oc_new');
  const setup = () => h.request('/api/actors', { actorId: 'ou_new', allow: true, setup: true });
  store.authorize('ou_owner', true);
  assert.equal((await setup()).status, 409);
  store.conversation('oc_owner', 'ou_owner', undefined, 'p2p');
  store.authorize('ou_owner', false);
  assert.equal((await setup()).status, 409);
  assert.equal(store.config.desktopNotificationTarget?.actorId, 'ou_owner');
  assert.deepEqual(store.config.allowedActors, []);
  assert.equal(store.config.adminId, undefined);
});
