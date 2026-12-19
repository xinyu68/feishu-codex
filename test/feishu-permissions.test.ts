import test from 'node:test';
import assert from 'node:assert/strict';
import { essentialPermissionJson, evaluatePermissions, permissionJson, type PermissionInput } from '../src/feishu-permissions.js';

const tenant = (...codes: string[]) => codes.map(scope => ({ scope, token_types: ['tenant'] }));
const events = ['im.message.receive_v1', 'im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1',
  'im.chat.updated_v1', 'im.chat.disbanded_v1'];
const callback = { callbackMode: 'websocket', callbacks: ['card.action.trigger'] };
const item = (input: PermissionInput, id: string) => evaluatePermissions(input).find(feature => feature.id === id)!;

test('batch imports request application scopes only and use no event IDs, menu or broad fallback scopes', () => {
  const essential = JSON.parse(essentialPermissionJson);
  assert.deepEqual(essential, { scopes: {
    tenant: ['application:application:self_manage', 'im:message.p2p_msg:readonly', 'im:message:send_as_bot'], user: [],
  } });
  const basic = evaluatePermissions({ scopes: tenant(...essential.scopes.tenant), events: ['im.message.receive_v1'] });
  assert.deepEqual(basic.filter(row => row.required).map(row => [row.id, row.status]), [['private', 'ok'], ['send', 'ok']]);
  assert.ok(basic.some(row => !row.required && row.status === 'missing'));

  const full = JSON.parse(permissionJson).scopes;
  assert.deepEqual(full.user, []);
  assert.equal(new Set(full.tenant).size, full.tenant.length);
  assert.ok(full.tenant.includes('application:application:self_manage'));
  assert.ok(full.tenant.includes('im:message.group_msg'));
  for (const code of [...events, ...callback.callbacks, 'admin:app.info:readonly', 'im:message', 'im:chat', 'contact:contact:readonly'])
    assert.ok(!full.tenant.includes(code));
  assert.doesNotMatch(permissionJson, /menu/);
  const results = evaluatePermissions({ scopes: tenant(...full.tenant), events, ...callback });
  for (const row of results) {
    assert.equal(row.status, 'ok', row.id);
    assert.deepEqual(row.issues, []);
  }
});

test('user scopes do not grant bot access, and missing identity metadata stays unverified', () => {
  const scope = 'contact:user.base:readonly';
  const base = tenant('contact:contact.base:readonly');
  const name = item({ scopes: [...base, { scope, token_types: ['user'] }] }, 'contact');
  assert.equal(name.status, 'missing');
  assert.equal(name.issues[0]!.code, scope);
  assert.match(name.issues[0]!.detail, /用户身份.*应用身份/);
  assert.equal(item({ scopes: [...base, { scope }] }, 'contact').status, 'unknown');
  assert.equal(item({ scopes: [...base, { scope, token_types: ['user', 'tenant'] }] }, 'contact').status, 'ok');
  assert.equal(item({ scopes: tenant(scope) }, 'contact').issues[0]!.code, 'contact:contact.base:readonly');
});

test('missing metadata and explicitly empty subscriptions are different, with confirmed issues taking precedence', () => {
  assert.ok(evaluatePermissions({}).every(row => row.status === 'unknown'));
  const scopes = tenant('im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly');
  for (const id of ['private', 'group']) {
    assert.equal(item({ scopes }, id).status, 'unknown');
    const row = item({ scopes, events: [] }, id);
    assert.equal(row.status, 'missing');
    assert.equal(row.issues[0]!.code, 'im.message.receive_v1');
    assert.equal(item({ scopes: [] }, id).status, 'missing');
  }
});

test('accepted alternative scopes cover the same API operations without granting unrelated capabilities', () => {
  const scopes = tenant('im:message', 'im:message.p2p_msg', 'im:message.group_msg', 'im:chat:readonly',
    'contact:contact:readonly_as_app', 'im:resource:upload');
  for (const row of evaluatePermissions({ scopes, events, ...callback })) assert.equal(row.status, 'ok', row.id);
  const legacy = { scopes: tenant('im:message.history:readonly', 'im:message.group_msg', 'im:message:send') };
  assert.equal(item(legacy, 'context').status, 'ok');
  assert.equal(item(legacy, 'quote').status, 'missing');
  assert.equal(item(legacy, 'send').status, 'ok');
  assert.equal(item(legacy, 'cardUpdate').status, 'missing');
  assert.equal(item({ scopes: tenant('im:message:update') }, 'cardUpdate').status, 'ok');
});

test('reading quotes, group history, and file transfer have distinct scope combinations', () => {
  const read = { scopes: tenant('im:message:readonly') };
  assert.equal(item(read, 'quote').status, 'ok');
  assert.equal(item(read, 'context').issues[0]!.code, 'im:message.group_msg');
  assert.equal(item(read, 'attachments').issues[0]!.code, 'im:resource');
  assert.equal(item({ scopes: tenant('im:resource') }, 'attachments').issues[0]!.code, 'im:message:readonly');
});

test('group changes require all four events independently of manual group sync', () => {
  const scopes = tenant('im:chat:read', 'im:chat.members:bot_access');
  const input = { scopes, events: ['im.message.receive_v1'] };
  assert.equal(item(input, 'groupSync').status, 'ok');
  assert.deepEqual(item(input, 'groupEvents').issues.map(issue => issue.code).sort(), events.slice(1).sort());
  assert.equal(item({ scopes: tenant('im:chat:read'), events }, 'groupEvents').issues[0]!.code, 'im:chat.members:bot_access');
});

test('card interaction requires the callback and long connection even when message updates work', () => {
  const input = { scopes: tenant('im:message:send_as_bot'), events: ['card.action.trigger'] };
  assert.equal(item(input, 'cardUpdate').status, 'ok');
  assert.equal(item(input, 'cardAction').status, 'unknown');
  assert.equal(item({ ...callback, callbacks: [] }, 'cardAction').issues[0]!.code, 'card.action.trigger');
  assert.equal(item({ ...callback, callbackMode: 'webhook' }, 'cardAction').status, 'missing');
  assert.equal(item({ callbacks: callback.callbacks }, 'cardAction').status, 'unknown');
});
