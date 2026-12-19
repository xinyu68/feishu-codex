import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from '@larksuiteoapi/node-sdk';
import { FeishuClient } from '../src/feishu.js';

const appId = 'cli_1234567890abcdef';
const active = {
  app_id: appId, online_version_id: 'active', secret: 'not-for-logs',
  scopes: [{ scope: 'im:message', token_types: ['user'] }],
  callback_info: { callback_type: 'websocket', subscribed_callbacks: ['card.action.trigger'], request_url: 'not-for-logs' },
};
const online = {
  app_id: appId, version_id: 'active', events: ['接收消息'],
  event_infos: [{ event_type: 'im.message.receive_v1', event_name: '接收消息' }],
  scopes: [{ scope: 'im:message:readonly', token_types: ['tenant'], description: 'not-for-logs' }],
};

function fixture(app: unknown, version: unknown, business: unknown[] = []) {
  const calls: unknown[] = [];
  let denied = 0;
  const logs: string[] = [];
  const result = (value: unknown, key: string) => {
    if (value instanceof Error) throw value;
    if (value && typeof value === 'object' && 'code' in value) return value;
    return { code: 0, data: { [key]: value } };
  };
  const request = async () => result(business.shift(), 'unused');
  const client = new FeishuClient({
    appId, appSecret: 'fake', attachmentDir: '.', onStatus() {}, async onMessage() {},
    onPermissionError() { denied++; }, log: (_level, message) => logs.push(message),
    allowGroup: () => true, allowAttachments: () => true,
  }, {
    api: {
      application: { v6: {
        application: { async get(args: unknown) { calls.push(args); return result(app, 'app'); } },
        applicationAppVersion: { async get(args: unknown) { calls.push(args); return result(version, 'app_version'); } },
      } },
      request: async () => ({ code: 0, bot: { open_id: 'ou_bot' } }),
      im: { v1: { message: { list: request, create: request }, messageReaction: { create: request } } },
      contact: { v3: { user: { get: request } } },
    } as unknown as Client,
    ws: { async start() {}, close() {} },
  });
  return { client, calls, logs, get denied() { return denied; } };
}

test('checks only the current published version and returns scope identities and stable event keys', async () => {
  const h = fixture(active, online);
  const info = await h.client.checkPermissions();
  assert.deepEqual(h.calls, [
    { params: { lang: 'zh_cn' }, path: { app_id: 'me' } },
    { params: { lang: 'zh_cn' }, path: { app_id: appId, version_id: 'active' } },
  ]);
  assert.deepEqual(info, {
    scopes: [{ scope: 'im:message:readonly', token_types: ['tenant'] }],
    events: ['im.message.receive_v1'], callbacks: ['card.action.trigger'], callbackMode: 'websocket',
  });
  assert.deepEqual(h.logs, []);
  assert.equal(h.denied, 0);
});

test('unpublished or mismatched configuration is never used to verify permissions', async () => {
  for (const app of [{ ...active, app_id: 'other' }, { ...active, online_version_id: '' },
    { ...active, online_version_id: '', unaudit_version_id: 'pending' }]) {
    const h = fixture(app, online);
    const info = await h.client.checkPermissions();
    assert.ok(info.note);
    assert.equal(info.scopes, undefined);
    assert.equal(info.events, undefined);
    assert.equal(info.callbacks, undefined);
    assert.equal(h.calls.length, 1);
  }
  const pending = { ...active, unaudit_version_id: 'review' };
  const status = await fixture(pending, online).client.checkPermissions();
  assert.match(status.note!, /审核/);
  assert.deepEqual(status.events, ['im.message.receive_v1']);
  assert.equal(status.scopes?.[0]?.scope, 'im:message:readonly');
  const stale = await fixture(pending, { ...online, version_id: 'review' }).client.checkPermissions();
  assert.equal(stale.scopes, undefined);
  assert.equal(stale.events, undefined);
});

test('missing or invalid scope and event metadata differs from an explicit empty list', async () => {
  const partial = await fixture({ ...active, callback_info: undefined },
    { ...online, scopes: undefined, event_infos: [{ event_name: '接收消息' }] }).client.checkPermissions();
  assert.deepEqual(partial.scopes, active.scopes);
  assert.equal(partial.events, undefined);
  assert.equal(partial.callbacks, undefined);
  assert.match(partial.note!, /完整配置/);
  const empty = await fixture(active, { ...online, scopes: [], event_infos: [], events: [] }).client.checkPermissions();
  assert.deepEqual(empty.scopes, []);
  assert.deepEqual(empty.events, []);
  assert.equal(empty.note, undefined);
});

test('self-inspection errors produce a safe, distinct note and never request another check', async () => {
  const refused = { code: 99991672, msg: 'not-for-logs' };
  for (const error of [refused, Object.assign(new Error('not-for-logs'), { response: { data: refused } })]) {
    const h = fixture(error, online);
    const info = await h.client.checkPermissions();
    assert.match(info.note!, /application:application:self_manage/);
    assert.equal(h.denied, 0);
    assert.doesNotMatch(JSON.stringify({ info, logs: h.logs }), /not-for-logs/);
  }
  const broken = await fixture(active, new Error('not-for-logs')).client.checkPermissions();
  assert.match(broken.note!, /网络/);
  assert.doesNotMatch(JSON.stringify(broken), /not-for-logs|self_manage/);
  assert.equal(broken.events, undefined);
  assert.deepEqual(broken.scopes, active.scopes);
});

test('explicit scope denials trigger rechecks including swallowed group history failures, ordinary errors do not', async t => {
  const rejected = Object.assign(new Error('unavailable'), { response: { data: { code: 99991672 } } });
  const h = fixture(active, online, [
    { code: 99991672 }, rejected, { code: 99991676 },
    Object.assign(new Error('not visible'), { response: { status: 403, data: { code: 12345 } } }), new Error('network'),
  ]);
  await h.client.start();
  t.after(() => h.client.close());
  await assert.rejects(h.client.sendText('oc_chat', 'hello'), /99991672/);
  assert.equal(h.denied, 1);
  await assert.rejects(h.client.groupContext({ id: 'om_test', chatId: 'oc_test', actorId: 'ou_test', chatType: 'group', text: 'test' }),
    /暂时无法获取/);
  assert.equal(h.denied, 2);
  await h.client.startTyping('om_test');
  assert.equal(h.denied, 3);
  await assert.rejects(h.client.userInfo('ou_test'), /not visible/);
  await assert.rejects(h.client.userInfo('ou_test'), /network/);
  assert.equal(h.denied, 3);
});
