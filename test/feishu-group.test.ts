import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';
import { FeishuClient, isAllowedCommand, parseMessageEvent, quotedMessageText } from '../src/feishu.js';
import type { FeishuOptions, GroupEvent, InboundMessage } from '../src/types.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const mention = (id = 'ou_bot', key = '@_user_1', name = '产品经理') => ({ key, id: { open_id: id }, name });
const groupEvent = (text = '@_user_1 请分析需求', mentions = [mention()]) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_actor' }, name: '张三' },
  message: { message_id: 'om_group', chat_id: 'oc_group', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text }), mentions },
});

function harness(options: Partial<FeishuOptions> = {}, identity: unknown = { code: 0, bot: { open_id: 'ou_bot' } }) {
  let dispatcher: Lark.EventDispatcher;
  const messages: InboundMessage[] = [];
  const logs: string[] = [];
  const requests: unknown[] = [];
  const responses: unknown[] = [];
  const groupRequest = async (payload: unknown) => { requests.push(payload); return responses.shift(); };
  let downloads = 0;
  let quoteReads = 0;
  let quoted: unknown = { code: 0, data: { items: [] } };
  const client = new FeishuClient({
    appId: 'cli_1234567890abcdef', appSecret: 'test-secret', attachmentDir: os.tmpdir(),
    onMessage: async message => { messages.push(message); },
    allowGroup: chatId => chatId === 'oc_group',
    allowAttachments: actorId => actorId === 'ou_actor',
    onStatus: () => {}, log: (_level, message) => { logs.push(message); },
    ...options,
  }, {
    api: {
      request: async (payload: unknown) => {
        requests.push(payload);
        if (identity instanceof Error) throw identity;
        return identity;
      },
      im: { v1: {
        chat: { list: groupRequest },
        message: {
          list: groupRequest,
          get: async (payload: unknown) => { quoteReads++; requests.push(payload); return quoted; },
          create: async () => ({ code: 0, data: { message_id: 'om_error' } }),
        },
        messageResource: { get: async () => {
          downloads++;
          return { headers: { 'content-type': 'image/png' }, getReadableStream: () => Readable.from([Buffer.from('picture')]) };
        } },
      } },
    } as unknown as Lark.Client,
    ws: { start: async input => { dispatcher = input.eventDispatcher; }, close: () => {} },
  });
  return {
    client, messages, logs, requests, responses,
    get downloads() { return downloads; }, get quoteReads() { return quoteReads; },
    setQuote: (value: unknown) => { quoted = value; },
    async event(value: unknown, type = 'im.message.receive_v1', header = {}) {
      await dispatcher.invoke({ schema: '2.0', header: { event_type: type, ...header }, event: value }, { needCheck: false });
      await tick();
    },
  };
}

test('group @ routing matches the bot open_id rather than display text or names', () => {
  const correct = parseMessageEvent(groupEvent(), { botOpenId: 'ou_bot' });
  assert.equal(correct?.message.text, '请分析需求');
  assert.equal(correct?.message.chatType, 'group');
  assert.equal(correct?.message.senderName, '张三');
  assert.equal(parseMessageEvent(groupEvent('@产品经理 请分析需求', []), { botOpenId: 'ou_bot' }), undefined);
  assert.equal(parseMessageEvent(groupEvent(undefined, [mention('ou_other')]), { botOpenId: 'ou_bot' }), undefined);
  assert.equal(parseMessageEvent(groupEvent(undefined, [mention('all')]), { botOpenId: 'ou_bot' }), undefined);
  assert.equal(parseMessageEvent(groupEvent()), undefined);
});

test('bare group mentions survive parsing for acknowledgement and authorization', () => {
  const options = { botOpenId: 'ou_bot' };
  for (const text of ['@_user_1', ' @_user_1 \n', '@_user_1 @_user_10']) {
    const event = groupEvent(text, [mention(), mention('ou_other', '@_user_10', '另一个机器人')]);
    const parsed = parseMessageEvent(event, options);
    assert.equal(parsed?.message.mentionOnly, true);
    assert.equal(parsed?.message.text, '');
  }
  assert.equal(parseMessageEvent(groupEvent('@产品经理', []), options), undefined);
  assert.equal(parseMessageEvent(groupEvent('@_user_1', [mention('ou_other')]), options), undefined);
  assert.equal(parseMessageEvent(groupEvent('@_user_1 你好'), options)?.message.mentionOnly, undefined);
  const bot = groupEvent('@_user_1'); bot.sender.sender_type = 'app';
  assert.equal(parseMessageEvent(bot, options), undefined);
});

test('bare rich-text mentions are pings but attachments and text still reach the agent', () => {
  const event = groupEvent('', [mention(), mention('ou_other', '@_user_2', '另一个机器人')]);
  event.message.message_type = 'post';
  const content = [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'at', user_id: 'ou_other' }]] as Record<string, string>[][];
  event.message.content = JSON.stringify({ zh_cn: { title: '', content } });
  assert.equal(parseMessageEvent(event, { botOpenId: 'ou_bot' })?.message.mentionOnly, true);
  content[0]!.push({ tag: 'img', image_key: 'img_test' });
  event.message.content = JSON.stringify({ zh_cn: { title: '', content } });
  const image = parseMessageEvent(event, { botOpenId: 'ou_bot' });
  assert.equal(image?.message.mentionOnly, undefined);
  assert.equal(image?.attachments?.length, 1);
  content[0]!.pop(); content[0]!.push({ tag: 'text', text: '你好' });
  event.message.content = JSON.stringify({ zh_cn: { title: '', content } });
  assert.equal(parseMessageEvent(event, { botOpenId: 'ou_bot' })?.message.mentionOnly, undefined);
});

test('bare mentions in an unknown group reach the authorization handler', async t => {
  const h = harness({ allowGroup: () => false }); t.after(() => h.client.close());
  await h.client.start();
  await h.event(groupEvent('@_user_1'));
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.mentionOnly, true);
});

test('mention replacement keeps other recipients and avoids overlapping mention keys', () => {
  const event = groupEvent('@_user_1 请参考 @_user_10 的意见', [mention(), mention('ou_other', '@_user_10', '开发')]);
  assert.equal(parseMessageEvent(event, { botOpenId: 'ou_bot' })?.message.text, '请参考 @开发 的意见');
  assert.equal(parseMessageEvent(event, { botOpenId: 'ou_test' }), undefined);
});

test('enabled groups ignore plain messages and mentions of other users', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  await h.event(groupEvent('我们先讨论一下需求', []));
  await h.event(groupEvent('@_user_1 开发一下', [mention('ou_developer', '@_user_1', '开发')]));
  assert.equal(h.messages.length, 0);
  await h.event(groupEvent());
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.text, '请分析需求');
  assert.deepEqual(h.requests, [{ url: '/open-apis/bot/v3/info', method: 'GET' }]);
});

test('unknown groups only surface explicit mentions for authorization', async t => {
  const h = harness({ allowGroup: () => false }); t.after(() => h.client.close());
  await h.client.start();
  await h.event(groupEvent('普通讨论', []));
  await h.event(groupEvent());
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.chatId, 'oc_group');
});

test('group messages without an explicit bot mention are dropped before reading their body', () => {
  for (const mentions of [[], [mention('ou_other')], [mention('all')]]) {
    const event = groupEvent('无关讨论', mentions);
    let reads = 0;
    Object.defineProperty(event.message, 'content', { get() { reads++; return '{}'; } });
    assert.equal(parseMessageEvent(event, { botOpenId: 'ou_bot' }), undefined);
    assert.equal(reads, 0);
  }
});

test('bot messages never trigger work, even when mentioning this bot', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const event = groupEvent(); event.sender.sender_type = 'app';
  await h.event(event);
  assert.equal(h.messages.length, 0);
});

test('identity lookup failures stop group handling without disabling private conversations', async t => {
  const h = harness({}, new Error('request denied')); t.after(() => h.client.close());
  await h.client.start();
  await h.event(groupEvent());
  await h.event(groupEvent('背景', []));
  const direct = groupEvent('你好', []); direct.message.chat_type = 'p2p';
  await h.event(direct);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.text, '你好');
  assert.equal(h.requests.length, 1, 'do not retry the identity endpoint on every message');
  assert.ok(h.logs.some(line => line.includes('群聊暂不响应')));
});

test('post messages preserve text, links, other mentions and targeted image attachments', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'feishu-group-post-'));
  const h = harness({ attachmentDir: directory });
  t.after(async () => { await h.client.close(); await rm(directory, { recursive: true, force: true }); });
  await h.client.start();
  const event = groupEvent('', [mention(), mention('ou_dev', '@_user_2', '开发')]);
  event.message.message_type = 'post';
  event.message.content = JSON.stringify({ zh_cn: { title: '界面需求', content: [[
    { tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: ' 看看 ' },
    { tag: 'at', user_id: '@_user_2' }, { tag: 'a', text: '原型', href: 'https://example.test/mockup' },
    { tag: 'img', image_key: 'img_demo' },
  ]] } });
  await h.event(event);
  for (let count = 0; count < 100 && !h.messages.length; count++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.downloads, 1);
  assert.equal(h.messages[0]?.images?.length, 1);
  assert.equal(path.dirname(path.dirname(h.messages[0]!.images![0]!)), directory);
  assert.equal(h.messages[0]?.text, '界面需求\n 看看 @开发原型 (https://example.test/mockup)');
});

test('unmentioned posts are dropped without downloading attachments or fetching quotes', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const event = { ...groupEvent('', []), message: { ...groupEvent('', []).message, parent_id: 'om_quote', message_type: 'post', content: JSON.stringify({ title: '讨论', content: [[{ tag: 'img', image_key: 'img_demo' }]] }) } };
  await h.event(event);
  assert.equal(h.messages.length, 0);
  assert.equal(h.downloads, 0);
  assert.equal(h.quoteReads, 0);
});

test('group image and file downloads require actor and group authorization', async t => {
  for (const opts of [{ allowAttachments: () => false }, { allowGroup: () => false }]) {
    const h = harness(opts); t.after(() => h.client.close());
    await h.client.start();
    for (const type of ['image', 'file']) {
      const event = groupEvent();
      event.message.message_type = type;
      event.message.content = JSON.stringify(type === 'image' ? { image_key: 'img_secret' } : { file_key: 'file_secret', file_name: 'data.csv' });
      await h.event(event);
    }
    assert.equal(h.downloads, 0);
    assert.equal(h.messages.length, 2, 'authorization requests still reach the bridge');
  }
});

test('quoted text is imported only from the same conversation with both permissions', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const event = { ...groupEvent(), message: { ...groupEvent().message, parent_id: 'om_quote' } };
  h.setQuote({ code: 0, data: { items: [{ message_id: 'om_quote', chat_id: 'oc_group', msg_type: 'text', body: { content: JSON.stringify({ text: '已经确认的需求' }) } }] } });
  await h.event(event);
  assert.equal(h.messages[0]?.replyTo, 'om_quote');
  assert.equal(h.messages[0]?.quotedText, '已经确认的需求');
  h.setQuote({ code: 0, data: { items: [{ message_id: 'om_quote', chat_id: 'oc_private', msg_type: 'text', body: { content: JSON.stringify({ text: '私人数据' }) } }] } });
  await h.event(event);
  assert.equal(h.messages[1]?.quotedText, undefined);
  h.setQuote({ code: 0, data: { items: [{ message_id: 'om_quote', msg_type: 'text', body: { content: JSON.stringify({ text: '未知来源' }) } }] } });
  await h.event(event);
  assert.equal(h.messages[2]?.quotedText, undefined);
  const denied = harness({ allowAttachments: () => false }); t.after(() => denied.client.close());
  await denied.client.start(); await denied.event(event);
  assert.equal(denied.quoteReads, 0);
});

test('card quotes extract bounded displayed text and never action values', () => {
  const raw = JSON.stringify({ header: { title: { tag: 'plain_text', content: '产品方案' } }, elements: [
    { tag: 'markdown', content: '增加短信登录' },
    { tag: 'action', actions: [{ tag: 'button', text: { content: '执行' }, value: { command: '/stop secret' } }] },
  ] });
  assert.equal(quotedMessageText('interactive', raw), '产品方案\n增加短信登录');
  assert.equal(quotedMessageText('interactive', JSON.stringify({ body: { elements: [{ tag: 'markdown', content: 'x'.repeat(20_000) }] } }))?.length, 12_000);
  assert.equal(quotedMessageText('post', JSON.stringify({ zh_cn: { title: '需求', content: [[{ tag: 'text', text: '要点' }]] } })), '需求\n要点');
  assert.equal(quotedMessageText('file', JSON.stringify({ file_key: 'private-key' })), undefined);
  assert.equal(quotedMessageText('interactive', '{bad'), undefined);
});

test('group access commands require real messages and are no longer accepted on cards', async t => {
  const h = harness({ allowGroup: () => false }); t.after(() => h.client.close());
  await h.client.start();
  for (const command of ['/enable', '/disable']) await h.event(groupEvent('@_user_1 ' + command));
  assert.deepEqual(h.messages.map(m => m.text), ['/enable', '/disable']);
  for (const command of ['/enable', '/enable 0', '/disable', '/skip 1']) assert.equal(isAllowedCommand(command), false);
});

test('group lifecycle events include SDK header metadata and never trigger chat', async t => {
  const events: GroupEvent[] = [];
  const h = harness({ allowGroup: () => false, onGroupEvent: event => { events.push(event); } });
  t.after(() => h.client.close());
  await h.client.start();
  const chat_id = 'oc_team';
  await h.event({ chat_id, name: ' 研发群 ' }, 'im.chat.member.bot.added_v1', { create_time: '1758710000000', event_id: 'evt1' });
  await h.event({ chat_id, after_change: { name: '团队', avatar: 'default-avatar-key' } }, 'im.chat.updated_v1');
  await h.event({ chat_id }, 'im.chat.member.bot.deleted_v1');
  await h.event({ chat_id }, 'im.chat.disbanded_v1');
  await h.event({ chat_id: 'ou_user' }, 'im.chat.disbanded_v1');
  await h.event({ chat_id }, 'im.chat.member.bot.deleted_v1', { app_id: 'cli_other' });
  assert.deepEqual(events, [
    { kind: 'added', chatId: chat_id, name: '研发群', at: 1758710000000, eventId: 'evt1' },
    { kind: 'updated', chatId: chat_id, name: '团队' },
    { kind: 'removed', chatId: chat_id }, { kind: 'disbanded', chatId: chat_id },
  ]);
  assert.deepEqual(h.messages, []);
});

test('group snapshots read all pages, collapse duplicates and distinguish dissolved groups', async () => {
  const h = harness();
  h.responses.push(
    { code: 0, data: { has_more: true, page_token: 'next', items: [{ chat_id: 'oc_a' }, { chat_id: 'oc_dm', chat_mode: 'p2p' }] } },
    { code: 0, data: { has_more: false, items: [
      { chat_id: 'oc_a', chat_mode: 'topic', name: '讨论', avatar: 'https://example.test/pic' },
      { chat_id: 'oc_b', chat_status: 'dissolved' }, { chat_id: 'oc_c', chat_status: 'dissolved_save' },
    ] } },
  );
  assert.deepEqual(await h.client.listGroups(), [
    { chatId: 'oc_a', name: '讨论', avatar: 'https://example.test/pic' },
    { chatId: 'oc_b', dissolved: true }, { chatId: 'oc_c', dissolved: true },
  ]);
  assert.deepEqual(h.requests, [{ params: { page_size: 100 } }, { params: { page_size: 100, page_token: 'next' } }]);
  h.responses.push({ code: 0, data: { has_more: false, items: [] } });
  assert.deepEqual(await h.client.listGroups(), []);
});

test('incomplete group pages do not report a removal', async () => {
  const page = { code: 0, data: { items: [{ chat_id: 'oc_team' }], has_more: true, page_token: 'again' } };
  for (const bad of [page, { code: 99991672 }, { code: 0, data: {} },
    { code: 0, data: { items: [], has_more: true } }, { code: 0, data: { items: [{}], has_more: false } }]) {
    const h = harness();
    h.responses.push(page, bad);
    await assert.rejects(h.client.listGroups());
    assert.equal(h.requests.length, 2);
  }
});

test('explicit mentions fetch quoted discussions and previous bot replies on demand', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const discussion = groupEvent('普通讨论', []);
  await h.event(discussion);
  const reply = groupEvent('@_user_1 分析这条消息');
  const ask = (id: string, parent_id: string) => h.event({
    ...reply, message: { ...reply.message, message_id: id, parent_id },
  });
  assert.equal(h.messages.length, 0);
  assert.equal(h.quoteReads, 0);
  h.setQuote({ code: 0, data: { items: [{
    message_id: discussion.message.message_id, chat_id: 'oc_group', msg_type: 'text',
    body: { content: JSON.stringify({ text: '编辑后的讨论' }) },
  }] } });
  await ask('om_first', discussion.message.message_id);
  assert.equal(h.messages[0]?.quotedText, '编辑后的讨论');
  const card = { message_id: 'om_card', chat_id: 'oc_group', msg_type: 'interactive',
    sender: { sender_type: 'app', id: 'ou_bot' },
    body: { content: JSON.stringify({ elements: [{ tag: 'markdown', content: '历史分析' }] }) } };
  h.setQuote({ code: 0, data: { items: [card] } });
  await ask('om_second', card.message_id);
  assert.equal(h.messages[1]?.quotedBot, true);
  assert.equal(h.messages[1]?.quotedText, '历史分析');
  h.setQuote({ code: 0, data: { items: [{ ...card, deleted: true }] } });
  await ask('om_third', card.message_id);
  assert.equal(h.messages[2]?.quoteUnavailable, true);
  assert.equal(h.messages[2]?.quotedText, undefined);
  assert.equal(h.quoteReads, 3);
});

const questionTime = Date.parse('2026-12-18T08:26:15.500Z');
const question: InboundMessage = {
  chatType: 'group', chatId: 'oc_group', id: 'om_question', actorId: 'ou_actor',
  text: '刚才说的那个问题呢？', at: new Date(questionTime).toISOString(),
};
const previous = (id: string, age: number, text = id) => ({
  message_id: id, chat_id: 'oc_group', msg_type: 'text', create_time: String(questionTime - age),
  body: { content: JSON.stringify({ text }) },
});

test('on-demand context is limited to recent text in the original group, ordered and deduplicated', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const count = h.requests.length;
  h.responses.push({ code: 0, data: { has_more: true, items: [
    previous('om_question', 100), previous('om_newer', -1), previous('om_equal', 0), previous('om_expired', 600001),
    { ...previous('om_other', 300), chat_id: 'oc_other' }, { ...previous('om_gone', 500), deleted: true },
    { ...previous('om_attachment', 400), msg_type: 'file' }, { ...previous('om_card', 300), msg_type: 'interactive' },
    { ...previous('om_first', 600000), sender: { sender_name: '李四' } },
    { ...previous('om_last', 1), chat_id: undefined, msg_type: 'post', body: {content: JSON.stringify({
      content: [[{ tag: 'text', text: '正文' }, { tag: 'img', image_key: 'private' }]],
    })} },
    previous('om_middle', 3000), previous('om_middle', 3000),
  ] } });
  const result = JSON.parse(await h.client.groupContext(question));
  assert.equal(result[0].sender, '李四');
  assert.deepEqual(result.map((r: { text: string }) => r.text), ['om_first', 'om_middle', '正文']);
  assert.equal(h.downloads, 0);
  assert.deepEqual(h.requests.slice(count), [{ params: {
    container_id_type: 'chat', container_id: 'oc_group', sort_type: 'ByCreateTimeDesc', page_size: 20, with_sender_name: true,
    start_time: String(Math.floor(questionTime / 1000) - 600), end_time: String(Math.ceil(questionTime / 1000)),
  } }]);
});

test('topic context uses the event thread and omits the already quoted message', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  const event = groupEvent();
  const count = h.requests.length;
  await h.event({ ...event, message: { ...event.message, thread_id: 'omt_discussion', create_time: String(questionTime) } });
  assert.equal(h.requests.length, count);
  assert.equal(h.messages[0]?.inThread, true);
  h.responses.push({ code: 0, data: { items: [
    { ...previous('om_wrong', 100), thread_id: 'omt_other' }, previous('om_expired', 600001),
    { ...previous('om_quote', 1000), thread_id: 'omt_discussion' },
    { ...previous('om_topic', 2000), thread_id: 'omt_discussion' },
  ] } });
  const result = JSON.parse(await h.client.groupContext({ ...h.messages[0]!, replyTo: 'om_quote' }));
  assert.deepEqual(result.map((r: { text: string }) => r.text), ['om_topic']);
  assert.deepEqual(h.requests.slice(count), [{ params: {
    container_id_type: 'thread', container_id: 'omt_discussion', sort_type: 'ByCreateTimeDesc', page_size: 20, with_sender_name: true,
  } }]);
});

test('a matching reply chain takes priority over unrelated messages in the chat', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  h.responses.push({ code: 0, data: { items: [
    previous('om_other', 20), { ...previous('om_quote', 1000), root_id: 'om_root' },
    previous('om_root', 5000), { ...previous('om_related', 2000), root_id: 'om_root' },
  ] } });
  const result = JSON.parse(await h.client.groupContext({ ...question, replyTo: 'om_quote' }));
  assert.deepEqual(result.map((r: { text: string }) => r.text), ['om_root', 'om_related']);
});

test('context bounds include serialization overhead, favor the latest text and never reuse earlier results', async t => {
  const h = harness(); t.after(() => h.client.close());
  await h.client.start();
  h.responses.push({ code: 0, data: { items: Array.from({length: 28}, (_, i) => previous('om_' + i, 100 - i)) } },
    { code: 0, data: { items: [previous('om_long', 100, '"\n'.repeat(7000) + '内容'), previous('om_last', 1)] } },
    { code: 0, data: { items: [] } });
  const first = JSON.parse(await h.client.groupContext(question));
  assert.equal(first.length, 20);
  assert.equal(first[0].text, 'om_8');
  const next = await h.client.groupContext(question);
  assert.ok(next.length <= 5000);
  assert.equal(JSON.parse(next).at(-1).text, 'om_last');
  assert.ok(JSON.parse(next)[0].text.length > 1000);
  assert.equal(await h.client.groupContext(question), '');
});

test('context rejects private chats and revoked access before and after a read, with opaque errors', async t => {
  let allowed = true;
  const h = harness({ allowGroup: () => allowed }); t.after(() => h.client.close());
  await h.client.start();
  const count = h.requests.length;
  await assert.rejects(h.client.groupContext({ ...question, chatType: 'p2p' }));
  await assert.rejects(h.client.groupContext({ ...question, localOnly: true }));
  await assert.rejects(h.client.groupContext({ ...question, actorId: 'ou_blocked' }));
  allowed = false;
  await assert.rejects(h.client.groupContext(question));
  assert.equal(h.requests.length, count);
  allowed = true;
  h.responses.push({ code: 99991672, msg: 'private detail' }, { code: 0, data: { items: [previous('om_body', 10)] } });
  await assert.rejects(h.client.groupContext(question), /^Error: 暂时无法获取群聊背景，请直接引用相关消息。$/);
  const pending = h.client.groupContext(question);
  allowed = false;
  await assert.rejects(pending, /无法获取群聊背景/);
});

test('sender fallback only accepts the current authorized group message and its exact human sender', async t => {
  let allowed = true;
  const h = harness({ allowGroup: () => allowed });
  t.after(() => h.client.close());
  await h.client.start();
  const sender = { id: 'ou_actor', id_type: 'open_id', sender_type: 'user', sender_name: ' 张三 ' };
  const item = { message_id: question.id, chat_id: question.chatId, sender };
  const setItem = (value: unknown) => h.setQuote({ code: 0, data: { items: [value] } });
  setItem(item);
  assert.equal(await h.client.groupSenderName({ ...question, replyTo: 'om_quoted' }), '张三');
  assert.deepEqual(h.requests.at(-1), { path: { message_id: question.id }, params: { user_id_type: 'open_id', with_sender_name: true } });
  setItem({ ...item, sender: { ...sender, sender_name: ' ', sender_i18n_names: { zh_cn: '小张' } } });
  assert.equal(await h.client.groupSenderName(question), '小张');
  for (const wrong of [{ message_id: 'om_quoted' }, { chat_id: 'oc_other' }, { deleted: true },
    { sender: { ...sender, id: 'ou_other' } }, { sender: { ...sender, sender_type: 'app' } }]) {
    setItem({ ...item, ...wrong });
    assert.equal(await h.client.groupSenderName(question), undefined);
  }
  setItem(item);
  const count = h.requests.length;
  await h.client.groupSenderName({ ...question, chatType: 'p2p' });
  await h.client.groupSenderName({ ...question, localOnly: true });
  await h.client.groupSenderName({ ...question, actorId: 'ou_blocked' });
  assert.equal(h.requests.length, count);
  const pending = h.client.groupSenderName(question);
  allowed = false;
  assert.equal(await pending, undefined);
  assert.equal(await h.client.groupSenderName(question), undefined);
  assert.equal(h.requests.length, count + 1);
});
