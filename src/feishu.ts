import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as Lark from '@larksuiteoapi/node-sdk';
import type { PermissionInput } from './feishu-permissions.js';
import type { ConnectionStatus, FeishuOptions, FeishuSendOptions, FeishuTransport, GroupEvent, GroupInfo, InboundMessage, MessageCard } from './types.js';

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
const MAX_QUOTED_TEXT = 12_000;
const MAX_POST_ATTACHMENTS = 8;
const COMMAND_NAMES = new Set(['help', 'project', 'session', 'sessions', 'new', 'stop', 'model', 'effort', 'approve', 'reject', 'deny', 'answer', 'status', 'usage', 'notification', 'recent', 'resume', 'tasks', 'task', 'return', 'result', 'choice', 'more']);
const MULTI_MENTION_COMMANDS = new Set(['new', 'status', 'stop', 'session']);
const MENU_COMMANDS: Record<string, string> = {
  'codex.workbench': '/help', 'codex.project': '/project', 'codex.session': '/session',
  'codex.recent': '/recent', 'codex.tasks': '/tasks', 'codex.new': '/new', 'codex.stop': '/stop',
};
type Attachment = { type: 'image' | 'file'; key: string; name?: string };
type NormalizedMessage = { message: InboundMessage; attachment?: Attachment; attachments?: Attachment[] };
type MessageParsingOptions = { botOpenId?: string };
type Dependencies = {
  api?: Lark.Client;
  ws?: Pick<Lark.WSClient, 'start' | 'close'>;
  retryDelay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

// Generated SDK methods do not forward a signal; retain per-call options across token lookup.
const outboundContext = new AsyncLocalStorage<FeishuSendOptions>();

function assertMaySend(options?: FeishuSendOptions): void {
  options?.signal?.throwIfAborted();
  if (options?.canSend && !options.canSend()) throw new Error('消息发送已取消或授权已变化');
}

function boundedHttpClient(): Lark.HttpInstance {
  // Keep the SDK's response interceptors; axios.create() would discard them.
  return new Proxy(Lark.defaultHttpInstance, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver) as unknown;
      if (typeof property !== 'string' || typeof method !== 'function' || !['request', 'get', 'delete', 'head', 'options', 'post', 'put', 'patch'].includes(property)) return method;
      return (...args: unknown[]) => {
        const publication = outboundContext.getStore();
        assertMaySend(publication);
        const optionsIndex = property === 'request' ? 0 : ['post', 'put', 'patch'].includes(property) ? 2 : 1;
        args[optionsIndex] = { ...(args[optionsIndex] as object | undefined), timeout: 20_000,
          ...(publication?.signal ? { signal: publication.signal } : {}) };
        return Reflect.apply(method, target, args);
      };
    },
  }) as unknown as Lark.HttpInstance;
}

export class FeishuCredentialVerificationError extends Error {
  constructor(message: string, readonly invalid: boolean) { super(message); }
}

export async function verifyFeishuCredentials(appId: string, appSecret: string): Promise<void> {
  const logger: Lark.Logger = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} };
  const client = new Lark.Client({ appId, appSecret, logger, loggerLevel: Lark.LoggerLevel.warn, httpInstance: boundedHttpClient() });
  let result: Awaited<ReturnType<typeof client.auth.v3.tenantAccessToken.internal>>;
  try {
    result = await client.auth.v3.tenantAccessToken.internal({ data: { app_id: appId, app_secret: appSecret } });
  } catch (error) {
    const code = /\bcode:\s*(\d{4,8})\b/i.exec(formatSdkLog([error], appSecret))?.[1];
    if (code) throw new FeishuCredentialVerificationError(`飞书未接受这组应用凭据（代码 ${code}），请检查 App ID 和 App Secret。`, true);
    throw new FeishuCredentialVerificationError('暂时无法向飞书验证应用凭据，请检查网络后重试。', false);
  }
  const token = result.data?.tenant_access_token || (result as typeof result & { tenant_access_token?: string }).tenant_access_token;
  if (result.code !== 0 || !token) {
    throw new FeishuCredentialVerificationError(`飞书未接受这组应用凭据${typeof result.code === 'number' ? `（代码 ${result.code}）` : ''}，请检查 App ID 和 App Secret。`, true);
  }
}

function redactLogText(value: string, appSecret: string): string {
  let text = appSecret ? value.split(appSecret).join('[redacted]') : value;
  text = text.replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]');
  text = text.replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[redacted]');
  return text.replace(/(\b(?:app_?secret|client_?secret|(?:(?:tenant|app|user)_?)?(?:(?:access|refresh)_?)?token|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\]}]+)/gi, '$1[redacted]');
}

export function formatSdkLog(args: unknown[], appSecret: string): string {
  const seen = new Set<object>();
  const parts: string[] = [];
  let remaining = 64;
  const visit = (value: unknown, depth: number): void => {
    if (remaining-- <= 0 || depth > 6) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      parts.push(redactLogText(String(value), appSecret).slice(0, 400));
      return;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    // SDK Axios errors may include request/config/response objects. Only inspect
    // these scalar diagnostics; never stringify headers, tokens, or request data.
    for (const name of ['code', 'msg', 'message']) {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      const field: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined;
      if (typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean') {
        parts.push(`${name}: ${redactLogText(String(field), appSecret).slice(0, 400)}`);
      }
    }
  };
  visit(args, 0);
  return parts.join(' ').slice(0, 1200) || '[SDK detail omitted]';
}

export function parseMessageEvent(input: unknown, options: MessageParsingOptions = {}): NormalizedMessage | undefined {
  const event = input as Partial<Lark.RawMessageEvent> | undefined;
  if (!event?.message || !['p2p', 'group'].includes(event.message.chat_type) || event.sender?.sender_type !== 'user') return;
  const actorId = event.sender.sender_id?.open_id;
  const message = event.message;
  if (!actorId || !message.message_id || !message.chat_id) return;
  const isGroup = message.chat_type === 'group';
  // Group delivery must never turn into reply-all when bot identity is unavailable.
  if (isGroup && (!options.botOpenId || !message.mentions?.some(mention => mention.id?.open_id === options.botOpenId))) return;
  let content: Record<string, unknown>;
  try { content = JSON.parse(message.content) as Record<string, unknown>; } catch { return; }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return;
  const base: InboundMessage = { id: message.message_id, chatId: message.chat_id, actorId, text: '', chatType: message.chat_type };
  if (isGroup && message.thread_id) {
    base.inThread = true;
    base.feishuThreadId = message.thread_id;
  }
  if (message.parent_id) base.replyTo = message.parent_id;
  const senderName = (event.sender as typeof event.sender & { name?: unknown }).name;
  if (typeof senderName === 'string' && senderName.trim()) base.senderName = senderName.trim().slice(0, 100);
  const timestamp = Number(message.create_time);
  if (Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e15) base.at = new Date(timestamp).toISOString();
  if (message.message_type === 'text' && typeof content.text === 'string') {
    let body = content.text;
    for (const mention of [...(message.mentions ?? [])].sort((a, b) => b.key.length - a.key.length)) {
      if (mention.key) body = body.split(mention.key).join('');
    }
    if (isGroup && !body.trim()) return { message: { ...base, mentionOnly: true } };
    base.text = (isGroup ? groupCommandAfterMentions(content.text, message.mentions) : undefined)
      ?? replaceMentionKeys(content.text, message.mentions, options.botOpenId).trim();
    return base.text ? { message: base } : undefined;
  }
  if (message.message_type === 'post') {
    const post = normalizePost(content);
    if (!post) return;
    const attachments: Attachment[] = [];
    let hasContent = Boolean(stringField(post.title).trim());
    const rows = Array.isArray(post.content) ? post.content : [];
    const lines = rows.filter(Array.isArray).map(row => row.map((raw: unknown) => {
      const node = record(raw);
      if (!node) return '';
      if (node.tag === 'text' || node.tag === 'md') {
        const text = replaceMentionKeys(stringField(node.text), message.mentions, options.botOpenId);
        if (text.trim()) hasContent = true;
        return stringField(node.text);
      }
      if (node.tag === 'a') {
        if (stringField(node.text).trim() || stringField(node.href).trim()) hasContent = true;
        return `${stringField(node.text)}${typeof node.href === 'string' ? ` (${node.href})` : ''}`;
      }
      if (node.tag === 'at') {
        const id = stringField(node.user_id);
        const mention = message.mentions?.find(item => item.key === id || item.id?.open_id === id);
        if (options.botOpenId && (id === options.botOpenId || mention?.id?.open_id === options.botOpenId)) return '';
        return `@${mention?.name || stringField(node.user_name) || id}`;
      }
      const attachment = messageAttachment(stringField(node.tag), node);
      if (attachment) attachments.push(attachment);
      return '';
    }).join(''));
    if (isGroup && !hasContent && !attachments.length) return { message: { ...base, mentionOnly: true } };
    base.text = replaceMentionKeys([stringField(post.title), ...lines].filter(Boolean).join('\n'), message.mentions, options.botOpenId).trim();
    if (!base.text && attachments.length) base.text = '请查看附件';
    if (!base.text) return;
    return { message: base, attachments: attachments.slice(0, MAX_POST_ATTACHMENTS) };
  }
  if (message.message_type === 'image' && typeof content.image_key === 'string' && content.image_key.trim()) {
    base.text = '请查看这张图片';
    return { message: base, attachment: { type: 'image', key: content.image_key } };
  }
  if (message.message_type === 'file' && typeof content.file_key === 'string' && content.file_key.trim()) {
    const name = typeof content.file_name === 'string' ? content.file_name : 'attachment';
    base.text = `请查看附件：${safeFilename(name)}`;
    return { message: base, attachment: { type: 'file', key: content.file_key, name } };
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringField(value: unknown): string { return typeof value === 'string' ? value : ''; }

function messageAttachment(type: string, node: Record<string, unknown>): Attachment | undefined {
  if ((type === 'img' || type === 'image') && stringField(node.image_key).trim()) {
    return { type: 'image', key: stringField(node.image_key) };
  }
  if (type === 'file' && stringField(node.file_key).trim()) {
    return { type: 'file', key: stringField(node.file_key), name: stringField(node.file_name) || 'attachment' };
  }
}

function normalizeGroupInfo(chatId: string, fields?: { name?: string; avatar?: string }): GroupInfo {
  const name = stringField(fields?.name).trim().slice(0, 100);
  // An update event can carry an avatar key instead of the URL provided by chat.get/list.
  const avatar = stringField(fields?.avatar);
  return { chatId, ...(name && { name }), ...(avatar.startsWith('https://') && { avatar }) };
}

function normalizePost(content: Record<string, unknown>): Record<string, unknown> | undefined {
  if (Array.isArray(content.content)) return content;
  return record(content.zh_cn) ?? record(content.en_us) ?? Object.values(content).map(record).find(value => Array.isArray(value?.content));
}

function replaceMentionKeys(text: string, mentions: Lark.RawMessageEvent['message']['mentions'], botOpenId?: string): string {
  // Replace longer keys first: @_user_1 must not corrupt @_user_10.
  for (const mention of [...(mentions ?? [])].sort((a, b) => b.key.length - a.key.length)) {
    if (!mention.key) continue;
    const label = botOpenId && mention.id?.open_id === botOpenId ? '' : `@${mention.name || mention.id?.open_id || '用户'}`;
    text = text.split(mention.key).join(label);
  }
  return text;
}

function groupCommandAfterMentions(text: string, mentions: Lark.RawMessageEvent['message']['mentions']): string | undefined {
  let remainder = text.trim();
  const keys = (mentions ?? []).map(mention => mention.key).filter(Boolean).sort((a, b) => b.length - a.length);
  let removed = 0;
  while (true) {
    const key = keys.find(value => remainder.startsWith(value) && /^\s/.test(remainder.slice(value.length, value.length + 1)));
    if (!key) break;
    remainder = remainder.slice(key.length).trimStart();
    removed++;
  }
  const command = /^\/([a-z]+)$/i.exec(remainder)?.[1]?.toLowerCase();
  return removed > 0 && command && MULTI_MENTION_COMMANDS.has(command) ? `/${command}` : undefined;
}

type MessageMention = { key: string; id: string; name: string };

function senderLabel(sender?: { sender_type?: string; sender_name?: string; sender_i18n_names?: { zh_cn?: string } }): string {
  return (sender?.sender_name?.trim() || sender?.sender_i18n_names?.zh_cn?.trim())?.slice(0, 80)
    || (sender?.sender_type === 'app' ? '机器人' : '群成员');
}

export function quotedMessageText(type: string, rawContent: string, mentions?: MessageMention[], attachments?: Attachment[]): string | undefined {
  let content: Record<string, unknown> | undefined;
  try { content = record(JSON.parse(rawContent)); } catch { return; }
  if (!content) return;
  const mention = (key: string, fallback?: string) => {
    const name = mentions?.find(item => key && (item.key === key || item.id === key))?.name?.trim() || fallback?.trim();
    return '@' + (name?.slice(0, 80) || '用户');
  };
  const display = (text: string) => (mentions ? text.replace(/@_user_\d+/g, key => mention(key)) : text)
    .trim().slice(0, MAX_QUOTED_TEXT) || undefined;
  if (type === 'text') return display(stringField(content.text));
  // Only an explicit group quote supplies a collector. Never import resources from history or cards.
  const collect = (tag: string, node: Record<string, unknown>) => {
    if (!attachments) return;
    const item = messageAttachment(tag, node);
    if (!item) return;
    attachments.push(item);
    return item.type === 'image' ? '[图片]' : '[文件：' + safeFilename(item.name ?? 'attachment') + ']';
  };
  if (type === 'image' || type === 'file') return collect(type, content);
  if (type !== 'post' && type !== 'interactive') return;
  const parts: string[] = [];
  let budget = 400;
  const visit = (value: unknown, depth = 0): void => {
    if (budget-- <= 0 || depth > 10) return;
    if (typeof value === 'string') { parts.push(value); return; }
    if (Array.isArray(value)) { for (const node of value) visit(node, depth + 1); return; }
    const node = record(value);
    if (!node || node.tag === 'action' || node.tag === 'button') return;
    const tag = stringField(node.tag);
    if (tag === 'img' || tag === 'image' || tag === 'file') {
      const label = type === 'post' && collect(tag, node);
      if (label) parts.push(label);
      return;
    }
    if (tag === 'at' && mentions) {
      parts.push(mention(stringField(node.user_id), stringField(node.user_name)));
      return;
    }
    // Read display text only, never card action values or unrelated metadata.
    for (const key of ['title', 'header', 'body', 'elements', 'fields', 'text', 'content']) {
      if (node[key] !== undefined) visit(node[key], depth + 1);
    }
  };
  visit(type === 'post' ? normalizePost(content) : content);
  return display(parts.join('\n'));
}

export function safeFilename(name: string): string {
  const basename = name.replace(/\\/g, '/').split('/').pop() ?? '';
  const clean = basename.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(-100);
  if (!clean || /^\.+$/.test(clean)) return 'attachment';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) ? `_${clean}` : clean;
}

export function splitText(text: string, maxBytes = 12000): string[] {
  if (maxBytes < 4) throw new Error('Message byte limit must be at least 4');
  const result: string[] = [];
  let part = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) { result.push(part); part = ''; bytes = 0; }
    part += char;
    bytes += size;
  }
  if (part) result.push(part);
  return result;
}

export function renderMarkdown(text: string): string {
  // Feishu card markdown has no GFM table support. Preserve cells and links as rows.
  const lines = text.split('\n');
  const rendered: string[] = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s*```/.test(line)) inFence = !inFence;
    const next = lines[index + 1];
    if (!inFence && line.includes('|') && next && /^\s*\|?\s*:?-{3,}:?\s*\|[\s|:\-]*$/.test(next)) {
      const headers = tableCells(line);
      index++;
      while (index + 1 < lines.length && lines[index + 1]!.trim().startsWith('|')) {
        const cells = tableCells(lines[++index]!);
        rendered.push(cells.map((cell, column) => `${headers[column] ?? ''}：${cell}`).join('\n'), '');
      }
    } else rendered.push(line);
  }
  return rendered.join('\n');
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
}

export function isAllowedCommand(command: unknown): command is string {
  if (typeof command !== 'string' || command.length > 4096 || /[\r\n\x00]/.test(command)) return false;
  const match = /^\/([a-z]+)(?:\s|$)/.exec(command);
  return !!match && COMMAND_NAMES.has(match[1]!);
}

export function actionSignature(secret: string, chatId: string, command: string): string {
  return createHmac('sha256', secret).update(`feishu-codex:v1\n${chatId}\n${command}`).digest('hex');
}

export function parseCardEvent(raw: Lark.RawCardActionEvent, secret: string): InboundMessage | undefined {
  if (!raw || typeof raw !== 'object') return;
  const event = Lark.normalizeCardAction(raw);
  if (!event || !event.action.value || typeof event.action.value !== 'object') return;
  const value = event.action.value as Record<string, unknown>;
  if (!isAllowedCommand(value.command) || typeof value.signature !== 'string' || !/^[a-f0-9]{64}$/.test(value.signature)) return;
  const expected = actionSignature(secret, event.chatId, value.command);
  if (!timingSafeEqual(Buffer.from(value.signature), Buffer.from(expected))) return;
  const identity = raw.token || createHash('sha256').update(`${event.messageId}\n${event.operator.openId}\n${value.command}`).digest('hex');
  return {
    id: `card:${identity}`, chatId: event.chatId, actorId: event.operator.openId,
    text: value.command, actionMessageId: event.messageId,
  };
}

function withMention(text: string, mention: MessageCard['mention'], format: 'text' | 'md' | 'card') {
  if (!mention) return text;
  if (typeof mention.openId !== 'string' || !/^ou_[a-zA-Z0-9_-]{1,180}$/.test(mention.openId)) {
    throw new Error('提及对象的 open_id 无效');
  }
  const tag = format === 'card' ? `<at id=${mention.openId}></at>` : `<at user_id="${mention.openId}"></at>`;
  // Block Markdown must still start on its own line.
  const block = format !== 'text' && /^ *(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|`{3}|~{3}|\||-{3}|\*{3}\s)/.test(text);
  return tag + (block ? '\n' : ' ') + text;
}

export function renderCard(card: MessageCard, chatId: string, secret: string): object {
  const elements: object[] = [{ tag: 'markdown', content: withMention(renderMarkdown(card.text || ' '), card.mention, 'card') }];
  const buttons = (card.buttons ?? []).filter(button => isAllowedCommand(button.command)).map(button => ({
    tag: 'button', text: { tag: 'plain_text', content: button.label }, type: button.primary ? 'primary' : 'default',
    value: { command: button.command, signature: actionSignature(secret, chatId, button.command) },
  }));
  const switchButton = card.sessionTitle && buttons.find(button => button.value.command.startsWith('/return '));
  const actions = switchButton ? buttons.filter(button => button !== switchButton) : buttons;
  // At most five buttons per action row, as required by the Feishu card schema.
  for (let index = 0; index < actions.length; index += 5) {
    elements.push({ tag: 'action', actions: actions.slice(index, index + 5) });
  }
  if (switchButton) {
    elements.push({ tag: 'hr' }, {
      tag: 'div', text: { tag: 'plain_text', content: `💬 ${card.sessionTitle}`, lines: 1 }, extra: switchButton,
    });
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    ...(card.title && { header: { template: card.tone ?? 'blue', title: { tag: 'plain_text', content: card.title } } }),
    elements,
  };
}

export class FeishuClient implements FeishuTransport {
  private readonly api: Lark.Client;
  private readonly ws: Pick<Lark.WSClient, 'start' | 'close'>;
  private readonly logger: Lark.Logger;
  private active = false;
  private closed = false;
  private readonly cardChats = new Map<string, string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly reactionCleanups = new Set<() => Promise<void>>();
  private retryStop = new AbortController();
  private readonly retryDelay: NonNullable<Dependencies['retryDelay']>;
  private botOpenId?: string;
  private identityAttemptAt = 0;
  private identityPending?: Promise<void>;

  constructor(private readonly options: FeishuOptions, dependencies: Dependencies = {}) {
    this.retryDelay = dependencies.retryDelay ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
    this.logger = {
      error: (...args: unknown[]) => this.sdkLog('error', args),
      warn: (...args: unknown[]) => this.sdkLog('warn', args),
      info: () => {}, debug: () => {}, trace: () => {},
    };
    const config = { appId: options.appId, appSecret: options.appSecret, logger: this.logger, loggerLevel: Lark.LoggerLevel.warn, httpInstance: boundedHttpClient() };
    this.api = dependencies.api ?? new Lark.Client(config);
    this.ws = dependencies.ws ?? new Lark.WSClient({
      ...config, autoReconnect: true, handshakeTimeoutMs: 15000, wsConfig: { pingTimeout: 30 },
      onReady: () => this.setStatus('connected', '飞书长连接已建立'),
      onReconnected: () => this.setStatus('connected', '飞书长连接已恢复'),
      onReconnecting: () => this.setStatus('connecting', '连接中断，正在自动重连'),
      onError: error => this.setStatus('error', this.errorText(error)),
    });
  }

  async start(): Promise<void> {
    if (this.active) return;
    if (!/^cli_[\da-f]{16}$/i.test(this.options.appId) || !this.options.appSecret.trim()) {
      this.options.onStatus('error', '请填写有效的飞书 App ID 和 App Secret');
      throw new Error('Invalid Feishu app credentials');
    }
    this.closed = false;
    if (this.retryStop.signal.aborted) this.retryStop = new AbortController();
    this.active = true;
    this.setStatus('connecting', '正在建立飞书长连接');
    if (this.options.allowGroup) await this.resolveBotIdentity();
    if (!this.active) return;
    const groupEvent = (kind: GroupEvent['kind'], event: {
      app_id?: string; chat_id?: string; event_id?: string; create_time?: string; name?: string;
      after_change?: { name?: string; avatar?: string };
    }) => {
      const notify = this.options.onGroupEvent;
      const chatId = event.chat_id;
      if (!notify || !chatId || !/^oc_[\w-]+$/.test(chatId) || (event.app_id && event.app_id !== this.options.appId)) return;
      const at = Number(event.create_time);
      const info = normalizeGroupInfo(chatId, kind === 'updated' ? event.after_change : event);
      this.dispatch(async () => notify({ ...info, kind, ...(event.event_id && { eventId: event.event_id }),
        ...(Number.isSafeInteger(at) && at > 0 && { at }) }));
    };
    const dispatcher = new Lark.EventDispatcher({ logger: this.logger, loggerLevel: Lark.LoggerLevel.warn }).register({
      'im.chat.member.bot.added_v1': event => groupEvent('added', event),
      'im.chat.member.bot.deleted_v1': event => groupEvent('removed', event),
      'im.chat.disbanded_v1': event => groupEvent('disbanded', event),
      'im.chat.updated_v1': event => groupEvent('updated', event),
      'im.message.receive_v1': event => {
        if (event.message?.chat_type === 'group') {
          this.dispatch(() => this.receiveGroup(event));
          return;
        }
        const normalized = parseMessageEvent(event);
        if (normalized) this.dispatch(() => this.receive(normalized));
      },
      'card.action.trigger': (raw: Lark.RawCardActionEvent) => {
        const message = parseCardEvent(raw, this.options.appSecret);
        if (!message) return;
        this.cardChats.set(message.actionMessageId!, message.chatId);
        this.dispatch(() => this.options.onMessage(message));
        return { toast: { type: 'info', content: '已收到操作' } };
      },
      'application.bot.menu_v6': event => {
        const command = event.event_key && MENU_COMMANDS[event.event_key];
        const actorId = event.operator?.operator_id?.open_id;
        if (!command || !actorId) return;
        this.dispatch(() => this.options.onMessage({
          id: `menu:${event.event_id ?? event.uuid ?? randomUUID()}`, actorId, chatId: actorId, text: command,
        }));
      },
    });
    try { await this.ws.start({ eventDispatcher: dispatcher }); }
    catch (error) { this.setStatus('error', this.errorText(error)); this.active = false; throw error; }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.retryStop.abort();
    this.active = false;
    this.ws.close({ force: true });
    await Promise.allSettled([...this.reactionCleanups].map(cleanup => cleanup()));
    this.options.onStatus('stopped', '飞书连接已停止');
  }

  async checkPermissions(): Promise<PermissionInput & { note?: string }> {
    const params = { lang: 'zh_cn' } as const;
    const result: PermissionInput & { note?: string } = {};
    const notes: string[] = [];
    try {
      const response = await this.api.application.v6.application.get({ path: { app_id: 'me' }, params });
      if (response.code !== 0) throw response;
      const app = response.data?.app;
      if (!app || app.app_id !== this.options.appId) return { note: '未能确认当前飞书应用，请重新检测。' };
      if (!app.online_version_id) return {
        note: app.unaudit_version_id ? '应用正在审核，发布后请重新检测。' : '尚未获取到线上版本，请确认应用已发布后重新检测。',
      };
      if (app.unaudit_version_id) notes.push('新版本正在审核，以下为当前线上配置。');

      // Never forward raw application metadata. It may contain credentials and personal information.
      const callback = app.callback_info ?? app.callback;
      result.callbacks = permissionCodes(callback?.subscribed_callbacks);
      if (callback?.callback_type === 'websocket' || callback?.callback_type === 'webhook') result.callbackMode = callback.callback_type;
      if (!app.unaudit_version_id) result.scopes = permissionScopes(app.scopes);
      const version = await this.api.application.v6.applicationAppVersion.get({
        path: { app_id: app.app_id, version_id: app.online_version_id }, params,
      });
      if (version.code !== 0) throw version;
      const online = version.data?.app_version;
      if (online?.app_id === app.app_id && online.version_id === app.online_version_id) {
        result.scopes = permissionScopes(online.scopes) ?? result.scopes;
        // events contains localized labels. Only event_infos carries stable identifiers.
        if (Array.isArray(online.event_infos)) result.events = permissionCodes(online.event_infos.map(event => event?.event_type));
      }
      if (!result.scopes || !result.events || !result.callbacks || !result.callbackMode) {
        notes.push('飞书未返回完整配置，部分项目暂时无法确认。');
      }
    } catch (error) {
      notes.push(scopeDenied(error)
        ? '缺少自查权限，请为应用身份开通 application:application:self_manage，发布后重新检测。'
        : '暂时无法读取飞书配置，请检查网络或稍后重新检测。');
    }
    if (notes.length) result.note = notes.join('');
    return result;
  }

  async userInfo(actorId: string) {
    const result = await this.businessRequest(this.api.contact.v3.user.get({ path: { user_id: actorId }, params: { user_id_type: 'open_id' } }));
    this.checkResult(result, '读取飞书用户');
    const user = result.data?.user;
    return { name: user?.name, avatar: user?.avatar?.avatar_72 };
  }

  async groupSenderName(message: InboundMessage): Promise<string | undefined> {
    const { id, actorId, chatId } = message;
    const allowed = () => this.active && message.chatType === 'group' && !message.localOnly
      && this.options.allowGroup?.(chatId) && this.options.allowAttachments?.(actorId, chatId, 'group');
    if (!allowed() || !/^om_[\w-]+$/.test(id) || !/^ou_[\w-]+$/.test(actorId)) return;
    const response = await this.businessRequest(this.api.im.v1.message.get({
      path: { message_id: id }, params: { user_id_type: 'open_id', with_sender_name: true },
    }));
    this.checkResult(response, '读取群消息发送者');
    if (!allowed()) return;
    const sender = response.data?.items?.find(item => item.message_id === id && item.chat_id === chatId && !item.deleted)?.sender;
    if (sender?.sender_type !== 'user' || sender.id !== actorId || (sender.id_type && sender.id_type !== 'open_id')) return;
    return (sender.sender_name?.trim() || sender.sender_i18n_names?.zh_cn?.trim())?.slice(0, 100);
  }

  async groupInfo(chatId: string) {
    const result = await this.businessRequest(this.api.im.v1.chat.get({ path: { chat_id: chatId } }));
    this.checkResult(result, '读取群名称');
    return { name: result.data?.name, avatar: result.data?.avatar };
  }

  async listGroups(): Promise<GroupInfo[]> {
    const groups = new Map<string, GroupInfo>();
    const seen = new Set<string>();
    let token: string | undefined;
    // Only a complete snapshot can be used to reconcile missing chats.
    while (true) {
      if (this.closed) throw new Error('飞书连接已关闭');
      const result = await this.businessRequest(this.api.im.v1.chat.list({ params: { page_size: 100, ...(token && { page_token: token }) } }));
      this.checkResult(result, '读取群列表');
      const data = result.data;
      if (result.code !== 0 || typeof data?.has_more !== 'boolean' || !Array.isArray(data.items)) {
        throw new Error('飞书返回的群列表不完整');
      }
      for (const item of data.items) {
        if (!item?.chat_id || !/^oc_[\w-]+$/.test(item.chat_id)) throw new Error('飞书返回的群 ID 无效');
        if (item.chat_mode === 'p2p') continue;
        const dissolved = item.chat_status === 'dissolved' || item.chat_status === 'dissolved_save';
        groups.set(item.chat_id, dissolved ? { chatId: item.chat_id, dissolved } : normalizeGroupInfo(item.chat_id, item));
      }
      if (!data.has_more) return [...groups.values()];
      token = data.page_token;
      if (typeof token !== 'string' || !token.trim() || seen.has(token)) throw new Error('飞书返回的群列表分页标记无效');
      seen.add(token);
    }
  }

  async sendPost(chatId: string, text: string, options?: FeishuSendOptions) {
    const content = JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: withMention(text, options?.mention, 'md') }]] } });
    return (await this.createMessage(chatId, 'post', content, '发送富文本', options)).message_id;
  }

  async sendText(chatId: string, text: string, options?: FeishuSendOptions): Promise<string> {
    let messageId = '';
    for (const part of splitText(withMention(text || '（无文本内容）', options?.mention, 'text'), 100_000)) {
      const result = await this.createMessage(chatId, 'text', JSON.stringify({ text: part }), '发送消息', options);
      messageId = result.message_id;
    }
    return messageId;
  }

  async sendCard(chatId: string, card: MessageCard, options?: FeishuSendOptions): Promise<string> {
    const result = await this.createMessage(chatId, 'interactive', JSON.stringify(renderCard(card, chatId, this.options.appSecret)), '发送卡片', options);
    // A native menu addresses a person by open_id; callbacks carry the actual chat_id.
    // Rebind signatures immediately when the API returns that canonical chat id.
    const canonicalChatId = result.chat_id ?? chatId;
    this.cardChats.set(result.message_id, canonicalChatId);
    if (canonicalChatId !== chatId && card.buttons?.length) await this.updateCard(result.message_id, card, options);
    if (this.cardChats.size > 2000) this.cardChats.delete(this.cardChats.keys().next().value!);
    return result.message_id;
  }

  async sendImage(chatId: string, imagePath: string, options?: FeishuSendOptions): Promise<string> {
    const info = await stat(imagePath);
    if (!info.isFile() || info.size <= 0) throw new Error('图片文件为空或不可用');
    if (info.size > MAX_OUTBOUND_IMAGE_BYTES) throw new Error('图片超过飞书 10 MB 上限');
    assertMaySend(options);
    const uploaded = await this.businessRequest(this.api.im.v1.image.create({
      data: { image_type: 'message', image: await readFile(imagePath) },
    }));
    const imageKey = uploaded?.image_key;
    if (!imageKey) throw new Error('飞书上传图片未返回 image_key');
    const result = await this.createMessage(chatId, 'image', JSON.stringify({ image_key: imageKey }), '发送图片', options);
    return result.message_id;
  }

  async sendFile(chatId: string, filePath: string, options?: FeishuSendOptions): Promise<string> {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0) throw new Error('文件为空或不可用');
    if (info.size > MAX_OUTBOUND_FILE_BYTES) throw new Error('文件超过飞书 30 MB 上限');
    assertMaySend(options);
    const uploaded = await this.businessRequest(this.api.im.v1.file.create({
      data: { file_type: 'stream', file_name: path.basename(filePath), file: await readFile(filePath) },
    }));
    const fileKey = uploaded?.file_key;
    if (!fileKey) throw new Error('飞书上传文件未返回 file_key');
    const result = await this.createMessage(chatId, 'file', JSON.stringify({ file_key: fileKey }), '发送文件', options);
    return result.message_id;
  }

  async updateCard(messageId: string, card: MessageCard, options?: FeishuSendOptions): Promise<void> {
    const chatId = this.cardChats.get(messageId);
    if (!chatId && card.buttons?.length) throw new Error('Unknown card destination; cannot sign interactive actions');
    if (Buffer.byteLength(JSON.stringify({content: JSON.stringify(renderCard(card, chatId ?? '', this.options.appSecret))})) > 29000) throw new Error('卡片超出飞书大小限制');
    await this.retryTransient(() => this.api.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(renderCard(card, chatId ?? '', this.options.appSecret)) },
    }), '更新卡片', options);
  }

  async recallCard(messageId: string): Promise<void> {
    const result = await this.businessRequest(this.api.im.v1.message.delete({ path: { message_id: messageId } }));
    this.checkResult(result, '撤回卡片');
    this.cardChats.delete(messageId);
  }

  async markCompleted(messageId: string): Promise<void> {
    const result = await this.businessRequest(this.api.im.v1.messageReaction.create({
      path: { message_id: messageId }, data: { reaction_type: { emoji_type: 'DONE' } },
    }));
    this.checkResult(result, '添加完成表情');
  }

  async markFailed(messageId: string) {
    const result = await this.businessRequest(this.api.im.v1.messageReaction.create({
      path: { message_id: messageId }, data: { reaction_type: { emoji_type: 'FROWN' } },
    }));
    this.checkResult(result, '添加失败表情');
  }

  async startTyping(messageId: string): Promise<() => Promise<void>> {
    let reactionId: string | undefined;
    try {
      const result = await this.businessRequest(this.api.im.v1.messageReaction.create({
        path: { message_id: messageId }, data: { reaction_type: { emoji_type: 'Typing' } },
      }));
      this.checkResult(result, '添加处理表情');
      reactionId = result.data?.reaction_id;
    } catch (error) { this.options.log('warn', `处理表情不可用：${this.errorText(error)}`); }
    let cleared = false;
    let cleanupPending: Promise<void> | undefined;
    const cleanup = (): Promise<void> => {
      if (cleared || !reactionId) return Promise.resolve();
      if (cleanupPending) return cleanupPending;
      cleanupPending = this.retryTransient(() => this.api.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId! } }), '移除处理表情')
        .then(() => {
          cleared = true;
          this.reactionCleanups.delete(cleanup);
        })
        .catch(error => this.options.log('warn', `清理处理表情失败，表情可能仍保留：${this.errorText(error)}`))
        .finally(() => { cleanupPending = undefined; });
      return cleanupPending;
    };
    if (reactionId) this.reactionCleanups.add(cleanup);
    if (this.closed) await cleanup();
    return cleanup;
  }

  private dispatch(work: () => Promise<void>): void {
    if (!this.active) return;
    // Return to the SDK immediately: Feishu retries events whose ACK waits for Codex.
    const pending = Promise.resolve().then(() => this.active ? work() : undefined).catch(error => {
      this.options.log('error', `飞书消息处理失败：${this.errorText(error)}`);
    }).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
  }

  private async receive(normalized: NormalizedMessage): Promise<void> {
    const { message, attachment } = normalized;
    const group = message.chatType === 'group';
    const authorized = () => this.active && (!group || this.options.allowGroup?.(message.chatId) === true)
      && (this.options.allowAttachments?.(message.actorId, message.chatId, message.chatType) ?? !group);
    if (!authorized()) {
      if (this.active) await this.options.onMessage(message);
      return;
    }
    const attachments = [...(attachment ? [attachment] : []), ...(normalized.attachments ?? [])];
    const quoted: Attachment[] = [];
    if (group && message.replyTo && !/^\/[a-z]+(?:\s|$)/i.test(message.text.trim())) {
      message.quotedText = await this.readQuotedMessage(message.replyTo, message, quoted);
      if (!message.quotedText) {
        message.quoteUnavailable = true;
        message.quoteError ??= '暂时无法读取引用消息，请补充原文或重新发送附件。';
      } else if (quoted.length && attachments.length + quoted.length > MAX_POST_ATTACHMENTS) {
        message.quoteError = `本条消息与引用中的附件合计超过 ${MAX_POST_ATTACHMENTS} 个，请分开发送。`;
      }
    }
    for (const [index, item] of [...attachments, ...quoted].entries()) {
      if (message.quoteError || !authorized()) break;
      const fromQuote = index >= attachments.length;
      try {
        const file = await this.download(fromQuote ? message.replyTo! : message.id, item, group, message.id);
        if (item.type === 'image') (message.images ??= []).push(file);
        else (message.files ??= []).push(file);
      } catch (error) {
        this.options.log('warn', `附件下载失败：${this.errorText(error)}`);
        if (!authorized()) return;
        if (fromQuote) {
          message.quoteError = '引用的附件下载失败，请直接重新发送，单个附件上限为 20 MB。';
          break;
        }
        await this.sendText(message.chatId, `附件未能接收：${this.errorText(error)}。请重新发送，单个附件上限为 20 MB。`, { replyTo: group ? message.id : undefined });
        return;
      }
    }
    if (!group && message.replyTo && authorized()) {
      message.quotedText = await this.readQuotedMessage(message.replyTo, message);
    }
    if (authorized()) await this.options.onMessage(message);
  }

  private async resolveBotIdentity(): Promise<void> {
    if (this.botOpenId) return;
    if (this.identityPending) return this.identityPending;
    if (Date.now() - this.identityAttemptAt < 60_000) return;
    this.identityAttemptAt = Date.now();
    this.identityPending = (async () => {
      try {
        const response = await this.businessRequest(this.api.request<{ code?: number; msg?: string; bot?: { open_id?: string; app_name?: string } }>({
          url: '/open-apis/bot/v3/info', method: 'GET',
        }));
        this.checkResult(response, '识别机器人');
        if (!response.bot?.open_id?.startsWith('ou_')) throw new Error('飞书未返回机器人 open_id');
        this.botOpenId = response.bot.open_id;

      } catch (error) {
        this.options.log('warn', `机器人身份暂未确认，群聊暂不响应，私聊不受影响：${this.errorText(error)}`);
      }
    })().finally(() => { this.identityPending = undefined; });
    return this.identityPending;
  }

  private async receiveGroup(input: unknown): Promise<void> {
    const event = input as Partial<Lark.RawMessageEvent>;
    if (!event.message?.mentions?.length || event.sender?.sender_type !== 'user' || !this.options.allowGroup) return;
    await this.resolveBotIdentity();
    if (!this.active) return;
    const normalized = parseMessageEvent(event, { botOpenId: this.botOpenId });
    if (normalized) await this.receive(normalized);
  }

  private async readQuotedMessage(messageId: string, message: InboundMessage, attachments?: Attachment[]): Promise<string | undefined> {
    const group = message.chatType === 'group';
    try {
      const response = await this.businessRequest(this.api.im.v1.message.get({
        path: { message_id: messageId }, ...(group && { params: { user_id_type: 'open_id' as const, with_sender_name: true } }),
      }));
      this.checkResult(response, '读取引用消息');
      // Fail closed: knowing an ID is not permission to import another conversation.
      const item = response.data?.items?.find(item => item.message_id === messageId && item.chat_id === message.chatId);
      if (!item) return;
      if (item.deleted) {
        if (group) message.quoteError = '引用的消息已撤回，请重新发送需要处理的内容。';
        return;
      }
      if (group && item.msg_type && !['text', 'post', 'interactive', 'image', 'file'].includes(item.msg_type)) {
        message.quoteError = '暂不支持引用这种消息，请改发文字、图片或文件。';
        return;
      }
      if (!item.body?.content || !item.msg_type) return;
      message.quotedBot = item.sender?.sender_type === 'app' && (!item.sender.id || item.sender.id === this.options.appId || item.sender.id === this.botOpenId);
      if (group) message.quotedSender = senderLabel(item.sender);
      return quotedMessageText(item.msg_type, item.body.content, group ? item.mentions ?? [] : undefined, attachments);
    } catch (error) {
      this.options.log('warn', `引用消息暂时不可读取：${this.errorText(error)}`);
      return;
    }
  }

  async groupContext(message: InboundMessage): Promise<string> {
    const { chatId, feishuThreadId: topic, replyTo } = message;
    const allowed = () => this.active && message.chatType === 'group' && !message.localOnly
      && this.options.allowGroup?.(chatId) && this.options.allowAttachments?.(message.actorId, chatId, 'group');
    const before = message.at ? Date.parse(message.at) : Date.now();
    const since = before - 10 * 60_000;
    if (!allowed() || !Number.isFinite(before) || (message.inThread && !topic)) throw new Error('当前消息无法读取群聊背景。');
    // The thread API does not support time bounds. Filter both responses by event time below.
    const response = await this.businessRequest(this.api.im.v1.message.list({ params: {
      container_id_type: topic ? 'thread' : 'chat', container_id: topic || chatId,
      ...(!topic && { start_time: String(Math.floor(since / 1000)), end_time: String(Math.ceil(before / 1000)) }),
      sort_type: 'ByCreateTimeDesc', page_size: 20, with_sender_name: true,
    } })).catch(() => undefined);
    const items = response?.data?.items;
    if (!allowed() || response?.code !== 0 || !Array.isArray(items)) throw new Error('暂时无法获取群聊背景，请直接引用相关消息。');

    // The container comes from the original event, never a tool argument. Reject conflicting metadata.
    const recent = items.filter(item => item.message_id && item.message_id !== message.id && !item.deleted
      && (!item.chat_id || item.chat_id === chatId) && (!topic || !item.thread_id || item.thread_id === topic)
      && Number(item.create_time) >= since && Number(item.create_time) < before);
    const parent = replyTo && recent.find(item => item.message_id === replyTo);
    const root = parent && (parent.root_id || parent.parent_id || replyTo);
    const seen = new Set([message.id, replyTo]);
    const candidates = recent.flatMap(item => {
      if (seen.has(item.message_id) || !item.body?.content || (item.msg_type !== 'text' && item.msg_type !== 'post')) return [];
      const text = quotedMessageText(item.msg_type, item.body.content, item.mentions ?? []);
      if (!text) return [];
      seen.add(item.message_id);
      const related = !!replyTo && (item.parent_id === replyTo || item.root_id === replyTo
        || !!root && (item.root_id === root || item.message_id === root || item.parent_id === root));
      const sender = senderLabel(item.sender);
      return [{ related, time: Number(item.create_time), sender, text }];
    });
    // Reserve space for the reply chain, then fill from the surrounding discussion.
    const selected = candidates.sort((a, b) => Number(b.related) - Number(a.related) || b.time - a.time).slice(0, 20);
    const lines: { time: number; line: string }[] = [];
    let remaining = 5000 - 2; // Account for array brackets and JSON escaping.
    for (const { time, sender, text, related } of selected) {
      const entry = { time: new Date(time).toISOString(), sender, text, ...(related && { related }) };
      let line = JSON.stringify(entry);
      while (line.length > remaining && entry.text) {
        entry.text = entry.text.slice(0, Math.min(remaining, Math.floor(entry.text.length * 0.9)));
        line = JSON.stringify(entry);
      }
      if (!entry.text) break;
      lines.push({ time, line });
      remaining -= line.length + 1;
      if (remaining < 1) break;
    }
    return lines.length ? '[' + lines.sort((a, b) => a.time - b.time).map(row => row.line).join(',') + ']' : '';
  }

  private async download(messageId: string, attachment: Attachment, group: boolean, requestId: string): Promise<string> {
    const resource = await this.businessRequest(this.api.im.v1.messageResource.get({
      params: { type: attachment.type }, path: { message_id: messageId, file_key: attachment.key },
    }));
    const length = Number(resource.headers?.['content-length']);
    if (Number.isFinite(length) && length > MAX_ATTACHMENT_BYTES) {
      resource.getReadableStream().destroy();
      throw new Error('文件超过 20 MB');
    }
    const mediaType = String(resource.headers?.['content-type'] ?? '').split(';')[0];
    const extension = ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' } as Record<string, string>)[mediaType!] ?? '.png';
    const name = attachment.type === 'image' ? `image${extension}` : safeFilename(attachment.name ?? 'attachment');
    const prefix = createHash('sha256').update(`${messageId}\n${attachment.key}`).digest('hex').slice(0, 20);
    const directory = path.resolve(this.options.attachmentDir, group ? createHash('sha256').update(requestId).digest('hex').slice(0, 20) : '.');
    await mkdir(directory, { recursive: true });
    const target = path.join(directory, `${prefix}-${name}`);
    const temporary = path.join(directory, `${prefix}-${randomUUID()}.part`);
    let bytes = 0;
    const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > MAX_ATTACHMENT_BYTES ? new Error('文件超过 20 MB') : null, chunk);
    } });
    try {
      await pipeline(resource.getReadableStream(), limiter, createWriteStream(temporary, { flags: 'wx' }), { signal: AbortSignal.timeout(60_000) });
      if (!bytes) throw new Error('附件内容为空');
      await rename(temporary, target);
      return target;
    } catch (error) { await rm(temporary, { force: true }); throw error; }
  }

  // SDK calls can resolve with a Feishu error or reject with an HTTP error.
  // Observe both before optional features handle failures, never the check itself.
  private async businessRequest<T>(request: Promise<T>): Promise<T> {
    let result: T;
    try { result = await request; }
    catch (error) {
      if (scopeDenied(error)) this.options.onPermissionError?.();
      throw error;
    }
    if (scopeDenied(result)) this.options.onPermissionError?.();
    return result;
  }

  private checkResult(result: { code?: number; msg?: string } | undefined, operation: string): void {
    if (!result || (result.code !== undefined && result.code !== 0)) {
      throw Object.assign(new Error(`${operation}失败（飞书错误码 ${result?.code ?? 'unknown'}）：${this.errorText(result?.msg ?? '空响应')}`), { code: result?.code });
    }
  }

  private setStatus(status: ConnectionStatus, detail: string): void {
    if (!this.active) return;
    this.options.onStatus(status, detail);
  }

  private sdkLog(level: 'warn' | 'error', args: unknown[]): void {
    this.options.log(level, `飞书 SDK：${formatSdkLog(args, this.options.appSecret)}`);
  }

  private errorText(error: unknown): string {
    return redactLogText(error instanceof Error ? error.message : String(error), this.options.appSecret).slice(0, 400);
  }

  private async createMessage(chatId: string, type: string, content: string, operation: string, options?: FeishuSendOptions): Promise<{ message_id: string; chat_id?: string }> {
    // Feishu deduplicates create requests with the same UUID for one hour. Keep
    // one UUID per logical message (including each text chunk), never per retry.
    const uuid = randomUUID();
    const target = options?.replyTo;
    if (Buffer.byteLength(JSON.stringify({ content })) > (type === 'text' ? 145000 : 29000)) throw new Error('消息超出飞书大小限制');
    const result = await this.retryTransient(() => target ? this.api.im.v1.message.reply({
      path: { message_id: target }, data: { msg_type: type, content, uuid, ...(options?.replyInThread ? { reply_in_thread: true } : {}) }
    }) : this.api.im.v1.message.create({
      params: { receive_id_type: recipientType(chatId) },
      data: { receive_id: chatId, msg_type: type, content, uuid },
    }), operation, options);
    if (!result.data?.message_id) throw new Error('Feishu send response is missing message_id');
    return { message_id: result.data.message_id, chat_id: result.data.chat_id };
  }

  private async retryTransient<T extends { code?: number; msg?: string } | undefined>(request: () => Promise<T>, operation: string, options?: FeishuSendOptions): Promise<T> {
    const signal = options?.signal ? AbortSignal.any([options.signal, this.retryStop.signal]) : this.retryStop.signal;
    const publication = options ? { ...options, signal } : undefined;
    for (let attempt = 0; ; attempt++) {
      assertMaySend(publication);
      try {
        const result = await this.businessRequest(publication ? outboundContext.run(publication, request) : request());
        this.checkResult(result, operation);
        return result;
      }
      catch (error) {
        // Each HTTP attempt already has a 20-second timeout. Shutdown cancels
        // backoff and prevents new attempts, including reaction cleanup retries.
        if (attempt >= 2 || this.closed || signal.aborted || options?.canSend?.() === false || !isTransientFailure(error)) throw error;
        try { await this.retryDelay(attempt === 0 ? 300 : 900, signal); }
        catch { throw error; }
        if (this.closed || signal.aborted) throw error;
      }
    }
  }
}

function recipientType(id: string): 'chat_id' | 'open_id' | 'user_id' {
  return id.startsWith('oc_') ? 'chat_id' : id.startsWith('ou_') ? 'open_id' : 'user_id';
}

function isTransientFailure(error: unknown): boolean {
  const details = record(error);
  if (!details) return false;
  // Feishu also reports application rate limits as HTTP 400 / code 99991400.
  if (details.code === 99991400 || record(record(details.response)?.data)?.code === 99991400) return true;
  const status = record(details.response)?.status ?? details.status;
  if (typeof status === 'number') return status === 429 || (status >= 500 && status <= 599);
  return typeof details.code === 'string' && [
    'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
    'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
  ].includes(details.code);
}

function permissionCodes(values?: Array<string | undefined>): string[] | undefined {
  return Array.isArray(values) && values.every((v): v is string => typeof v === 'string' && !!v.trim()) ? values : undefined;
}

function permissionScopes(scopes: PermissionInput['scopes']): PermissionInput['scopes'] {
  if (!Array.isArray(scopes) || !permissionCodes(scopes.map(item => item?.scope))) return;
  return scopes.map(({ scope, token_types }) => ({ scope, token_types: permissionCodes(token_types) }));
}

function scopeDenied(error: unknown): boolean {
  const details = record(error);
  const response = record(record(details?.response)?.data) ?? details;
  const violations = record(response?.error)?.permission_violations;
  return response?.code === 99991672 || response?.code === 99991676 || (Array.isArray(violations) && violations.length > 0);
}
