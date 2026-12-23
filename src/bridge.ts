import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CodexRpcError } from './codex-websocket.js';
import { isBotAdmin, messageChannel } from './channel-context.js';
import { Store } from './store.js';
import { cleanBridgeText } from './discovery.js';
import { formatUsage } from './usage.js';
import { formatCommandHelp } from './command-help.js';
import { TaskProgress } from './task-progress.js';
import { readTurnTiming, turnDuration } from './turn-timing.js';
import { DEFAULT_BOT_ID, conversationKey, parseRoute } from './routing.js';
import { deliverBody, excerpt, fitsCard } from './delivery.js';
import type { SavedResult, CodexRunInput, ThreadSettings, GroupEvent, GroupInfo } from './types.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConnectionAlerts } from './connection-alerts.js';
import { isThreadInitializationRace, isThreadWriterConflict, THREAD_WRITER_MESSAGE } from './codex-errors.js';
import type { ArtifactDeliveryResult, CodexRuntime, DesktopRuntimeRequest, InboundMessage, FeishuTransport, FeishuSendOptions, MessageCard, RuntimeRequest, RuntimeAnswer, Project, ThreadSummary, ChatMessage, Conversation, BridgeEvent, CompletionNotification, RuntimeEvent } from './types.js';

type Work = { message: InboundMessage; target: Conversation; resolve: () => void };
type Queue = { active: boolean; waiting?: boolean; steering?: boolean; cancelled: boolean; threadId?: string; items: Work[]; current?: Promise<void>; currentMessage?: InboundMessage; currentTarget?: Conversation; workspaceCancel?: () => void };
type PendingRequest = RuntimeRequest & {
  index?: number; partial?: RuntimeAnswer['answers'];
  chatId: string; actorId: string; createdAt: string; messageId?: string; localOnly?: boolean; operationId?: string;
  resolve: (answer: RuntimeAnswer) => void; timer: ReturnType<typeof setTimeout>;
  valid?: () => boolean;
  desktop?: boolean;
  cancel?: () => void;
};
type Discover = { projects: () => Promise<Project[]>; threads: (cwd: string) => Promise<ThreadSummary[]>; assertCanWrite?: () => void | Promise<void> };
const STREAM_MAX_THREADS = 32;
const STREAM_MAX_ITEMS = 48;
const STREAM_MAX_CHARACTERS = 256 * 1024;
const NOTIFICATION_SERVER = 'feishu_completion';
const NOTIFICATION_TOOL = 'request_feishu_completion_notification';
const ARTIFACT_TOOL = 'send_artifact_to_feishu';
const ARTIFACT_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MAX_ARTIFACTS = 5;
const MAX_ARTIFACT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ARTIFACT_FILE_BYTES = 30 * 1024 * 1024;
type RuntimeActivity = { busy: boolean; turnId?: string; startedAt?: string; lastActivityAt?: string; progress?: string };
function activityText(event: RuntimeEvent): string | undefined {
  const item = event.params?.item as Record<string, unknown> | undefined;
  if (event.method === 'item/completed' && item?.type === 'agentMessage' && item.phase === 'commentary' && typeof item.text === 'string') {
    return item.text.replace(/\s+/g, ' ').trim().slice(0, 180) || undefined;
  }
  if (event.method !== 'item/started' && event.method !== 'item/completed') return undefined;
  const action = event.method === 'item/started' ? '正在' : '已完成';
  switch (item?.type) {
    case 'commandExecution': return event.method === 'item/started' ? '正在运行命令' : '命令运行完成，继续处理';
    case 'fileChange': return event.method === 'item/started' ? '正在修改文件' : '文件修改完成，继续处理';
    case 'mcpToolCall': return event.method === 'item/started' ? '正在使用工具' : '工具调用完成，继续处理';
    case 'webSearch': return event.method === 'item/started' ? '正在搜索资料' : '资料搜索完成，继续处理';
    case 'agentMessage': return item.phase === 'final_answer' ? '正在整理回复' : undefined;
    case 'reasoning': return `${action}分析问题`;
    default: return undefined;
  }
}

export class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function missingThread(error: unknown) {
  return error instanceof CodexRpcError && /no rollout found for thread id|thread (?:with id [\w-]+ )?(?:not found|does not exist|has been deleted)|failed to read session metadata[\s\S]*rollout[\s\S]*not found/i.test(error.message);
}

function confirmedMissingThread(id: string, error: unknown, readError: unknown) {
  // Some runtimes report a deleted rollout as "not loaded" on read. That alone is inconclusive.
  return missingThread(readError) || (error instanceof CodexRpcError && error.message === 'no rollout found for thread id ' + id
    && readError instanceof CodexRpcError && readError.message === 'thread not loaded: ' + id);
}

function localTimestamp(date: Date) {
  const pair = (n: number) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pair(date.getMonth()+1) + '-' + pair(date.getDate()) + ' ' + pair(date.getHours()) + ':' + pair(date.getMinutes());
}

export class Bridge {
  transport?: FeishuTransport;
  private queues = new Map<string, Queue>();
  private threadOwners = new Map<string, string>();
  private requests = new Map<string, PendingRequest>();
  private finishedRequests = new Map<string, { messageId?: string; chatId: string; actorId: string; text: string }>();
  private projectChoices = new Map<string, Project[]>();
  private sessionChoices = new Map<string, ThreadSummary[]>();
  private modelChoices = new Map<string, string[]>();
  private changingContext = new Set<string>();
  private artifactSummaries = new Set<string>();
  private historyCache = new Map<string, { key: string; until: number; promise: Promise<{ messages: ChatMessage[]; source: string; threadId?: string }> }>();
  private closing = false;
  private flights = new Map<string, { message: InboundMessage; target: Conversation; queue: Queue; contextRead?: boolean }>();
  private creatingThreads = new Map<string, Promise<string | undefined>>();
  private pendingNewThreads = new Set<string>();
  private listeners = new Set<(event: BridgeEvent) => void>();
  private runtimeStates = new Map<string, RuntimeActivity>();
  private streamed = new Map<string, Map<string, ChatMessage>>();
  private discontinuousStreams = new Set<string>();
  private submissionPromises = new Map<string, Promise<void>>();
  private accepting = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>();
  private notificationEvents = new Map<string, Promise<void>>();
  private terminalDeliveries = new Map<string, Promise<boolean>>();
  private turnProgress = new Map<string, TaskProgress>();
  private automaticNotificationsSince = Date.now();
  private automaticNotificationsEnabled = false;
  private workspaceLeases = new Map<string, { chatId: string; actor: string; identity?: string; users: number; done: Promise<void>; release: () => void }>();
  private readonly origin = new AsyncLocalStorage<InboundMessage>();
  private unsubscribeRuntime?: () => void;
  private unsubscribeStore?: () => void;
  private unsubscribeDesktopRequests?: () => void;
  private connectionAlerts: ConnectionAlerts;
  constructor(readonly store: Store, readonly codex: CodexRuntime, private discovery: Discover) {
    this.connectionAlerts = new ConnectionAlerts({
      get: () => store.state.connectionIncident,
      save: value => { store.state.connectionIncident = value; store.save(); },
      enabled: () => !this.closing && store.config.notifyConnectionIssues !== false,
      onError: error => console.warn(`连接提醒暂未完成：${errorText(error)}`),
      send: async (recovered, incident) => {
        const recipient = this.notificationRecipient('', undefined, true, true);
        if (!recipient || !this.transport || this.transport.isAvailable?.(recipient.chatId) === false) return 'unavailable';
        const seconds = Math.max(1, Math.round(((incident.recoveredAt ?? Date.now()) - incident.lostAt) / 1000));
        const key = `codex-connection:${incident.lostAt}:${recovered ? 'restored' : 'lost'}`;
        if (!store.claimDelivery(key)) return 'uncertain';
        try {
          await this.transport.sendCard(recipient.chatId, { title: recovered ? 'Codex 连接已恢复' : 'Codex 连接异常',
            text: recovered ? `本机连接曾中断约 ${seconds} 秒，现已恢复。未自动重发任务，请核对原会话结果。`
              : '暂时无法连接本机 Codex，正在尝试恢复。任务状态尚未确认，未自动重发指令。', tone: recovered ? 'green' : 'orange' });
          store.finishDelivery(key, 'sent'); return 'sent';
        } catch (error) { store.finishDelivery(key, 'uncertain'); store.log('warn', `连接提示送达未确认，未自动重发：${errorText(error)}`); return 'uncertain'; }
      }
    });
    this.unsubscribeDesktopRequests = codex.subscribeDesktopRequests?.(request => this.desktopRequest(request));
    this.automaticNotificationsEnabled = store.config.autoNotifyDesktop === true;
    this.unsubscribeStore = store.subscribe(() => {
      if (store.config.autoNotifyDesktop && !this.automaticNotificationsEnabled) this.automaticNotificationsSince = Date.now();
      this.automaticNotificationsEnabled = store.config.autoNotifyDesktop === true;
      // Revocation applies to the original operation, even after a group switches
      // its visible thread or another member becomes the latest speaker.
      for (const flight of this.flights.values()) if (!flight.queue.cancelled && !store.isAuthorized(flight.message.chatId, flight.message.actorId)) {
        flight.queue.cancelled = true;
        flight.queue.workspaceCancel?.();
        this.finishRequests(flight.message.chatId, '发起账号或群聊授权已撤销', flight.message.id);
        if (!flight.queue.waiting && flight.target.threadId) void codex.stop(flight.target.threadId).catch(() => {});
      }
      for (const request of this.requests.values()) if (!store.isAuthorized(request.chatId, request.actorId)
        || (request.desktop && store.config.notifyDesktopRequests === false)) {
        if (request.desktop) request.cancel?.();
        else this.resolveRequest(request, { decision: 'decline', answers: {} }, '账号或群聊授权已撤销');
      }
      this.emit({ type: 'state' });
    });
    this.unsubscribeRuntime = codex.subscribe?.(event => {
      if (event.threadId && ['connection/lost', 'connection/restored'].includes(event.method)) this.connectionAlerts.observe('codex', event.method === 'connection/lost');
      this.observeNotificationEvent(event);
      let delta: BridgeEvent['delta'];
      if (event.threadId) {
        if (event.method === 'stream/reset' || event.method === 'connection/lost') {
          this.streamed.delete(event.threadId);
          this.discontinuousStreams.add(event.threadId);
        }
        if (event.method === 'turn/started' || event.method === 'turn/completed') this.discontinuousStreams.delete(event.threadId);
        const current = this.runtimeStates.get(event.threadId) ?? { busy: false };
        const now = new Date().toISOString();
        const turn = event.params?.turn as Record<string, unknown> | undefined;
        const snapshotActive = event.method === 'turn/snapshot' && current.busy && ['inProgress', 'in_progress', 'active'].includes(String(turn?.status ?? ''));
        if (event.method === 'turn/started' || snapshotActive) {
          const startedAt = typeof turn?.startedAt === 'string' && !Number.isNaN(Date.parse(turn.startedAt)) ? turn.startedAt : now;
          if (!current.busy || current.turnId !== event.turnId) Object.assign(current, { busy: true, turnId: event.turnId, startedAt, lastActivityAt: now, progress: '已接收任务，等待 Codex 更新' });
        } else if (event.method === 'turn/completed' && (!current.turnId || current.turnId === event.turnId)) {
          Object.assign(current, { busy: false, turnId: undefined, startedAt: undefined, lastActivityAt: undefined, progress: undefined });
        }
        if (event.method === 'thread/status/changed') {
          const active = (event.params?.status as { type?: string } | undefined)?.type === 'active';
          if (active && !current.busy) Object.assign(current, { busy: true, startedAt: now, lastActivityAt: now, progress: '正在等待 Codex 更新' });
          if (!active) Object.assign(current, { busy: false, turnId: undefined, startedAt: undefined, lastActivityAt: undefined, progress: undefined });
        }
        if (event.method === 'connection/lost' && current.busy) Object.assign(current, { lastActivityAt: now, progress: '连接中断，正在恢复进度' });
        if (current.busy && (!event.turnId || !current.turnId || current.turnId === event.turnId)) {
          const progress = activityText(event);
          if (progress) Object.assign(current, { progress, lastActivityAt: now });
          else if (event.method.startsWith('item/') && Date.now() - Date.parse(current.lastActivityAt ?? '0') >= 4000) current.lastActivityAt = now;
        }
        this.runtimeStates.set(event.threadId, current);
        while (this.runtimeStates.size > 256) this.runtimeStates.delete(this.runtimeStates.keys().next().value!);
        while (this.discontinuousStreams.size > STREAM_MAX_THREADS) this.discontinuousStreams.delete(this.discontinuousStreams.values().next().value!);
        const item = event.params?.item as Record<string, unknown> | undefined;
        const itemId = typeof item?.id === 'string' ? item.id : typeof event.params?.itemId === 'string' ? event.params.itemId : '';
        if (event.method === 'turn/started' || event.method === 'turn/completed') this.streamed.delete(event.threadId);
        if (!this.discontinuousStreams.has(event.threadId) && event.turnId && itemId && (event.method === 'item/agentMessage/delta' || (item?.type === 'agentMessage' && ['item/started', 'item/completed'].includes(event.method)))) {
          let items = this.streamed.get(event.threadId);
          if (!items) { items = new Map(); this.streamed.set(event.threadId, items); }
          while (this.streamed.size > STREAM_MAX_THREADS) this.streamed.delete(this.streamed.keys().next().value!);
          const previous = items.get(itemId);
          const text = event.method === 'item/agentMessage/delta' ? (previous?.text ?? '') + String(event.params?.delta ?? '') : typeof item?.text === 'string' ? item.text : previous?.text ?? '';
          const phase = typeof item?.phase === 'string' ? item.phase : previous?.phase;
          items.set(itemId, { id: itemId, role: 'assistant', text, at: previous?.at ?? new Date().toISOString(), streaming: event.method !== 'item/completed', phase, turnId: event.turnId });
          const characters = [...items.values()].reduce((sum, entry) => sum + entry.text.length, 0);
          if (items.size > STREAM_MAX_ITEMS || characters > STREAM_MAX_CHARACTERS) {
            this.streamed.delete(event.threadId);
            this.discontinuousStreams.add(event.threadId);
          } else delta = { threadId: event.threadId, turnId: event.turnId, itemId, text, phase };
        }
        for (const item of Object.values(store.state.conversations)) if (item.threadId === event.threadId) this.historyCache.delete(item.chatId);
      }
      this.emit({ type: 'runtime', threadId: event.threadId, event: { method: event.method, threadId: event.threadId, turnId: event.turnId }, delta });
    });
  }
  async startNotificationTracking(): Promise<void> {
    await this.codex.watchLoaded?.();
    const threads = new Set([
      ...Object.values(this.store.state.notifications).filter(item => item.status === 'registered').map(item => item.threadId),
      ...Object.values(this.store.state.artifacts).filter(item => item.status === 'registered').map(item => item.threadId),
    ]);
    for (const threadId of threads) await this.codex.watch?.(threadId).catch(() => undefined);
  }
  async deliverPendingNotifications(): Promise<void> {
    await this.connectionAlerts.flush();
    for (const notification of Object.values(this.store.state.notifications).filter(item => item.status === 'registered')) {
      const status = await this.codex.turnStatus?.(notification.threadId, notification.turnId).catch(() => 'unknown' as const);
      if (status && ['completed', 'failed', 'interrupted'].includes(status)) await this.deliverCompletionNotification(notification, status as 'completed' | 'failed' | 'interrupted');
    }
  }
  async deliverPendingArtifacts(): Promise<void> {
    for (const artifact of Object.values(this.store.state.artifacts).filter(item => item.status === 'registered')) {
      await this.deliverArtifactCall(artifact.threadId, artifact.turnId, {
        id: artifact.itemId, arguments: { paths: artifact.paths }, status: 'completed',
      });
    }
  }
  private observeNotificationEvent(event: RuntimeEvent): void {
    if (!event.threadId || !event.turnId || this.store.isExcludedThread(event.threadId)) return;
    if (!event.method.startsWith('turn/') && !['item/started','item/completed'].includes(event.method)) return;
    if (this.store.isExpiredTurn(event.threadId, event.turnId)) return;
    const key = `${event.threadId}:${event.turnId}`;
    const previous = this.notificationEvents.get(key) ?? Promise.resolve();
    const autoSince = this.store.config.autoNotifyDesktop && this.codex.supportsSteering ? this.automaticNotificationsSince : undefined;
    const observedAt = Date.now();
    const next = previous.then(() => this.processNotificationEvent(event, autoSince, observedAt)).catch(error => this.store.log('warn', `飞书通知或成品处理失败：${errorText(error)}`));
    this.notificationEvents.set(key, next);
    void next.finally(() => { if (this.notificationEvents.get(key) === next) this.notificationEvents.delete(key); });
  }
  private async processNotificationEvent(event: RuntimeEvent, autoSince?: number, observedAt = Date.now()): Promise<void> {
    const threadId = event.threadId!;
    const turnId = event.turnId!;
    const turn = event.params?.turn as Record<string, unknown> | undefined;
    const directItem = event.params?.item as Record<string, unknown> | undefined;
    const items = [directItem, ...(Array.isArray(turn?.items) ? turn.items as Record<string, unknown>[] : [])].filter(Boolean) as Record<string, unknown>[];
    const call = items.find(item => item.type === 'mcpToolCall' && item.server === NOTIFICATION_SERVER && item.tool === NOTIFICATION_TOOL);
    const artifactCalls = [...new Map(items
      .filter(item => item.type === 'mcpToolCall' && item.server === NOTIFICATION_SERVER && item.tool === ARTIFACT_TOOL && item.status === 'completed')
      .map(item => [String(item.id ?? ''), item])).values()];
    for (const artifactCall of artifactCalls) await this.deliverArtifactCall(threadId, turnId, artifactCall);
    let notification = Object.values(this.store.state.notifications).find(item => item.threadId === threadId && item.turnId === turnId);
    if (call && !notification) notification = await this.registerCompletionNotification(threadId, turnId, call);
    else if (call && notification?.automatic && ['registered', 'skipped'].includes(notification.status)) {
      const args = call.arguments as { summary?: unknown } | undefined;
      notification = this.store.notification(notification.id, { automatic: false, status: 'registered', skipReason: undefined,
        ...(typeof args?.summary === 'string' && args.summary.trim() ? { title: args.summary.trim().slice(0, 200) } : {}) });
    }
    const status = typeof turn?.status === 'string' ? turn.status : '';
    const freshSnapshot = event.method === 'turn/snapshot' && (status === 'inProgress'
      || (typeof turn?.completedAt === 'number' && turn.completedAt * 1000 >= (autoSince ?? Infinity)));
    if (!notification && autoSince !== undefined && this.store.config.autoNotifyDesktop
      && (event.method === 'turn/started' || event.method === 'turn/completed' || freshSnapshot)) {
      notification = await this.registerCompletionNotification(threadId, turnId, {}, true);
    }
    if (notification?.status === 'registered') {
      const timing = readTurnTiming(turn);
      // Only live start/end events can supply observation-time fallbacks.
      // A snapshot or reconnect must not turn delivery delay into task duration.
      if (event.method === 'turn/started' && timing.startedAtMs === undefined && notification.timing?.startedAtMs === undefined) timing.startedAtMs = observedAt;
      if (event.method === 'turn/completed' && timing.completedAtMs === undefined && notification.timing?.completedAtMs === undefined) timing.completedAtMs = observedAt;
      if (Object.keys(timing).length) notification = this.store.notification(notification.id, { timing: { ...notification.timing, ...timing } });
      const answer = [...items].reverse().find(item => item.type === 'agentMessage' && item.phase === 'final_answer' && typeof item.text === 'string' && item.text.trim())?.text;
      if (typeof answer === 'string' && answer.trim()) notification = this.store.notification(notification.id, { result: cleanBridgeText(answer) });
    }
    const outcome = status || (call ? notification?.outcome : undefined);
    if (notification && outcome && ['completed', 'failed', 'interrupted'].includes(outcome)) await this.deliverCompletionNotification(notification, outcome as 'completed' | 'failed' | 'interrupted');
  }
  private async deliverArtifactCall(threadId: string, turnId: string, call: Record<string, unknown>): Promise<void> {
    const itemId = typeof call.id === 'string' && call.id ? call.id : '';
    if (!itemId) { this.store.log('warn', '飞书成品发送请求缺少工具调用标识。'); return; }
    const deliveryId = `${threadId}:${turnId}:${itemId}`;
    const argumentsValue = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments as Record<string, unknown> : {};
    const requested = Array.isArray(argumentsValue.paths) ? argumentsValue.paths : [];
    let delivery = this.store.state.artifacts[deliveryId];
    const source = Object.values(this.store.state.operations).find(item => item.threadId === threadId && item.turnId === turnId);
    if (delivery && delivery.status !== 'registered') return;
    if (!delivery) {
      const recipient = this.notificationRecipient(threadId, source);
      if (recipient && (argumentsValue.to_group === true && !this.store.isGroup(recipient.chatId)
        || !source && this.store.isGroup(recipient.chatId) && argumentsValue.to_group !== true)) return;
      if (!recipient) return;
      delivery = this.store.artifact(deliveryId, {
        threadId, turnId, itemId, chatId: recipient.chatId, actorId: recipient.actorId,
        requestedAt: new Date().toISOString(), paths: requested.filter((item): item is string => typeof item === 'string').slice(0, MAX_ARTIFACTS + 1), status: 'registered',
      });
    }
    if (!this.transport || this.transport.isAvailable?.(delivery.chatId) === false) return;
    if (!this.store.isAuthorized(delivery.chatId, delivery.actorId)) {
      this.store.artifact(deliveryId, { status: 'failed', results: [] });
      this.store.log('warn', '飞书成品未发送：接收账号的授权已经撤销。');
      return;
    }
    this.store.artifact(deliveryId, { status: 'sending' });
    const recipient = { chatId: delivery.chatId, actorId: delivery.actorId };
    const sendOptions = { replyTo: source && this.store.isGroup(recipient.chatId) ? source.id : undefined, canSend: () => this.store.isAuthorized(recipient.chatId, recipient.actorId) };
    const deliveryPaths: unknown[] = delivery.paths;
    const results: ArtifactDeliveryResult[] = [];
    const seen = new Set<string>();
    if (deliveryPaths.length < 1 || deliveryPaths.length > MAX_ARTIFACTS) {
      results.push({ path: '', name: '文件列表', kind: 'file', status: 'failed', error: `一次只能发送 1 到 ${MAX_ARTIFACTS} 个文件` });
    } else for (const value of deliveryPaths) {
      let filePath = typeof value === 'string' ? value.trim() : '';
      let name = filePath ? path.basename(filePath) : '无效路径';
      let kind: 'image' | 'file' = ARTIFACT_IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ? 'image' : 'file';
      try {
        if (!filePath || /[*?]/.test(filePath) || !path.isAbsolute(filePath)) throw new Error('必须使用不含通配符的绝对文件路径');
        const linkInfo = await fs.promises.lstat(filePath);
        if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) throw new Error('不是可发送的普通文件');
        filePath = await fs.promises.realpath(filePath);
        name = path.basename(filePath);
        kind = ARTIFACT_IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ? 'image' : 'file';
        if (seen.has(filePath.toLowerCase())) continue;
        seen.add(filePath.toLowerCase());
        const info = await fs.promises.stat(filePath);
        const limit = kind === 'image' ? MAX_ARTIFACT_IMAGE_BYTES : MAX_ARTIFACT_FILE_BYTES;
        if (info.size <= 0) throw new Error('文件为空');
        if (info.size > limit) throw new Error(`超过 ${limit / 1024 / 1024} MB 上限`);
        if (!this.store.isAuthorized(delivery.chatId, delivery.actorId)) throw new Error('账号或群聊授权已撤销，文件未发送');
        if (this.transport.isAvailable?.(delivery.chatId) === false) throw new Error('机器人连接已断开，文件未发送');
        const messageId = kind === 'image'
          ? await this.transport.sendImage(recipient.chatId, filePath, sendOptions)
          : await this.transport.sendFile(recipient.chatId, filePath, sendOptions);
        results.push({ path: filePath, name, kind, status: 'sent', messageId });
      } catch (error) {
        results.push({ path: filePath, name, kind, status: 'failed', error: errorText(error).slice(0, 200) });
      }
    }
    const sent = results.filter(item => item.status === 'sent').length;
    const failed = results.length - sent;
    const status = failed === 0 ? 'sent' as const : sent === 0 ? 'failed' as const : 'partial' as const;
    this.store.artifact(deliveryId, { status, results });
    if (!this.store.isAuthorized(delivery.chatId, delivery.actorId) || this.transport.isAvailable?.(delivery.chatId) === false) return;
    const detail = results.map(item => `${item.status === 'sent' ? '✓' : '✗'} ${item.name}${item.error ? `：${item.error}` : ''}`).join('\n');
    this.artifactSummaries.add(deliveryId);
    try {
      const summaryMessageId = await this.transport.sendCard(recipient.chatId, {
        title: status === 'sent' ? '成品已发送' : status === 'partial' ? '部分成品发送失败' : '成品发送失败',
        tone: status === 'sent' ? 'green' : status === 'partial' ? 'orange' : 'red',
        text: `${detail}\n\n共 ${results.length} 个，成功 ${sent} 个，失败 ${failed} 个。`,
      }, sendOptions);
      this.store.artifact(deliveryId, { summaryMessageId });
      this.store.log(status === 'sent' ? 'info' : 'warn', `飞书成品发送完成 · 成功 ${sent} · 失败 ${failed} · ${threadId.slice(0, 8)}`);
    } catch (error) {
      this.store.artifact(deliveryId, { status: 'uncertain' });
      throw error;
    } finally { this.artifactSummaries.delete(deliveryId); }
  }
  private isBridgeTurn(threadId: string, turnId: string): boolean {
    if (this.store.isExpiredTurn(threadId, turnId)) return true;
    return Object.values(this.store.state.operations).some(operation => operation.threadId === threadId
      && (operation.turnId === turnId || (!operation.turnId && this.flights.has(operation.id))));
  }
  private async registerCompletionNotification(threadId: string, turnId: string, call: Record<string, unknown>, automatic = false): Promise<CompletionNotification | undefined> {
    if (this.isBridgeTurn(threadId, turnId) || this.store.state.deliveries[`desktop-notification:${threadId}:${turnId}`]) return;
    const recipient = this.notificationRecipient(threadId, undefined, true);
    if (!recipient) return;
    const botAppId = this.store.botForChat(recipient.chatId)?.appId;
    const chatType = this.store.isGroup(recipient.chatId) ? 'group' : 'p2p';
    const toGroup = (call.arguments as { to_group?: boolean } | undefined)?.to_group === true;
    if ((chatType === 'group') !== toGroup || (automatic && toGroup)) return;
    const argumentsValue = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments as Record<string, unknown> : {};
    const summary = typeof argumentsValue.summary === 'string' ? argumentsValue.summary.trim().slice(0, 200) : '';
    let cwd = recipient.cwd;
    let sessionTitle = recipient.title;
    try {
      const info = await this.codex.threadInfo?.(threadId);
      if (automatic && (!info || info.isUserThread === false)) return;
      if (info) { cwd = info.cwd; sessionTitle = info.title; }
    } catch (error) {
      if (automatic) { this.store.log('warn', `桌面自动通知暂时无法读取会话信息：${errorText(error)}`); return; }
      this.store.log('warn', `完成通知暂时无法读取会话信息，将使用已有绑定：${errorText(error)}`);
    }
    if (this.isBridgeTurn(threadId, turnId) || (automatic && !this.store.config.autoNotifyDesktop)) return;
    if (this.store.config.appId !== botAppId || !this.store.botForChat(recipient.chatId)
      || !this.store.isAuthorized(recipient.chatId, recipient.actorId)) return;
    if (!cwd || !path.isAbsolute(cwd)) { this.store.log('warn', 'Codex 请求了飞书完成通知，但无法确认任务所属项目。'); return; }
    const notification = this.store.notification(crypto.randomUUID(), {
      threadId, turnId, chatId: recipient.chatId, actorId: recipient.actorId, botAppId, chatType, cwd,
      title: summary || sessionTitle || `会话 ${threadId.slice(0, 8)}`, sessionTitle, automatic, toGroup,
      requestedAt: new Date().toISOString(), status: 'registered',
    });
    this.store.log('info', `已登记桌面任务完成通知 · ${path.basename(cwd)} · ${threadId.slice(0, 8)}`);
    return notification;
  }
  private notificationRecipient(threadId: string, operation?: { chatId: string; actorId: string }, completion = false, quiet = false): Conversation | undefined {
    const unavailable = (reason: string): undefined => {
      if (!quiet) this.store.log('warn', `${completion ? '飞书完成通知' : '飞书成品'}未发送：${reason} · ${threadId.slice(0, 8)}`);
      return undefined;
    };
    if (threadId && this.store.isExcludedThread(threadId)) return;
    const conversations = Object.values(this.store.state.conversations)
      .filter(item => parseRoute(item.chatId).id.startsWith('oc_'));
    if (operation) {
      const bound = this.store.state.conversations[operation.chatId];
      return bound && this.store.isAuthorized(operation.chatId, operation.actorId) ? { ...bound, actorId: operation.actorId }
        : unavailable('本轮任务原有接收位置已失效或授权已撤销，未改投其他位置。');
    }
    const matches = conversations.filter(item => item.threadId === threadId);
    if (matches.length > 1) return unavailable('任务绑定了多个飞书接收目标，未自动选择群聊或机器人。');
    if (matches.length === 1) {
      const bound = matches[0]!;
      return this.store.isAuthorized(bound.chatId, bound.actorId) ? { ...bound }
        : unavailable('任务绑定接收位置的授权已撤销，未改投其他位置。');
    }
    const known = this.store.state.threadBindings[threadId];
    if (known) {
      const current = this.store.state.conversations[known.chatId];
      return current && this.store.isAuthorized(known.chatId, known.actorId)
        && (known.chatType === 'group' || current.actorId === known.actorId) ? { ...current, ...known, threadId }
        : unavailable('任务历史绑定的接收位置已失效或授权已撤销，未改投其他位置。');
    }
    const targets = this.store.notificationTargets();
    const configured = this.store.config.desktopNotificationTarget;
    if (configured === null) return unavailable(`${targets.length > 1 ? '存在多个已授权的飞书私聊，' : ''}尚未设置默认通知接收位置，请在“对话与通知”中重新选择。`);
    if (configured) {
      const target = targets.find(item => item.chatId === configured.chatId && item.actorId === configured.actorId && item.botAppId === configured.botAppId);
      return target ? { ...this.store.state.conversations[target.chatId]! }
        : unavailable('默认通知接收位置已失效，账号或机器人应用不再匹配；请重新选择，未改投其他位置。');
    }
    if (targets.length === 1) return { ...this.store.state.conversations[targets[0]!.chatId]! };
    return unavailable(targets.length > 1
      ? '存在多个已授权的飞书私聊，尚未设置默认通知接收位置；请在设置中选择。'
      : '当前没有可用且已授权的飞书私聊。');
  }
  private async resolveMessageChannel(message: InboundMessage) {
    const { actorId, chatId } = message;
    const hasName = () => this.store.config.actors?.[actorId]?.name || this.store.config.actors?.[actorId]?.sender;
    if (message.chatType === 'group' && !message.localOnly && !message.senderName && !hasName()) {
      // Limit first-turn latency. A slow lookup can still populate the cache for later turns.
      const wait = (lookup: Promise<unknown>, ms: number) =>
        Promise.race([lookup.catch(() => {}), new Promise(resolve => setTimeout(resolve, ms).unref())]);
      const pending = this.actorLookups.get(actorId);
      if (pending) await wait(pending, 600);
      const client = this.transport;
      if (!hasName() && client?.groupSenderName && !this.closing && this.store.isAuthorized(chatId, actorId, 'group')) {
        await wait(client.groupSenderName(message).then(name => {
          if (name && client === this.transport && !this.closing && !hasName() && this.store.isAuthorized(chatId, actorId, 'group')) {
            this.store.updateActor(actorId, { sender: name });
          }
        }), 1000);
      }
    }
    return messageChannel(message, this.store.config);
  }
  private async deliverCompletionNotification(notification: CompletionNotification, outcome: 'completed' | 'failed' | 'interrupted'): Promise<void> {
    if (notification.status !== 'registered' || this.store.isGroup(notification.chatId) && !notification.toGroup) return;
    if (this.isBridgeTurn(notification.threadId, notification.turnId) || (notification.automatic && !this.store.config.autoNotifyDesktop)) {
      this.store.notification(notification.id, { status: 'cancelled', outcome });
      return;
    }
    if (!this.transport || this.transport.isAvailable?.(notification.chatId) === false) return;
    if (!this.notificationRecipientAuthorized(notification)) return;
    if (!notification.result) {
      const history = await this.codex.history(notification.threadId).catch(() => []);
      const answers = history.filter(item => item.turnId === notification.turnId && item.role === 'assistant');
      const latest = [...answers].reverse();
      const text = (latest.find(item => item.phase === 'final_answer' && item.text.trim())
        ?? latest.find(item => item.phase !== 'commentary' && item.text.trim()))?.text;
      if (text) notification = this.store.notification(notification.id, { result: cleanBridgeText(text) });
    }
    if (this.isBridgeTurn(notification.threadId, notification.turnId) || (notification.automatic && !this.store.config.autoNotifyDesktop)) {
      this.store.notification(notification.id, { status: 'cancelled', outcome }); return;
    }
    if (!this.transport || this.transport.isAvailable?.(notification.chatId) === false || !this.notificationRecipientAuthorized(notification)) return;
    if (notification.automatic && this.store.config.desktopNotificationMode === 'long' && notification.timing?.durationMs === undefined) {
      const timing = await this.codex.turnTiming?.(notification.threadId, notification.turnId).catch(() => undefined);
      if (timing && Object.keys(timing).length) notification = this.store.notification(notification.id, { timing: { ...notification.timing, ...timing } });
    }
    if (this.isBridgeTurn(notification.threadId, notification.turnId) || (notification.automatic && !this.store.config.autoNotifyDesktop)) {
      this.store.notification(notification.id, { status: 'cancelled', outcome }); return;
    }
    if (!this.transport || this.transport.isAvailable?.(notification.chatId) === false || !this.notificationRecipientAuthorized(notification)) return;
    if (notification.automatic && this.store.config.desktopNotificationMode === 'long') {
      const duration = turnDuration(notification.timing);
      if (duration === undefined || duration <= this.store.config.desktopNotificationMinMinutes * 60_000) {
        this.store.notification(notification.id, { status: 'skipped', skipReason: duration === undefined ? 'timing-unavailable' : 'short', outcome });
        if (duration === undefined) this.store.log('warn', `未发送桌面自动通知：无法确认本轮任务耗时 · ${notification.threadId.slice(0, 8)}`);
        return;
      }
    }
    const deliveryKey = `desktop-notification:${notification.threadId}:${notification.turnId}`;
    if (!this.store.claimDelivery(deliveryKey)) return;
    const labels = outcome === 'completed'
      ? { title: '桌面任务已完成', state: '已完成', tone: 'green' as const }
      : outcome === 'failed' ? { title: '桌面任务未完成', state: '执行失败', tone: 'red' as const }
        : { title: '桌面任务已停止', state: '已停止', tone: 'orange' as const };
    const saved = notification.result ? this.recordResult(notification.chatId, notification.actorId, notification.threadId, notification.turnId,
      notification.cwd, notification.result, notification.sessionTitle || notification.title) : undefined;
    const summary = saved && excerpt(saved.text);
    try {
      const messageId = await this.transport.sendCard(notification.chatId, {
        title: labels.title, tone: labels.tone,
        text: `任务：${notification.title}\n项目：${path.basename(notification.cwd)}${notification.sessionTitle && notification.sessionTitle !== notification.title ? `\n会话：${notification.sessionTitle}` : ''}\n状态：${labels.state}${summary ? `\n\n${summary}${summary !== saved?.text ? '\n（摘要）' : ''}` : ''}`,
        buttons: [...(this.store.isGroup(notification.chatId) ? [] : [{ label: '切换到此会话', command: '/notification ' + notification.id, primary: true }]),
          ...(saved && summary !== saved.text ? [{ label: '查看完整回复', command: '/result ' + saved.id }] : [])]
      }, { canSend: () => this.notificationRecipientAuthorized(notification) });
      if (saved) this.linkResult(saved, messageId);
      this.store.finishDelivery(deliveryKey, 'sent');
      this.store.notification(notification.id, { status: 'sent', outcome, completedAt: new Date().toISOString(), messageId });
      this.store.log('info', `桌面任务完成通知已发送 · ${path.basename(notification.cwd)} · ${notification.threadId.slice(0, 8)}`);
    } catch (error) {
      this.store.finishDelivery(deliveryKey, 'uncertain');
      this.store.notification(notification.id, { status: 'uncertain', outcome, completedAt: new Date().toISOString() });
      throw error;
    }
  }
  subscribe(listener: (event: BridgeEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: BridgeEvent): void { for (const listener of this.listeners) { try { listener(event); } catch { /* Views cannot stop work. */ } } }
  async watch(chatId: string): Promise<void> {
    const conversation = this.store.state.conversations[chatId];
    if (conversation && this.pendingNewThreads.has(`${chatId}:${conversation.revision ?? 0}`)) return;
    const threadId = conversation?.threadId;
    if (threadId) await this.codex.watch?.(threadId);
  }
  submit(message: InboundMessage): Promise<void> {
    const pending = this.submissionPromises.get(message.id);
    if (pending) return pending;
    const promise = new Promise<void>((resolve, reject) => {
      const finish = () => { this.accepting.delete(message.id); this.submissionPromises.delete(message.id); resolve(); };
      const fail = (error: unknown) => { this.accepting.delete(message.id); this.submissionPromises.delete(message.id); reject(error); };
      this.accepting.set(message.id, { resolve: finish, reject: fail });
      queueMicrotask(() => { void this.receive(message).then(finish, fail); });
    });
    this.submissionPromises.set(message.id, promise);
    return promise;
  }
  hasActiveWork(): boolean { return this.notificationEvents.size > 0 || this.flights.size > 0 || [...this.queues.values()].some(queue => queue.active) || this.conversations().some(item => item.busy); }
  async stopActor(actorId: string, botId = DEFAULT_BOT_ID): Promise<void> {
    const targets = new Set<string>();
    for (const flight of this.flights.values()) if (flight.message.actorId === actorId && parseRoute(flight.message.chatId).botId === botId) {
      if (flight.queue.cancelled) continue;
      flight.queue.cancelled = true;
      flight.queue.workspaceCancel?.();
      if (flight.target.threadId) targets.add(flight.target.threadId);
    }
    for (const item of Object.values(this.store.state.conversations)) if (item.actorId === actorId && parseRoute(item.chatId).botId === botId && this.queues.has(item.chatId)) await this.stop(item.chatId);
    for (const request of this.requests.values()) if (request.actorId === actorId && parseRoute(request.chatId).botId === botId) this.resolveRequest(request, { decision: 'decline', answers: {} }, '账号授权已撤销');
    await Promise.all([...targets].map(id => this.codex.stop(id)));
  }
  private async assertMessageMayWrite(message: InboundMessage): Promise<void> {
    const checkActor = () => {
      if (!this.store.isAuthorized(message.chatId, message.actorId, message.chatType)) throw new UserError('账号或群聊的授权已撤销，消息没有发送。', 403);
    };
    checkActor();
    await this.discovery.assertCanWrite?.();
    checkActor();
  }
  private boundBusy(conversation: Conversation): boolean {
    return Boolean(this.queues.get(conversation.chatId)?.active || (conversation.threadId && this.runtimeStates.get(conversation.threadId)?.busy)
      || [...this.flights.values()].some(flight => flight.target.chatId === conversation.chatId && flight.target.revision === conversation.revision && flight.target.threadId === conversation.threadId));
  }
  private latestReplyDelivery(conversation: Conversation) {
    const operation = Object.values(this.store.state.operations).reverse().filter(item => item.source === 'feishu'
      && item.chatId === conversation.chatId && item.cwd === conversation.cwd && item.threadId === conversation.threadId
      && (conversation.threadId !== undefined || item.revision === (conversation.revision ?? 0)))
      .sort((a, b) => b.at.localeCompare(a.at))[0];
    if (!operation) return;
    const suffix = `${operation.chatId}:${operation.threadId ?? ''}:${operation.turnId ?? operation.id}`;
    const result = this.store.state.deliveries[suffix];
    if (result) return { ...result, kind: '回复' };
    const error = this.store.state.deliveries[`error:${suffix}`];
    if (error) return { ...error, kind: '异常提示' };
    return;
  }

  conversations() {
    return Object.values(this.store.state.conversations).map((item) => ({
      ...item, revision: item.revision ?? 0, busy: this.boundBusy(item), queued: this.queues.get(item.chatId)?.items.length ?? 0,
      botId: parseRoute(item.chatId).botId, botName: this.store.botForChat(item.chatId)?.name ?? '已移除机器人',
      rawChatId: parseRoute(item.chatId).id, chatType: this.store.isGroup(item.chatId) ? 'group' as const : 'p2p' as const,
      activeTurnId: item.threadId ? this.runtimeStates.get(item.threadId)?.turnId : undefined,
      progress: item.threadId && this.runtimeStates.get(item.threadId)?.busy ? this.runtimeStates.get(item.threadId)?.progress : undefined,
      startedAt: item.threadId && this.runtimeStates.get(item.threadId)?.busy ? this.runtimeStates.get(item.threadId)?.startedAt : undefined,
      lastActivityAt: item.threadId && this.runtimeStates.get(item.threadId)?.busy ? this.runtimeStates.get(item.threadId)?.lastActivityAt : undefined
    })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  pendingRequests() {
    return [...this.requests.values()].map(({ resolve, timer, valid, cancel, ...item }) => item);
  }
  shutdownState() {
    // Native tasks are checked separately by the host. A cached desktop busy
    // flag is not an additional source of truth for the bridge's own workload.
    const owned = (chatId: string) => Boolean(this.queues.get(chatId)?.active
      || [...this.flights.values()].some(flight => flight.message.chatId === chatId));
    return { activeWork: this.notificationEvents.size > 0
      || this.flights.size > 0 || [...this.queues.values()].some(queue => queue.active),
      conversations: this.conversations().map(item => ({ ...item, busy: owned(item.chatId) })), pendingRequests: this.pendingRequests() };
  }
  async history(chatId: string): Promise<{ messages: ChatMessage[]; source: string; threadId?: string }> {
    const conversation = this.store.state.conversations[chatId];
    const messages = [...(this.store.state.history[chatId] ?? [])];
    if (conversation?.threadId) for (const item of this.streamed.get(conversation.threadId)?.values() ?? []) {
      const index = messages.findIndex(message => message.id === item.id);
      if (index >= 0) messages[index] = item;
      else if (item.text) messages.push(item);
    }
    const fallback = { messages, source: 'bridge', threadId: conversation?.threadId };
    if (!conversation?.threadId) return fallback;
    if (this.pendingNewThreads.has(`${chatId}:${conversation.revision ?? 0}`)) return fallback;
    const threadId = conversation.threadId;
    const key = `${threadId}:${conversation.updatedAt}`;
    const cached = this.historyCache.get(chatId);
    if (cached?.key === key && cached.until > Date.now()) return cached.promise;
    const entry = { key, until: Date.now() + 1_000, promise: undefined as unknown as Promise<{ messages: ChatMessage[]; source: string; threadId?: string }> };
    const promise = this.codex.history(threadId).then((history) => {
      const messages: ChatMessage[] = history.map((item, index) => ({
        id: item.id ?? `${threadId}:${index}`, role: item.role, turnId: item.turnId, phase: item.phase,
        text: item.role === 'user' ? cleanBridgeText(item.text) : item.text,
        at: item.at || ''
      }));
      if (!messages.length) messages.push(...fallback.messages);
      for (const item of this.streamed.get(threadId)?.values() ?? []) {
        const index = messages.findIndex(message => message.id === item.id);
        if (index >= 0) messages[index] = item;
        else if (item.text) messages.push(item);
      }
      return { messages, source: 'codex', threadId };
    }).catch((error) => {
      if (isThreadInitializationRace(errorText(error))) entry.until = Date.now() + 100;
      return fallback;
    });
    entry.promise = promise;
    this.historyCache.set(chatId, entry);
    return promise;
  }
  async receive(message: InboundMessage): Promise<void> {
    return this.origin.run(message, () => this.receiveMessage(message));
  }
  async groupContext(threadId: string, turnId: string, signal?: AbortSignal): Promise<string> {
    const transport = this.transport;
    const active = () => {
      if (this.closing || signal?.aborted || this.transport !== transport) return;
      // A desktop continuation may share the thread, but never its Feishu task.
      const matches = [...this.flights.values()].filter(({ message, target, queue }) => {
        const op = this.store.state.operations[message.id];
        return !queue.cancelled && !queue.waiting && !message.localOnly && message.chatType === 'group'
          && op?.source === 'feishu' && op.status === 'submitted' && op.threadId === threadId && op.turnId === turnId
          && target.threadId === threadId && this.isCurrentTarget(target)
          && this.store.state.conversations[message.chatId]?.threadId === threadId
          && this.store.isAuthorized(message.chatId, message.actorId, 'group');
      });
      // Follow the newest accepted steer only if all senders and chats agree.
      const latest = matches.at(-1);
      if (latest && matches.every(f => f.message.chatId === latest.message.chatId && f.message.actorId === latest.message.actorId)) return latest;
    };
    const flight = active();
    if (!flight || !transport?.groupContext) throw new UserError('当前没有可读取背景的飞书群聊任务。', 403);
    if (flight.contextRead) throw new UserError('本次提问已读取过群聊背景。', 409);
    flight.contextRead = true;
    const { message } = flight;
    const at = message.at ?? this.store.state.operations[message.id]!.at;
    const text = await transport.groupContext({ ...message, at }).catch(() => {
      throw new UserError('群聊背景暂不可用，请直接引用相关消息。', 503);
    });
    if (active() !== flight) throw new UserError('群聊任务或授权已变化。', 403);
    return text;
  }
  private readonly actorLookups = new Map<string, Promise<boolean>>();
  async refreshActor(id: string, force = false): Promise<boolean> {
    const client = this.transport;
    if (!client?.userInfo || !/^ou_[\w-]+$/.test(id)) return false;
    const old = this.store.config.actors?.[id];
    if (!force && Date.now() - (old?.refreshedAt ?? 0) < 86_400_000) return !!old?.name;
    const pending = this.actorLookups.get(id);
    if (pending) return pending;
    const lookup = (async () => {
      let info;
      try { info = await client.userInfo!(id); } catch { /* Optional directory scope. Keep cached names. */ }
      if (client !== this.transport || this.closing) return false;
      const name = info?.name?.trim().slice(0, 100);
      const avatar = info?.avatar?.startsWith('https://') ? info.avatar : undefined;
      this.store.updateActor(id, { ...(name && { name }), ...(avatar && { avatar }), refreshedAt: Date.now() });
      return !!name;
    })();
    this.actorLookups.set(id, lookup);
    try { return await lookup; } finally { this.actorLookups.delete(id); }
  }

  private titleUpdates = new Map<string, Promise<boolean>>();
  private async renameThread(id: string, title: string, resetting = false): Promise<boolean> {
    const update = (this.titleUpdates.get(id) ?? Promise.resolve()).then(async () => {
      if (!this.codex.nameThread) {
        if (resetting) this.store.log('warn', `历史会话改名失败 · ${id.slice(0, 8)} · 当前 Codex 不支持改名`);
        return false;
      }
      try { await this.codex.nameThread(id, title); return true; }
      catch (error) {
        let reason = errorText(error);
        if (resetting && error instanceof CodexRpcError && this.codex.threadInfo) {
          try { await this.codex.threadInfo(id); }
          catch (readError) {
            if (confirmedMissingThread(id, error, readError)) return true;
            reason += ' · 复核失败 · ' + errorText(readError);
          }
        }
        this.store.log('warn', `未能同步 Codex 会话名称 · ${id.slice(0, 8)} · ${reason}`);
        return false;
      }
    });
    this.titleUpdates.set(id, update);
    try { return await update; }
    finally { if (this.titleUpdates.get(id) === update) this.titleUpdates.delete(id); }
  }
  private groupTitle(chatId: string) { return '[群聊] ' + this.store.groupName(chatId); }
  async syncGroupTitle(chatId: string) {
    const c = this.store.state.conversations[chatId];
    const id = c?.threadId;
    if (!c || !id || !this.store.isGroup(chatId)) return;
    const title = this.groupTitle(chatId);
    if (c.syncedTitle === title && c.title === title) return;
    c.title = title;
    this.store.rememberThread(c);
    this.store.save();
    const ok = await this.renameThread(id, title);
    if (ok && c.threadId === id && c.title === title && !this.closing) {
      c.syncedTitle = title;
      this.store.save();
    }
  }
  groupSessions() {
    return Object.fromEntries(Object.values(this.store.state.conversations)
      .filter(c => c.chatType === 'group' && c.threadId)
      .map(c => [c.chatId, { threadId: c.threadId!, createdAt: c.threadCreatedAt, cwd: c.cwd, busy: this.boundBusy(c) }]));
  }
  checkGroupWorkspaceChange() {
    if (Object.values(this.store.state.conversations).some(c => c.chatType === 'group' && !c.threadId && this.boundBusy(c))) {
      throw new UserError('群会话正在创建，请稍后再更改群聊默认目录。', 409);
    }
  }
  async resetGroups(expected: Record<string, string>, workspace?: string) {
    const entries = Object.entries(expected);
    for (const [chat, id] of entries) {
      const c = this.store.state.conversations[chat];
      if (!c || !id || c.chatType !== 'group' || c.threadId !== id || this.changingContext.has(chat)) {
        throw new UserError('群会话已变化，请刷新后重试。', 409);
      }
      if (this.boundBusy(c) || [...this.flights.values()].some(f => f.message.chatId === chat)) {
        throw new UserError(this.store.groupName(chat) + ' 仍有任务，完成后再重置。', 409);
      }
    }
    const cwd = this.validateWorkspace(workspace ?? this.store.config.groupWorkspace ?? this.store.config.defaultWorkspace);
    if (workspace) {
      this.checkGroupWorkspaceChange();
      this.store.saveConfig({ groupWorkspace: cwd });
    }
    const now = new Date();
    const stamp = localTimestamp(now);
    const archived: { chat: string; id: string; title: string }[] = [];
    for (const [chat, id] of entries) {
      const c = this.store.state.conversations[chat]!;
      const title = '[历史群聊] ' + this.store.groupName(chat) + ' · ' + stamp;
      this.store.rememberThread(c);
      this.store.state.threadBindings[id]!.title = title;
      archived.push({ chat, id, title });
      Object.assign(c, { threadId: undefined, threadCreatedAt: undefined, syncedTitle: undefined, cwd,
        revision: (c.revision ?? 0) + 1, title: '新会话', preview: '', updatedAt: now.toISOString() });
      this.store.state.history[chat] = [];
      this.historyCache.delete(chat);
    }
    this.store.save();
    const failed: string[] = [];
    await Promise.all(archived.map(async ({ chat, id, title }) => {
      void this.codex.unwatch?.(id).catch(() => {});
      if (!await this.renameThread(id, title, true)) failed.push(this.store.groupName(chat));
    }));
    return { ok: true, warning: failed.length ? '已重置，以下群的历史会话未能改名，原记录已保留。' + failed.join('、') : undefined };
  }
  private groupSync?: { client: FeishuTransport; changed: Set<string>; work: Promise<ReturnType<Bridge['applyGroupChanges']>> };
  cancelGroupSync() { this.groupSync = undefined; }
  private applyGroupChanges(items: GroupInfo[], removed: Set<string>, fullSync = false, joinedAt?: number) {
    const threads = [...removed].map(id => this.store.state.conversations[id]?.threadId);
    const { added, updated, removed: count, changed } = this.store.applyGroupChanges(items, removed, fullSync, joinedAt);
    for (const id of removed) this.historyCache.delete(id);
    for (const id of threads) if (id) void this.codex.unwatch?.(id).catch(() => {});
    for (const id of changed) void this.syncGroupTitle(id).catch(() => {});
    const changes = [added && `新增 ${added} 个群`, count && `移除 ${count} 个群`, updated && `更新 ${updated} 个群`].filter(Boolean);
    return { ok: true, added, removed: count, updated, message: changes.length ? '同步完成，' + changes.join('，') : '群聊已是最新' };
  }
  async syncGroups() {
    const client = this.transport;
    if (this.closing || !client?.listGroups) throw new UserError('请连接飞书后再同步群聊。', 503);
    if (this.groupSync?.client === client) return this.groupSync.work;
    const known = this.store.knownGroups();
    // A membership event arriving mid-pagination is newer than this snapshot.
    const changed = new Set<string>();
    const work = (async () => {
      let groups = await client.listGroups!();
      const removed = new Set(known);
      for (const g of groups) if (!g.dissolved) removed.delete(g.chatId);
      // Confirm any disappearance with a second complete read before changing permissions.
      if (removed.size && !this.closing && this.transport === client && this.groupSync?.changed === changed) {
        groups = await client.listGroups!();
        for (const g of groups) if (!g.dissolved) removed.delete(g.chatId);
      }
      if (this.closing || this.transport !== client || this.groupSync?.changed !== changed) throw new UserError('飞书连接已变化，请重新同步群聊。', 409);
      for (const id of changed) removed.delete(id);
      return this.applyGroupChanges(groups.filter(g => !g.dissolved && !changed.has(g.chatId)), removed, true);
    })();
    this.groupSync = { client, changed, work };
    try { return await work; }
    finally { if (this.groupSync?.work === work) this.groupSync = undefined; }
  }
  async groupEvent(event: GroupEvent) {
    const { chatId, kind, eventId, at } = event;
    if (this.closing || !/^oc_[\w-]+$/.test(chatId)) return;
    const state = this.store.state;
    if (eventId && !this.store.claim('group-event:' + eventId)) return;
    if (at && at < (state.groupEventTimes?.[chatId] ?? 0)) return;
    if (kind === 'updated' && state.departedGroupNames?.[chatId]) return;
    if (at) (state.groupEventTimes ??= {})[chatId] = at;
    this.groupSync?.changed.add(chatId);
    if (kind === 'removed' || kind === 'disbanded') {
      this.applyGroupChanges([], new Set([chatId]));
      return;
    }
    const previous = this.store.config.groups?.[chatId];
    // A new join can be the only event delivered after an offline removal.
    if (kind === 'added' && at && previous?.mode === 'all' && at > (previous.enabledAt ?? 0)) {
      this.applyGroupChanges([], new Set([chatId]));
    }
    this.applyGroupChanges([event], new Set(), false, kind === 'added' ? at : undefined);
    if (!event.avatar || !event.name) await this.refreshGroup(chatId, true);
  }
  async refreshGroup(chatId: string, force = false) {
    const client = this.transport;
    const old = this.store.config.groups?.[chatId];
    if (!client?.groupInfo || this.store.state.departedGroupNames?.[chatId] || !force && Date.now() - (old?.refreshedAt || 0) < 86_400_000) return;
    const current = () => client === this.transport && !this.closing && old === this.store.config.groups?.[chatId]
      && !this.store.state.departedGroupNames?.[chatId];
    try {
      const info = await client.groupInfo(chatId);
      if (current()) this.store.updateGroup(chatId, {
        name: info.name?.trim().slice(0, 100) || old?.name, avatar: info.avatar?.startsWith('https://') ? info.avatar : old?.avatar, refreshedAt: Date.now()
      });
    } catch {
      if (!current()) return;
      this.store.updateGroup(chatId, { refreshedAt: Date.now() });
      this.store.log('warn', '群信息暂不可用，可检查 im:chat:read 或设置本地备注。');
    }
    if (client === this.transport) await this.syncGroupTitle(chatId);
  }
  async refreshGroups() {
    const client = this.transport;
    const actors = new Set([...this.store.config.allowedActors, ...this.store.state.pendingActors.map(a => a.actorId),
      ...Object.values(this.store.state.operations).filter(o => o.source === 'feishu').map(o => o.actorId)]);
    if (this.store.config.adminId) actors.add(this.store.config.adminId);
    for (const actor of actors) {
      if (client !== this.transport || this.closing) return;
      await this.refreshActor(actor);
    }
    for (const chat of Object.keys(this.groupSessions())) {
      if (client !== this.transport || this.closing) return;
      await this.syncGroupTitle(chat);
    }
    if (!client?.listGroups) for (const id of this.store.knownGroups()) await this.refreshGroup(id);
  }
  private async groupAccess(message: InboundMessage): Promise<boolean> {
    const { actorId, chatId, actionMessageId, id } = message;
    if (this.store.state.departedGroupNames?.[chatId]) return true;
    const config = this.store.config;
    if (message.at && Date.parse(message.at) < (config.groups?.[chatId]?.joinedAt ?? 0)) return true;
    const enabled = this.store.isAuthorized(chatId, actorId, 'group');
    const text = message.text.trim().toLowerCase();
    const management = /^\/(enable|disable|skip)(?:\s|$)/.test(text);
    if (actionMessageId && (management || !enabled)) return true;
    if (enabled && !management) {
      if (!actionMessageId) void this.refreshGroup(chatId);
      return false;
    }
    if (!this.store.claim(id)) return true;
    const admin = isBotAdmin(config, actorId);
    const reply = (content: string) => this.transport?.sendText(chatId, content, { replyTo: id });
    if (admin && (text === '/enable' || text === '/disable')) {
      const allow = text === '/enable';
      if (enabled !== allow) this.store.authorizeGroup(DEFAULT_BOT_ID, chatId, allow);
      this.groupSync?.changed.add(chatId);
      void this.refreshGroup(chatId);
      await reply(allow ? '本群已启用，所有群成员都可以 @我 提交任务。'
        : enabled ? '本群已停用，已取消排队任务并请求停止执行。' : '本群尚未启用。');
    } else if (!enabled) {
      if (this.store.pendingGroup(DEFAULT_BOT_ID, chatId, actorId)) {
        void this.refreshGroup(chatId);
        await reply('本群尚未启用 Codex，请联系机器人管理员授权。');
      }
    } else if (!admin) {
      await reply('只有机器人管理员可以启用或停用本群。');
    }
    return true;
  }
  private resultFor(chatId: string, actorId: string, id?: string) {
    return Object.values(this.store.state.results).find(r => r.chatId === chatId && r.appId === this.store.config.appId
      && (!id || r.id === id) && (this.store.isGroup(chatId) || r.actorId === actorId));
  }
  private recordResult(chatId: string, actorId: string, threadId: string, turnId: string, cwd: string,
    text: string, title: string, sourceId?: string) {
    const prior = Object.values(this.store.state.results).find(r => r.chatId === chatId && r.threadId === threadId && r.turnId === turnId);
    if (prior) return prior;
    const saved: SavedResult = { id: crypto.randomUUID(), at: new Date().toISOString(), appId: this.store.config.appId,
      chatId, actorId, threadId, turnId, cwd, text, title, sourceId, messageIds: [] };
    this.store.saveResult(saved);
    return saved;
  }
  private linkResult(row: SavedResult, id: string) {
    if (row.messageIds.includes(id)) return;
    row.messageIds.push(id);
    this.store.save();
  }
  private async replyTarget(message: InboundMessage, target: Conversation) {
    if (!message.replyTo) return target;
    if ([...this.finishedRequests.values()].some(r=>r.messageId === message.replyTo)) throw new UserError('问题已处理或过期。');
    const row = Object.values(this.store.state.results).find(r => r.messageIds.includes(message.replyTo!));
    if (this.store.isGroup(message.chatId)) {
      if (row && !this.resultFor(message.chatId, message.actorId, row.id)) throw new UserError('无法引用其他聊天的内容。');
      // The quote supplies input only. Never resume its original group thread.
      if (message.quoteError) throw new UserError(message.quoteError);
      if (!message.quoteUnavailable) message.quotedText ??= row?.text.slice(0, 12_000);
      if (message.quoteUnavailable || (message.mentionOnly && !message.quotedText?.trim())) {
        throw new UserError('引用的消息已撤回或无法读取，请补充原文后再 @我。');
      }
      return target;
    }
    if (!row) {
      if (message.quotedBot || Object.values(this.store.state.notifications).some(n => n.messageId === message.replyTo)) {
        throw new UserError('无法确认原回复的会话，请通过 /session 选择后重新发送。');
      }
      return target;
    }
    if (!this.resultFor(message.chatId, message.actorId, row.id)) throw new UserError('无法继续其他聊天的任务。');
    if (row.threadId === target.threadId) return target;
    const binding = this.store.state.threadBindings[row.threadId];
    if ((binding && binding.chatId !== message.chatId)
      || this.store.isExcludedThread(row.threadId)) throw new UserError('该回复已无法续聊，请选择本聊天的会话。');
    message.temporary = true;
    return { ...target, title: row.title, cwd: row.cwd, threadId: row.threadId, revision: -1 };
  }
  private async showQuestion(request: PendingRequest) {
    const index = request.index ?? 0;
    const question = request.questions?.[index];
    const approval = request.kind === 'approval';
    const buttons = approval ? [{ label: '同意', command: '/approve ' + request.id, primary: true }, { label: '拒绝', command: '/reject ' + request.id }]
      : question?.options?.map((option, i) => ({ label: excerpt(option.label, 34), command: '/choice ' + request.id + ' ' + index + ' ' + i }));
    const text = [request.text, question?.question, ...((question?.options || []).map(o => o.label + (o.description ? ' · ' + o.description : ''))),
      approval ? '' : '点击选项或引用这张卡片回答。群里请同时 @我。'].filter(Boolean).join('\n\n');
    const card: MessageCard = { title: request.title + ((request.questions?.length || 0) > 1 ? ' · ' + (index+1) + '/' + request.questions!.length : ''),
      text: excerpt(text, 3800), tone: 'orange', buttons };
    const canSend = () => this.requests.get(request.id) === request && this.store.isAuthorized(request.chatId, request.actorId);
    const replyTo = this.store.isGroup(request.chatId) ? request.operationId : undefined;
    const id = await this.transport?.sendCard(request.chatId, card, { replyTo, canSend });
    if (id && canSend() && request.index === index) request.messageId = id;
    else if (id && this.store.isAuthorized(request.chatId, request.actorId)) await this.transport?.updateCard(id, { title: '请求已处理', text: request.text });
  }
  private async answerStep(message: InboundMessage, req: PendingRequest, value: string, index: number) {
    if (req.kind !== 'question' || req.actorId !== message.actorId || req.chatId !== message.chatId || req.index !== index ||
        !req.questions?.[index] || !value.trim() || (req.valid && !req.valid())) throw new UserError('问题不属于当前账号或已失效。', 403);
    req.partial ??= {};
    req.partial[req.questions[index]!.id] = { answers: [value.trim()] };
    req.index++;
    if (req.index === req.questions.length) return this.answer(req.id, { answers: req.partial }, message);
    const old = req.messageId;
    req.messageId = undefined;
    if (old) await this.transport?.updateCard(old, { title: '已记录', text: req.questions[index]!.question }).catch(() => {});
    await this.showQuestion(req);
  }
  private async receiveMessage(message: InboundMessage): Promise<void> {
    if (this.closing) return;
    if (message.localOnly && message.chatId !== 'local-preview') {
      const current = this.store.state.conversations[message.chatId];
      if (!current) throw new UserError('这条飞书对话不存在，请刷新页面。', 404);
      if (current.actorId !== message.actorId || !this.store.isAuthorized(message.chatId, current.actorId)) throw new UserError('这条飞书对话的账号或群聊尚未授权。', 403);
    }
    if (!message.localOnly && (message.chatType === 'group' || this.store.isGroup(message.chatId))) {
      message.chatType = 'group';
      if (await this.groupAccess(message)) return;
    }
    if (!message.localOnly && /^ou_[\w-]+$/.test(message.actorId)) {
      if (message.senderName && this.store.config.actors?.[message.actorId]?.sender !== message.senderName) {
        this.store.updateActor(message.actorId, { sender: message.senderName });
      }
      void this.refreshActor(message.actorId).catch(() => {});
    }
    const route = parseRoute(message.chatId);
    const menuKey = conversationKey(route.botId, message.actorId);
    if (route.id === message.actorId) {
      const saved = Object.values(this.store.state.conversations).filter((item) => item.actorId === message.actorId && parseRoute(item.chatId).botId === route.botId && parseRoute(item.chatId).id.startsWith('oc_') && !this.store.isGroup(item.chatId)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (saved) message = { ...message, chatId: saved.chatId };
    } else if (message.chatType !== 'group' && route.id.startsWith('oc_') && !this.store.state.conversations[message.chatId]) {
      const menuConversation = this.store.state.conversations[menuKey];
      if (menuConversation) {
        this.store.state.conversations[message.chatId] = { ...menuConversation, chatId: message.chatId };
        this.store.state.history[message.chatId] = this.store.state.history[menuKey] ?? [];
        delete this.store.state.conversations[menuKey];
        delete this.store.state.history[menuKey];
        this.store.save();
      }
    }
    const initial = this.store.state.conversations[message.chatId];
    if (initial) this.checkRevision(initial, message.expectedRevision);
    if (message.expectedThreadId !== undefined && initial?.threadId !== message.expectedThreadId) throw new UserError('当前任务已切换，请刷新后重新发送。', 409);
    const allowed = this.store.isAuthorized(message.chatId, message.actorId, message.chatType);
    if (allowed && message.chatType === 'group' && !message.localOnly && message.mentionOnly && !message.replyTo) {
      if (!this.store.claim(message.id)) return;
      await this.transport?.sendText(message.chatId, '我在。请在 @我 后写上问题，或发送 @我 /help 查看命令。', { replyTo: message.id });
      return;
    }
    const receiptTarget = allowed ? { ...this.store.conversation(message.chatId, message.actorId, undefined, message.chatType) } : undefined;
    if (allowed && !/^\/[a-z]+(?:\s|$)/i.test(message.text.trim())) {
      try { await this.assertMessageMayWrite(message); }
      catch (error) {
        if (message.localOnly) throw error;
        await this.reply(message.chatId, errorText(error), '暂时无法发送');
        return;
      }
      // UI writes carry the displayed revision; reject a stale view after a slow guard.
      this.checkRevision(this.store.conversation(message.chatId), message.expectedRevision);
    }
    if (!this.store.claim(message.id)) return;
    if (!this.store.isAuthorized(message.chatId, message.actorId, message.chatType)) {
      if (message.chatType === 'group' || this.store.isGroup(message.chatId)) return;
      if (this.store.pendingActor(message.actorId, message.chatId)) {
        await this.transport?.sendText(message.chatId, '请先在本机管理页授权这个飞书账号。');
        this.store.log('warn', `收到待授权账号的访问请求：${message.actorId}`);
      }
      return;
    }
    const savedConversation = this.store.conversation(message.chatId, message.actorId, undefined, message.chatType);
    // Group membership is not ownership. Each operation captures its own authorized sender.
    savedConversation.actorId = message.actorId;
    try {
      if (message.replyTo) {
        const request = [...this.requests.values()].find(r => r.messageId === message.replyTo);
        if (request) return await this.answerStep(message, request, message.text, request.index ?? 0);
      }
      const command = /^\/([a-z]+)(?:\s+([\s\S]*))?\s*$/i.exec(message.text.trim());
      if (command) {
        await this.command(message, command[1]!.toLowerCase(), command[2]?.trim() ?? '');
        return;
      }
      const askQuote = message.chatType === 'group' && message.mentionOnly && message.replyTo;
      if (!askQuote && !message.text.trim() && !message.images?.length && !message.files?.length) return;
      if (this.changingContext.has(message.chatId)) throw new UserError('正在切换项目或会话，请稍后重新发送。');
      const target = await this.replyTarget(message, receiptTarget ?? { ...this.store.conversation(message.chatId) });
      // Resolve commands and pending answers only from the sender's own text, never from the quote.
      if (askQuote) message = { ...message, text: message.quotedText! };
      if (message.chatType === 'group' && !this.isCurrentTarget(target)) throw new UserError('群会话已重置，请重新发送。');
      target.actorId = message.actorId;
      this.validateWorkspace(target.cwd);
      if (!target.threadId) target.title = this.store.isGroup(message.chatId) ? this.groupTitle(message.chatId) : excerpt(message.text.trim().replace(/\s+/g,' ') || '附件任务', 80);
      this.store.operation(message.id, { chatId: message.chatId, actorId: message.actorId, sender: message.senderName, request: message.text || '[附件]', summary: excerpt(message.text, 120), cwd: target.cwd, threadId: target.threadId, revision: target.revision ?? 0, source: message.localOnly || message.chatId === 'local-preview' ? 'management' : 'feishu', status: 'received' });
      this.accepting.get(message.id)?.resolve();
      if (this.codex.supportsSteering || this.store.isGroup(message.chatId)) {
        if (!message.temporary) this.store.message(message.chatId, 'user', message.text || '[附件]', target.revision ?? 0);
        await this.runConcurrent(message, target);
        return;
      }
      const queue = this.queues.get(message.chatId) ?? { active: false, cancelled: false, items: [] };
      this.queues.set(message.chatId, queue);
      if (queue.items.length >= 5) throw new UserError('当前排队消息较多，请等回复后继续，或发送 /stop 停止。');
      this.store.message(message.chatId, 'user', message.text || '[附件]', target.revision ?? 0);
      const completion = new Promise<void>((resolve) => queue.items.push({ message, target, resolve }));
      if (queue.active) await this.reply(message.chatId, '消息已排队，会在当前回复完成后继续。', undefined, undefined, message.localOnly);
      else void this.drain(message.chatId, queue);
      await completion;
    } catch (error) {
      this.accepting.get(message.id)?.reject(error);
      if (this.store.state.operations[message.id]?.status === 'received') this.store.operation(message.id, { status: 'failed', error: errorText(error) });
      await this.reply(message.chatId, errorText(error), '操作未完成', undefined, message.localOnly);
      this.store.log('warn', errorText(error));
    }
  }
  private async drain(chatId: string, queue: Queue): Promise<void> {
    queue.active = true;
    while (queue.items.length && !this.closing) {
      const work = queue.items.shift()!;
      queue.cancelled = false;
      // Legacy standalone runtimes serialize because each turn owns an app-server.
      if (!work.target.threadId && work.target.revision === this.store.conversation(chatId).revision) work.target.threadId = this.store.conversation(chatId).threadId;
      queue.current = this.run(work.message, queue, work.target);
      try { await queue.current; } catch (error) { this.store.log('error', errorText(error)); }
      finally {
        work.resolve(); queue.current = undefined; queue.threadId = undefined;
      }
    }
    queue.active = false;
    this.queues.delete(chatId);
  }
  private async runConcurrent(message: InboundMessage, target: Conversation): Promise<void> {
    const queue: Queue = { active: true, cancelled: false, items: [] };
    const key = `${message.chatId}:${target.revision ?? 0}`;
    const creating = !target.threadId ? this.creatingThreads.get(key) : undefined;
    const initializesThread = !target.threadId && !creating;
    let ready!: (threadId: string | undefined) => void;
    const threadReady = new Promise<string | undefined>(resolve => { ready = resolve; });
    if (initializesThread) {
      this.creatingThreads.set(key, threadReady);
      this.pendingNewThreads.add(key);
    }
    this.flights.set(message.id, { message, target, queue });
    this.emit({ type: 'state', chatId: message.chatId });
    try {
      const group = this.store.isGroup(message.chatId);
      if (creating && !group) {
        queue.waiting = true;
        target.threadId = await creating;
        if (!target.threadId) throw new UserError('上一条消息未能建立任务，本条消息未发送，请重新发送。');
      }
      if (queue.cancelled || this.closing) throw new UserError('已停止当前任务');
      if (!group) queue.waiting = false;
      queue.current = this.run(message, queue, target, ready, creating);
      await queue.current;
    } finally {
      ready(target.threadId);
      if (this.creatingThreads.get(key) === threadReady) this.creatingThreads.delete(key);
      if (initializesThread) this.pendingNewThreads.delete(key);
      this.flights.delete(message.id);
      this.emit({ type: 'state', chatId: message.chatId });
    }
  }
  private async run(message: InboundMessage, queue: Queue, conversation: Conversation, ready?: (threadId: string | undefined) => void,
    creating?: Promise<string | undefined>): Promise<void> {
    queue.currentMessage = message;
    queue.currentTarget = conversation;
    const chatId = message.chatId;
    const runtime = this.codex;
    const transport = message.localOnly || chatId === 'local-preview' ? undefined : this.transport;
    const groupTask = this.store.isGroup(chatId);
    // Pin the mention to the same event as replyTo, even when the question quotes another user.
    const mention = groupTask && /^ou_[\w-]{1,180}$/.test(message.actorId) ? { openId: message.actorId } : undefined;
    const canReply = () => !this.closing && this.store.isAuthorized(chatId, message.actorId)
      && (!groupTask || this.isCurrentTarget(conversation));
    let ownedThread: string | undefined;
    let threadObserved = false;
    let releaseWorkspace: (() => void) | undefined;
    const stopCommand = `/stop task ${encodeURIComponent(message.id)} rev ${conversation.revision ?? 0}`;
    const typing = transport?.startTyping(message.id).catch(error => {
      this.store.log('warn', `处理表情不可用：${errorText(error)}`);
      return async () => {};
    });
    let typingCleanup: Promise<void> | undefined;
    const clearTyping = (): Promise<void> => typingCleanup ??= typing
      ? typing.then(clear => clear()).catch(error => this.store.log('warn', `清理处理表情失败：${errorText(error)}`))
      : Promise.resolve();
    const startedAt = Date.now();
    let progress: TaskProgress | undefined;
    let progressKey: string | undefined;
    let submittedTurn: { threadId: string; turnId: string } | undefined;
    let pendingProgress: string | undefined;
    let preserveSharedProgress = false;
    const hasContinuingTurn = (): boolean => Boolean(submittedTurn && [...this.flights.values()].some(flight => {
      const operation = this.store.state.operations[flight.message.id];
      return flight.message.id !== message.id && flight.message.chatId === chatId && !flight.message.localOnly
        && !flight.queue.cancelled && this.store.isAuthorized(chatId, flight.message.actorId)
        && operation?.threadId === submittedTurn!.threadId && operation.turnId === submittedTurn!.turnId
        && ['submitted', 'completed'].includes(operation.status);
    }));
    const useProgress = (create = false, threadId = submittedTurn?.threadId, turnId = submittedTurn?.turnId): TaskProgress | undefined => {
      if (!transport || this.store.isGroup(chatId)) return;
      if (runtime.supportsSteering && (!threadId || !turnId)) return;
      const key = runtime.supportsSteering ? `${chatId}:${threadId}:${turnId}` : `operation:${chatId}:${message.id}`;
      if (progress) return progress;
      let existing = this.turnProgress.get(key);
      if (!existing && create && this.store.config.progress && !this.store.state.deliveries[key]) {
        existing = new TaskProgress({
          transport, chatId,
          card: { title: '正在处理', text: '', buttons: [{ label: '停止', command: stopCommand }] },
          canShow: () => !this.closing && this.store.config.progress
            && ((!queue.cancelled && this.store.isAuthorized(chatId, message.actorId)) || hasContinuingTurn()),
          log: text => this.store.log('warn', text)
        });
        this.turnProgress.set(key, existing);
      }
      if (existing) { progress = existing; progressKey = key; }
      return existing;
    };
    try {
      if (groupTask) {
        // Include the first thread's startup in the wait, with one reaction and at most one reminder.
        const waiting = () => !!queue.waiting && !queue.cancelled && transport === this.transport && canReply();
        const reminder = transport && (creating || this.workspaceLeases.has(chatId)) ? setTimeout(() => {
          if (!waiting()) return;
          void transport.sendText(chatId, '本群还有任务在处理，已为你排队。可发送 @我 /stop 取消等待。', {
            replyTo: message.id, replyInThread: message.inThread, canSend: waiting,
          }).catch(error => { if (waiting()) this.store.log('warn', `排队提醒发送失败：${errorText(error)}`); });
        }, 15_000).unref() : undefined;
        try {
          if (creating) {
            queue.waiting = true;
            const stopped = new Promise<undefined>(resolve => { queue.workspaceCancel = () => resolve(undefined); });
            conversation.threadId = await Promise.race([creating, stopped]);
            if (!conversation.threadId) throw new UserError('上一条消息未能建立任务，本条消息未发送，请重新发送。');
          }
          releaseWorkspace = await this.acquireWorkspace(message, conversation, queue);
        } finally {
          clearTimeout(reminder);
          queue.workspaceCancel = undefined;
          queue.waiting = false;
        }
        const current = this.store.state.conversations[chatId];
        if (current && this.isCurrentTarget(conversation)) {
          conversation.threadId = current.threadId;
          conversation.title = this.groupTitle(chatId);
        }
      }
      await this.assertMessageMayWrite(message);
      if (queue.cancelled || this.closing) throw new UserError('已停止当前任务');
      if (conversation.threadId && !runtime.supportsSteering) {
        if (this.threadOwners.has(conversation.threadId)) throw new UserError('这个 Codex 会话正在另一条飞书对话中执行，请等它完成后重试。');
        this.threadOwners.set(conversation.threadId, chatId);
        ownedThread = conversation.threadId;
      }
      this.store.log('info', `开始处理 · ${path.basename(conversation.cwd)} · ${chatId}`);
      // Resolve the sender and current settings after the group queue releases
      // this message. The header and application context share one snapshot.
      let channel = await this.resolveMessageChannel(message);
      const input: CodexRunInput = {
        cwd: conversation.cwd, threadId: conversation.threadId,
        prompt: buildPrompt(message, true, channel), images: message.images,
        channel: message.localOnly || chatId === 'local-preview' ? 'local-preview' : 'feishu',
        preparePrompt: async (_threadId, options) => {
          await this.assertMessageMayWrite(message);
          if (queue.cancelled || this.closing) throw new UserError('已停止当前任务');
          if (channel.admin !== undefined && channel.admin !== isBotAdmin(this.store.config, message.actorId)) {
            throw new UserError('机器人管理员已变更，本条消息未提交，请重新发送。');
          }
          return buildPrompt(message, options?.compactChannelHeader ?? true, channel);
        },
        ...this.runSettings(conversation),
        channelInstructions: channel.instructions,
        allowSteering: this.store.isGroup(chatId) ? !!queue.steering : undefined,
        onThread: (threadId) => {
          threadObserved = true;
          conversation.threadId = threadId;
          ready?.(threadId);
          queue.threadId = threadId;
          ownedThread = threadId;
          if (!runtime.supportsSteering) this.threadOwners.set(threadId, chatId);
          if (this.isCurrentTarget(conversation)) {
            const current = this.store.conversation(chatId);
            if (groupTask && current.threadId !== threadId) {
              current.threadCreatedAt = new Date().toISOString();
              current.syncedTitle = undefined;
              current.title = conversation.title = this.groupTitle(chatId);
            }
            current.threadId = threadId;
          }
          this.store.rememberThread(conversation);
          if (groupTask && this.isCurrentTarget(conversation)) void this.syncGroupTitle(chatId).catch(() => {});
          this.store.operation(message.id, { threadId });
          this.store.save();
          if (queue.cancelled) void this.codex.stop(threadId).catch(() => {});
        },
        onBeforeSubmit: async () => {
          await this.assertMessageMayWrite(message);
          if (queue.cancelled || this.closing) throw new UserError('已停止当前任务');
        },
        onSubmitted: (event) => {
          this.store.operation(message.id, { threadId: event.threadId, turnId: event.turnId, mode: event.mode, status: event.status === 'rejected' ? 'failed' : event.status });
          if (event.status === 'submitted' && event.turnId) {
            submittedTurn = { threadId: event.threadId, turnId: event.turnId };
            if (pendingProgress) useProgress(true)?.update(pendingProgress);
          }
          this.emit({ type: 'state', chatId, threadId: event.threadId });
        },
        onProgress: text => {
          if (!text.trim()) return;
          pendingProgress = text.slice(0, 2500);
          useProgress(true)?.update(pendingProgress);
        },
        onRequest: (request, context) => this.requestUser(message, request, context ? { signal: context.signal, valid: () => !context.signal.aborted } : undefined)
      };
      let result: Awaited<ReturnType<CodexRuntime['run']>>;
      try { result = await runtime.run(input); }
      catch (error) {
        // Confirm a missing persisted thread by a second, read-only RPC. No retry after a turn submission.
        const missing = input.threadId;
        if (!groupTask || !missing || threadObserved || queue.steering || !runtime.threadInfo || !missingThread(error)
            || this.store.state.operations[message.id]?.status !== 'received') throw error;
        const confirmed = await runtime.threadInfo(missing).then(() => false, readError => confirmedMissingThread(missing, error, readError));
        const current = this.store.state.conversations[chatId];
        if (!confirmed || !current || current.threadId !== missing || !this.isCurrentTarget(conversation) || queue.cancelled || this.closing) throw error;
        await this.assertMessageMayWrite(message);
        if (current.threadId !== missing || queue.cancelled || this.closing) throw error;
        this.store.rememberThread(current);
        const cwd = this.validateWorkspace(this.store.config.groupWorkspace || this.store.config.defaultWorkspace);
        Object.assign(current, { threadId: undefined, syncedTitle: undefined, threadCreatedAt: undefined, cwd });
        this.store.state.history[chatId] = [];
        for (const flight of this.flights.values()) {
          if (flight.message.chatId === chatId && flight.target.threadId === missing) {
            Object.assign(flight.target, { threadId: undefined, cwd });
          }
        }
        this.store.operation(message.id, { threadId: undefined, cwd });
        if (ownedThread === missing) {
          this.threadOwners.delete(missing);
          ownedThread = undefined;
        }
        channel = await this.resolveMessageChannel(message);
        this.store.log('warn', '原群会话不存在，已准备为本群重建会话。');
        await transport?.sendText(chatId, '原群会话已不存在，本次提问将开始新会话。', { replyTo: message.id }).catch(() => {});
        if (queue.cancelled || this.closing) throw error;
        result = await runtime.run({ ...input, threadId: undefined, cwd, channelInstructions: channel.instructions, prompt: buildPrompt(message, true, channel) });
      }
      useProgress(false, result.threadId, result.turnId)?.freeze();
      conversation.threadId = result.threadId;
      if (groupTask && this.isCurrentTarget(conversation)) {
        const current = this.store.conversation(chatId);
        conversation.title = current.title = this.groupTitle(chatId);
        if (!threadObserved && !current.syncedTitle && !this.titleUpdates.has(result.threadId)) void this.syncGroupTitle(chatId).catch(() => {});
      }
      this.store.rememberThread(conversation);
      const completedKey = `${result.threadId}:${result.turnId ?? message.id}`;
      if (this.store.claimCompletion(`turn:${completedKey}`)) this.store.state.totalTurns++;
      this.store.save();
      const text = result.text.trim() ? result.text : (queue.cancelled ? '已停止当前任务。' : '本轮已完成，没有文本回复。');
      this.store.operation(message.id, { threadId: result.threadId, turnId: result.turnId, status: 'completed', result: text });
      if (this.store.claimCompletion(`chat:${chatId}:${completedKey}`) && this.isCurrentTarget(conversation)) this.store.message(chatId, 'assistant', text);
      this.historyCache.delete(chatId);
      this.emit({ type: 'history', chatId, threadId: result.threadId });
      if (transport && canReply()) {
        const deliveryKey = `${chatId}:${result.threadId}:${result.turnId ?? message.id}`;
        let deliveredMessageId: string | undefined;
        const delivered = await this.deliverTerminal(deliveryKey, async () => {
          const row = this.recordResult(chatId, message.actorId, result.threadId, result.turnId || message.id, conversation.cwd, text, conversation.title, message.id);
          const group = this.store.isGroup(chatId);
          const options = { replyTo: group ? message.id : undefined, replyInThread: message.inThread, canSend: canReply };
          const switchButton = { label: '切换到此会话', command: '/return ' + row.id };
          const first: MessageCard = queue.cancelled
            ? { title: '已停止', text, tone: 'orange' }
            : { title: '', text, sessionTitle: excerpt(row.title.replace(/\s+/g, ' ').trim() || '未命名会话', 48), buttons: [switchButton] };
          const link = (id: string) => this.linkResult(row, id);
          if (!group && text.length <= 2500 && fitsCard(first)) {
            deliveredMessageId = progress ? await progress.deliver(first, options) : await transport.sendCard(chatId, first, options);
            link(deliveredMessageId);
          } else {
            if (!group) {
              const summary: MessageCard = { ...first, text: excerpt(text, 240) + '\n\n完整回复见下方消息。',
                buttons: [{ label: '查看完整回复', command: '/result ' + row.id }, switchButton] };
              link(progress ? await progress.deliver(summary, options) : await transport.sendCard(chatId, summary, options));
            }
            deliveredMessageId = await deliverBody(transport, chatId, text, mention && !queue.cancelled ? { ...options, mention } : options, link);
          }
          for (const image of result.images ?? []) {
            if (!this.store.isAuthorized(chatId, message.actorId)) break;
            link(await transport.sendImage(chatId, image, options));
          }
        }, error => {
          const notice = `任务已完成，但飞书回复的送达状态不确定，未自动重发。${errorText(error)}`;
          this.store.log('warn', notice);
          if (this.isCurrentTarget(conversation)) this.store.message(chatId, 'system', notice);
        });
        if (!delivered) {
          await progress?.finish(false, { title: '回复送达未确认', text: '本轮已结束，回复送达状态不确定。可用 /result 取回最近的完整回复。', tone: 'orange' });
          return;
        }
        if (deliveredMessageId && !queue.cancelled && transport.markCompleted && this.store.isAuthorized(chatId, message.actorId)) {
          await clearTyping();
          if (!queue.cancelled && this.store.isAuthorized(chatId, message.actorId)) {
            try { await transport.markCompleted(message.id); }
            catch (error) { this.store.log('warn', `完成表情未能添加，结果已保留，未重复发送：${errorText(error)}`); }
          }
        }
        await progress?.finish(true, { title: queue.cancelled ? '已停止' : '已完成', text: '本轮已结束。', tone: queue.cancelled ? 'orange' : 'green' });
      }
      this.store.log('info', `完成回复 · ${Math.round((Date.now() - startedAt) / 1000)} 秒 · ${chatId}`);
    } catch (error) {
      const text = queue.cancelled ? '已停止当前任务。' : errorText(error);
      const operation = this.store.state.operations[message.id];
      this.store.operation(message.id, { status: operation?.status === 'submitting' || operation?.status === 'submitted' || operation?.status === 'uncertain' ? 'uncertain' : operation?.status === 'completed' ? 'completed' : 'failed', error: text });
      if (this.isCurrentTarget(conversation)) this.store.message(chatId, 'system', text);
      this.store.log(queue.cancelled ? 'info' : 'error', text);
      // One listener losing its connection must not finalize a turn another listener still owns.
      preserveSharedProgress = hasContinuingTurn();
      if (preserveSharedProgress) return;
      useProgress()?.freeze();
      if (transport && canReply()) {
        const card: MessageCard = { title: queue.cancelled ? '已停止' : '本轮未完成', text, tone: queue.cancelled ? 'orange' : 'red',
          ...(mention && !queue.cancelled && { mention }) };
        const deliveryKey = `error:${chatId}:${conversation.threadId ?? ''}:${operation?.turnId ?? message.id}`;
        const delivered = await this.deliverTerminal(deliveryKey, async () => {
          if (progress) await progress.deliver(card);
          else await transport.sendCard(chatId, card, { replyTo: groupTask ? message.id : undefined,
            replyInThread: message.inThread, canSend: canReply });
          if (!queue.cancelled) await transport.markFailed?.(message.id).catch(() => {});
        },
          deliveryError => this.store.log('warn', `终态消息送达未确认，未自动重发：${errorText(deliveryError)}`));
        await progress?.finish(delivered, {
          title: card.title, tone: card.tone,
          text: delivered ? '本轮已结束。' : '本轮已结束，通知送达状态未确认。请用 /status 查看。'
        });
      }
    } finally {
      if (!preserveSharedProgress) {
        await progress?.finish(false, { title: '本轮已结束', text: '请用 /status 查看任务状态。', tone: 'orange' });
        if (progressKey && this.turnProgress.get(progressKey) === progress) this.turnProgress.delete(progressKey);
      }
      releaseWorkspace?.();
      if (ownedThread) this.threadOwners.delete(ownedThread);
      this.finishRequests(chatId, '本轮已结束', message.id);
      void clearTyping();
      queue.currentMessage = undefined;
      queue.currentTarget = undefined;
    }
  }

  private async deliverTerminal(key: string, send: () => Promise<void>, onError: (error: unknown) => void): Promise<boolean> {
    if (!this.store.claimDelivery(key)) return await this.terminalDeliveries.get(key) ?? this.store.state.deliveries[key]?.status === 'sent';
    // Publish the shared result before starting I/O. A steered turn can have
    // multiple listeners sharing the same progress and final result card.
    const delivery = Promise.resolve().then(async () => {
      try {
        await send();
        this.store.finishDelivery(key, 'sent');
        return true;
      } catch (error) {
        this.store.finishDelivery(key, 'uncertain');
        onError(error);
        return false;
      }
    });
    this.terminalDeliveries.set(key, delivery);
    try { return await delivery; }
    finally { if (this.terminalDeliveries.get(key) === delivery) this.terminalDeliveries.delete(key); }
  }
  private isCurrentTarget(target: Conversation): boolean {
    const current = this.store.state.conversations[target.chatId];
    return Boolean(current && current.cwd === target.cwd && (current.revision ?? 0) === (target.revision ?? 0));
  }
  private async acquireWorkspace(message: InboundMessage, conversation: Conversation, queue: Queue): Promise<(() => void) | undefined> {
    if (!this.store.isGroup(message.chatId)) return;
    const key = message.chatId;
    const runtimeSteers = this.codex.supportsSteering;
    while (true) {
      if (queue.cancelled || this.closing) throw new UserError('已停止当前任务');
      let lease = this.workspaceLeases.get(key);
      const identity = message.temporary ? conversation.threadId : String(conversation.revision ?? 0);
      if (!lease || (runtimeSteers && conversation.threadId && lease.chatId === message.chatId && lease.actor === message.actorId && lease.identity === identity)) {
        queue.waiting = false;
        queue.steering = !!lease;
        if (!lease) {
          let release!: () => void;
          const done = new Promise<void>(resolve => { release = resolve; });
          lease = { chatId: message.chatId, identity, actor: message.actorId, users: 0, done, release };
          this.workspaceLeases.set(key, lease);
        }
        lease.users++;
        const claimed = lease;
        return () => {
          if (--claimed.users === 0) { if (this.workspaceLeases.get(key) === claimed) this.workspaceLeases.delete(key); claimed.release(); }
        };
      }
      queue.waiting = true;
      await new Promise<void>(resolve => { queue.workspaceCancel = resolve; void lease!.done.then(resolve); });
      queue.workspaceCancel = undefined;
    }
  }
  private checkRevision(conversation: Conversation, revision?: number): void {
    if (revision !== undefined && revision !== (conversation.revision ?? 0)) throw new UserError('项目或任务已在其他入口切换，请刷新后重试。', 409);
  }
  async bind(chatId: string, cwd: string, threadId?: string, expectedRevision?: number): Promise<void> {
    if (chatId !== 'local-preview' && !this.store.botForChat(chatId)) throw new UserError('聊天标识无效。', 404);
    this.checkRevision(this.store.conversation(chatId), expectedRevision);
    if (this.changingContext.has(chatId)) throw new UserError('正在切换上下文，请稍后重试。', 409);
    this.changingContext.add(chatId);
    try {
      cwd = this.validateWorkspace(cwd);
      let selected: ThreadSummary | undefined;
      if (threadId) {
        const recorded = this.store.state.threadBindings[threadId];
        if (this.store.isGroup(chatId) && !recorded) throw new UserError('本群只能使用本群创建的会话。需要新会话时，请在本机访问管理中重置群聊会话。', 409);
        if (recorded && recorded.chatId !== chatId && (recorded.chatType === 'group' || this.store.isGroup(chatId))) throw new UserError('这个会话属于另一条聊天，请另选会话。', 409);
        const other = Object.values(this.store.state.conversations).find(item => item.chatId !== chatId && item.threadId === threadId
          && (this.store.isGroup(chatId) || this.store.isGroup(item.chatId)));
        if (other) throw new UserError('这个会话已绑定其他聊天，请选择另一条会话或新建。', 409);
        selected = (await this.sessions(chatId, cwd)).find((session) => session.id === threadId);
        if (!selected) throw new UserError('该会话不属于所选项目，请刷新列表后重试。');
      }
      const conversation = this.store.conversation(chatId);
      this.checkRevision(conversation, expectedRevision);
      const previousThreadId = conversation.threadId;
      this.store.rememberThread(conversation);
      const sameThread = threadId !== undefined && conversation.threadId === threadId && conversation.cwd === cwd;
      if (!sameThread) {
        this.store.state.history[chatId] = [];
        delete conversation.model;
        delete conversation.effort;
      }
      Object.assign(conversation, {
        cwd, threadId, revision: (conversation.revision ?? 0) + 1, title: selected?.title || (threadId ? `会话 ${threadId.slice(0, 8)}` : '新会话'),
        preview: selected?.preview || '', updatedAt: new Date().toISOString()
      });
      this.store.rememberThread(conversation);
      this.historyCache.delete(chatId);
      this.store.save();
      this.store.log('info', `切换上下文 · ${path.basename(cwd)} · ${threadId?.slice(0, 8) ?? '新会话'}`);
      if (previousThreadId && previousThreadId !== threadId && !Object.values(this.store.state.conversations).some(item => item.threadId === previousThreadId)) void this.codex.unwatch?.(previousThreadId).catch(() => {});
      void this.watch(chatId).catch(() => {});
    } finally { this.changingContext.delete(chatId); }
  }
  async newConversation(chatId: string, cwd?: string, expectedRevision?: number): Promise<void> {
    if (chatId !== 'local-preview' && !this.store.botForChat(chatId)) throw new UserError('聊天标识无效。', 404);
    await this.bind(chatId, cwd || this.store.conversation(chatId).cwd, undefined, expectedRevision);
  }
  async stop(chatId: string, expectedRevision?: number, actorId?: string): Promise<void> {
    if (chatId !== 'local-preview' && !this.store.botForChat(chatId)) throw new UserError('聊天标识无效。', 404);
    const conversation = this.store.conversation(chatId);
    this.checkRevision(conversation, expectedRevision);
    if (this.store.isGroup(chatId) && actorId) {
      const item = this.running(chatId, actorId).find(f => f.message.actorId === actorId);
      if (!item) throw new UserError('你没有正在运行的任务。管理员可通过 /tasks 选择要停止的任务。');
      return this.stopTask(item.message.id, chatId, actorId, item.target.revision ?? 0);
    }
    if (this.codex.supportsSteering) {
      for (const flight of this.flights.values()) if (flight.target.chatId === chatId && this.isCurrentTarget(flight.target)) { flight.queue.cancelled = true; flight.queue.workspaceCancel?.(); }
      for (const request of this.requests.values()) {
        const operation = request.operationId ? this.store.state.operations[request.operationId] : undefined;
        if (operation && request.chatId === chatId && operation.threadId === conversation.threadId && operation.revision === (conversation.revision ?? 0)) this.resolveRequest(request, { decision: 'decline', answers: {} }, '已停止');
      }
      if (conversation.threadId) await this.codex.stop(conversation.threadId);
      return;
    }
    const queue = this.queues.get(chatId);
    if (!queue) return;
    queue.cancelled = true;
    queue.workspaceCancel?.();
    for (const work of queue.items.splice(0)) work.resolve();
    this.finishRequests(chatId, '已停止');
    if (queue.threadId) await this.codex.stop(queue.threadId);
  }
  private running(chatId: string, actorId: string) {
    const list = [...this.flights.values()].filter(f => f.message.chatId === chatId && !f.queue.cancelled &&
      (this.store.isGroup(chatId) || actorId === f.message.actorId));
    const queue = this.queues.get(chatId);
    if (queue && !queue.cancelled && queue.currentMessage?.actorId === actorId && queue.currentTarget) {
      list.push({ message: queue.currentMessage, queue, target: queue.currentTarget });
    }
    if (!this.store.isGroup(chatId)) {
      const bound = this.store.state.conversations[chatId];
      for (const [threadId, activity] of this.runtimeStates) {
        if (!activity.busy || !activity.turnId || list.some(f=>f.target.threadId === threadId)) continue;
        const known = bound?.threadId === threadId ? bound : this.store.state.threadBindings[threadId];
        if (!known || known.chatId !== chatId || known.actorId !== actorId || this.store.isExcludedThread(threadId)) continue;
        const target: Conversation = { ...bound!, ...known, threadId };
        const id = 'desktop:' + threadId + ':' + activity.turnId;
        list.push({target, message:{id, chatId, actorId, senderName:'Codex 桌面',text:''}, queue:{active:true,cancelled:false,items:[]}});
      }
    }
    return list;
  }
  private async stopTask(id: string, chatId: string, actorId: string, revision: number) {
    const list = this.running(chatId, actorId);
    const op = this.store.state.operations[id];
    const item = list.find(f => f.message.id === id) ?? list.find(f => {
      const live = this.store.state.operations[f.message.id];
      return op?.turnId && op.chatId === chatId && op.actorId === f.message.actorId && op.revision === revision &&
        live?.status === 'submitted' && op.turnId === live.turnId && op.threadId === live.threadId;
    });
    if (!item || (item.target.revision ?? 0) !== revision ||
        (item.message.actorId !== actorId && this.store.config.adminId !== actorId)) {
      throw new UserError('任务已结束或不属于当前账号。');
    }
    const thread = item.target.threadId;
    const waiting = item.queue.waiting;
    for (const f of list) {
      if (f !== item && (!thread || waiting || f.queue.waiting || f.target.threadId !== thread || f.message.actorId !== item.message.actorId)) continue;
      f.queue.cancelled = true;
      f.queue.workspaceCancel?.();
      this.finishRequests(chatId, '已停止', f.message.id);
    }
    if (thread && !waiting) await this.codex.stop(thread);
  }
  private async projectsFor(chatId: string) {
    const root = path.resolve(this.store.dir, 'workspaces');
    return (await this.discovery.projects()).filter(p => {
      const rel = path.relative(root, p.path);
      return path.isAbsolute(rel) || rel.startsWith('..' + path.sep) || rel === '..' ||
        (this.store.isGroup(chatId) && rel.split(path.sep)[0] === parseRoute(chatId).id);
    });
  }
  private async sessions(chatId: string, cwd: string) {
    return (await this.discovery.threads(cwd)).filter(s => {
      const binding = this.store.state.threadBindings[s.id];
      return !this.store.isExcludedThread(s.id) && (binding ? binding.chatId === chatId : !this.store.isGroup(chatId));
    });
  }
  async answer(id: string, answer: RuntimeAnswer, actor?: { chatId: string; actorId: string }): Promise<void> {
    const request = this.requests.get(id);
    if (!request) {
      const resolved = this.finishedRequests.get(id);
      if (resolved && (!actor || (resolved.chatId === actor.chatId && resolved.actorId === actor.actorId))) return;
      throw new UserError('这个请求已经失效，请以最新卡片为准。');
    }
    if (actor && (request.actorId !== actor.actorId || request.chatId !== actor.chatId)) throw new UserError('这个请求不属于当前账号或对话。', 403);
    if (request.valid && !request.valid()) {
      this.resolveRequest(request, { decision: 'decline', answers: {} }, '任务已停止或上下文已变化');
      throw new UserError('任务已停止或上下文已变化，请求已失效。', 409);
    }
    if (!this.store.isAuthorized(request.chatId, request.actorId)) throw new UserError('账号或群聊的授权已撤销，请求不能继续。', 403);
    if (request.kind === 'question') {
      if (!request.questions?.every((question) => answer.answers?.[question.id]?.answers.some((text) => text.trim()))) throw new UserError('请填写所有问题的回答。');
    } else if (!answer.decision) throw new UserError('请选择同意或拒绝。');
    this.resolveRequest(request, answer, request.kind === 'question' ? '已提交回答' : answer.decision === 'accept' ? '已同意' : '已拒绝');
  }
  private resolveRequest(request: PendingRequest, answer: RuntimeAnswer, title: string): void {
    if (this.requests.get(request.id) !== request) return;
    this.requests.delete(request.id);
    clearTimeout(request.timer);
    this.finishedRequests.set(request.id, { messageId: request.messageId, chatId: request.chatId, actorId: request.actorId, text: title });
    if (this.finishedRequests.size > 200) this.finishedRequests.delete(this.finishedRequests.keys().next().value!);
    request.resolve(answer);
    if (request.messageId && !request.localOnly && request.chatId !== 'local-preview') {
      void this.transport?.updateCard(request.messageId, { title, text: request.text, tone: 'green' }).catch((error) => this.store.log('warn', `卡片更新失败：${errorText(error)}`));
    }
    this.store.log('info', `${title} · ${request.chatId}`);
  }
  private finishRequests(chatId: string, title: string, operationId?: string) {
    for (const request of this.requests.values()) if (request.chatId === chatId && (!operationId || request.operationId === operationId)) this.resolveRequest(request, { decision: 'decline', answers: {} }, title);
  }
  private async desktopRequest(event: DesktopRuntimeRequest): Promise<RuntimeAnswer | undefined> {
    if (this.closing || this.store.config.notifyDesktopRequests === false || event.signal.aborted
      || this.isBridgeTurn(event.threadId, event.turnId ?? '')) return;
    const recipient = this.notificationRecipient(event.threadId, undefined, true);
    if (recipient && this.store.isGroup(recipient.chatId)) return;
    if (!recipient || !this.transport || this.transport.isAvailable?.(recipient.chatId) === false) return;
    const info = await this.codex.threadInfo?.(event.threadId).catch(() => undefined);
    if (!info || info.isUserThread === false || event.signal.aborted || !this.desktopRequestsEnabled()
      || !this.store.isAuthorized(recipient.chatId, recipient.actorId)) return;
    return this.requestUser({ id: event.turnId ? 'desktop:' + event.threadId + ':' + event.turnId : 'desktop:' + event.request.id, chatId: recipient.chatId, actorId: recipient.actorId, text: '' },
      { ...event.request, title: event.request.kind === 'approval' ? 'Codex 桌面需要审批' : 'Codex 桌面需要补充信息',
        text: `项目：${path.basename(info.cwd)}\n会话：${info.title}\n\n${event.request.text}` },
      { signal: event.signal, desktop: true, cancel: () => event.cancel('请求已失效，可在 Codex 桌面继续处理'),
        valid: () => !event.signal.aborted && this.store.config.notifyDesktopRequests !== false && this.store.isAuthorized(recipient.chatId, recipient.actorId) });
  }
  reportConnectionState(lost: boolean): void { this.connectionAlerts.observe('codex', lost); }
  flushConnectionAlerts(): Promise<void> { return this.connectionAlerts.flush(); }
  private desktopRequestsEnabled(): boolean { return this.store.config.notifyDesktopRequests !== false; }

  private async requestUser(message: InboundMessage, raw: RuntimeRequest, options?: { signal: AbortSignal; valid: () => boolean; desktop?: boolean; cancel?: () => void }): Promise<RuntimeAnswer> {
    if (options?.signal.aborted || (options && !options.valid()) || !this.store.isAuthorized(message.chatId, message.actorId)) {
      if (options?.desktop) options.cancel?.();
      return { decision: 'decline', answers: {} };
    }
    const id = crypto.randomUUID();
    const cancelled = () => {
      const pending = this.requests.get(id);
      if (pending) this.resolveRequest(pending, { decision: 'decline', answers: {} }, typeof options?.signal.reason === 'string' ? options.signal.reason : '任务已停止');
    };
    return new Promise<RuntimeAnswer>((resolve) => {
      const request: PendingRequest = {
        index: 0,
        ...raw, id, chatId: message.chatId, actorId: message.actorId, operationId: message.id, localOnly: message.localOnly, createdAt: new Date().toISOString(), resolve,
        valid: options ? () => !options.signal.aborted && options.valid() : undefined,
        desktop: options?.desktop, cancel: options?.cancel,
        timer: setTimeout(() => options?.desktop ? options.cancel?.() : this.resolveRequest(request, { decision: 'decline', answers: {} }, '请求已超时'), 10 * 60_000)
      };
      this.requests.set(id, request);
      options?.signal.addEventListener('abort', cancelled, { once: true });
      if (!message.localOnly && message.chatId !== 'local-preview') {
        void this.showQuestion(request).catch(error => this.store.log('warn', '请求卡片发送失败，请在 /tasks 重试：' + errorText(error)));
      }
    }).finally(() => options?.signal.removeEventListener('abort', cancelled));
  }
  private async command(message: InboundMessage, name: string, arg: string): Promise<void> {
    if (message.localOnly) throw new UserError('本地请求不支持飞书命令。');
    const { chatId } = message;
    const conversation = this.store.conversation(chatId);
    const group = this.store.isGroup(chatId);
    if (group) {
      if (name === 'help' || name === 'more') return this.card(chatId, {
        title: '群聊命令', text: '先 @我，再写问题或命令，例如 @我 /tasks。也可以引用文字、图片或文件后 @我，仍在本群当前会话中继续。\n\n'
          + formatCommandHelp(true) + '\n\n机器人管理员可从 /tasks 停止他人的任务。只有任务发起人能审批和回答问题。',
        buttons: [{label:'运行中的任务', command:'/tasks'}, {label:'当前状态',command:'/status'}, {label:'最近完整回复', command:'/result'}]
      }, message.actionMessageId);
      if (!['tasks','stop','status','result','choice','approve','reject','deny','answer'].includes(name)
          && !(name === 'task' && arg.startsWith('question '))) {
        return this.reply(chatId, '群聊不支持此操作。直接 @我 提问，或发送 @我 /help 查看可用操作。', '群聊助手');
      }
    }
    switch (name) {
      case 'help': case 'more': {
        const state = this.boundBusy(conversation) ? '进行中' : '空闲';
        const context = '项目　' + path.basename(conversation.cwd) + '\n会话　' + conversation.title + '\n状态　' + state;
        return this.card(chatId, { title: name === 'help' ? '私聊命令' : '更多设置', text: context + (name === 'help'
          ? '\n\n直接发送问题即可。引用历史回复可以临时续聊。\n\n' + formatCommandHelp(false)
          : '\n\n会话空闲时可切换模型和推理强度。发送 /usage 查看套餐余量。'),
          buttons: (name === 'help' ? [['最近会话','recent'],['选择项目','project'],['当前项目会话','session'],['新建会话','new'],['运行中的任务','tasks'],['更多设置','more']]
           : [['当前状态','status'],['切换模型','model'],['推理强度','effort'],['查看额度','usage'],['获取最近结果','result'],['返回','help']])
          .map(([label,cmd]) => ({ label: label!, command: '/' + cmd })) }, message.actionMessageId);
      }
      case 'return': {
        const row = this.resultFor(chatId, message.actorId, arg);
        if (!row || !arg || !message.actionMessageId || this.store.isGroup(chatId)) throw new UserError('该回复已失效。');
        if (conversation.threadId !== row.threadId) await this.bind(chatId, row.cwd, row.threadId);
        return this.reply(chatId, conversation.title, '已切换到此会话');
      }
      case 'result': {
        const row = this.resultFor(chatId, message.actorId, arg || undefined);
        if (!row || !this.transport) throw new UserError('未找到可用的历史结果，请在 Codex 桌面查看。');
        await deliverBody(this.transport, chatId, row.text, { replyTo: this.store.isGroup(chatId) ? (message.actionMessageId || message.id) : undefined,
          canSend: () => this.store.isAuthorized(chatId, message.actorId) }, id => this.linkResult(row, id));
        return;
      }
      case 'recent': {
        const page = Math.max(0, (Number(arg) || 1) - 1);
        const projects = (await this.projectsFor(chatId)).map(p => p.path);
        const recent: ThreadSummary[] = [];
        for (const cwd of projects) recent.push(...await this.sessions(chatId, cwd).catch(() => []));
        const list = [...new Map(recent.map(item => [item.id,item])).values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
        const items = list.slice(page * 6, page * 6 + 6);
        return this.card(chatId, { title: '最近会话', text: items.map((item,i) => (i+1)+'. '+excerpt(item.title,80)+'\n'+path.basename(item.cwd)+' · '+formatStatusTime(item.updatedAt)+(this.runtimeStates.get(item.id)?.busy ? ' · 运行中' : '')).join('\n\n') || '还没有历史会话。',
          buttons: [...items.map((item,i) => ({ label: (i+1)+' '+excerpt(item.title, 25), command: '/resume '+encodeURIComponent(item.cwd)+' '+item.id })),
            ...(page ? [{ label:'上一页', command:'/recent '+page }] : []), ...(list.length > page*6+6 ? [{ label:'下一页',command:'/recent '+(page+2) }] : []),
            { label:'新建会话', command:'/new' }, { label:'按项目查找', command:'/project' }] }, message.actionMessageId);
      }
      case 'resume': {
        if (!message.actionMessageId) throw new UserError('请从最近会话卡片选择。');
        const [cwd, thread] = arg.split(' ');
        if (!cwd || !thread) throw new UserError('会话已失效');
        await this.bind(chatId, decodeURIComponent(cwd), thread);
        return this.reply(chatId, conversation.title, '已切换会话', message.actionMessageId);
      }
      case 'choice': {
        const [id,index,option] = arg.split(' ');
        const req = this.requests.get(id!);
        const label = req?.questions?.[Number(index)]?.options?.[Number(option)]?.label;
        if (!req || !label || !message.actionMessageId || req.messageId !== message.actionMessageId) throw new UserError('问题已失效。');
        return this.answerStep(message, req, label, Number(index));
      }
      case 'tasks': {
        const page = Math.max(0, (Number(arg) || 1) - 1);
        const turns = new Set<string>();
        const list = this.running(chatId, message.actorId).filter(item => {
          const op = this.store.state.operations[item.message.id];
          if (!op?.turnId || item.queue.waiting) return true;
          const key = op.threadId + ':' + op.turnId;
          if (turns.has(key)) return false;
          turns.add(key);
          return true;
        });
        const entries = list.slice(page*5, page*5+5);
        const text = entries.map(({ message: source, target, queue },i) => {
          const activity = target.threadId ? this.runtimeStates.get(target.threadId) : undefined;
          const op = this.store.state.operations[source.id];
          const seconds = Math.max(0,Math.floor((Date.now() - Date.parse(op?.at || activity?.startedAt || ''))/1000)) || 0;
          const request = [...this.requests.values()].find(r => r.operationId === source.id);
          return (i+1)+'. '+path.basename(target.cwd)+' · '+excerpt(target.title,60)+'\n'+this.store.actorName(source.actorId, source.senderName)+' · '+seconds+' 秒 · '+
            (queue.waiting ? '排队中' : request ? '等待回答' : excerpt(activity?.progress || '正在处理', 100));
        }).join('\n\n');
        const buttons = entries.flatMap(({message: source, target}, i) => [
          ...(!group && target.threadId ? [{label: '进入 '+(i+1), command:'/task '+encodeURIComponent(source.id)}] : []),
          ...([...this.requests.values()].some(r=>r.operationId === source.id && r.actorId === message.actorId) ? [{label:'查看问题 '+(i+1),command:'/task question '+encodeURIComponent(source.id)}] : []),
          ...(source.actorId === message.actorId || message.actorId === this.store.config.adminId ? [{label:'停止 '+(i+1),command:'/stop task '+encodeURIComponent(source.id)+' rev '+(target.revision ?? 0)}] : [])]);
        if (page) buttons.push({label:'上一页',command:'/tasks '+page});
        if (list.length > page*5+5) buttons.push({label:'下一页',command:'/tasks '+(page+2)});
        return this.card(chatId,{ title:'运行中的任务 · '+list.length, text:text || '没有正在运行的任务。', buttons },message.actionMessageId);
      }
      case 'task': {
        const question = arg.startsWith('question ');
        const id = decodeURIComponent(question ? arg.slice(9) : arg);
        const item = this.running(chatId, message.actorId).find(f => f.message.id === id);
        if (!item) throw new UserError('任务已结束。');
        if (question) {
          const request = [...this.requests.values()].find(r=>r.operationId === id && r.actorId === message.actorId);
          if (!request) throw new UserError('问题已失效。');
          return this.showQuestion(request);
        }
        if (!item.target.threadId) throw new UserError('会话正在创建。');
        if (conversation.threadId !== item.target.threadId) await this.bind(chatId, item.target.cwd, item.target.threadId);
        return this.reply(chatId, item.target.title, '已进入会话', message.actionMessageId);
      }
      case 'usage': {
        if (arg) throw new UserError('直接发送 /usage 即可查看套餐余量，此命令不执行额度重置或购买。');
        if (!this.codex.usage) throw new UserError('当前 Codex 后端暂不支持查询套餐余量。');
        const usage = await this.codex.usage();
        return this.card(chatId, {
          title: 'Codex 套餐余量', text: formatUsage(usage),
          buttons: [{ label: '刷新余量', command: '/usage' }],
        }, message.actionMessageId);
      }
      case 'notification': {
        const notification = this.store.state.notifications[arg];
        if (!notification || notification.chatId !== chatId || notification.actorId !== message.actorId) throw new UserError('这个通知不属于当前账号或对话。', 403);
        if (!this.store.isAuthorized(chatId, message.actorId)) throw new UserError('账号或群聊的授权已撤销。', 403);
        await this.bind(chatId, notification.cwd, notification.threadId);
        return this.reply(chatId, `${notification.title}\n项目：${path.basename(notification.cwd)}\n下一条消息会接着这个会话继续。`, '已切换到通知对应的会话');
      }
      case 'status': {
        if (group) return this.card(chatId, {
          title: this.store.groupName(chatId),
          text: this.boundBusy(conversation) ? '正在处理任务' : conversation.threadId ? '空闲，直接 @我 继续提问。' : '等待首次提问',
          buttons: [{ label: '查看任务', command: '/tasks' }, { label: '最近完整回复', command: '/result' }]
        }, message.actionMessageId);
        let selected: ThreadSummary | undefined;
        if (conversation.threadId) {
          try { selected = (await this.sessions(chatId, conversation.cwd)).find((session) => session.id === conversation.threadId); }
          catch { /* Status still reports the saved human-readable summary when discovery is temporarily unavailable. */ }
          if (selected && conversation.title !== selected.title) {
            conversation.title = selected.title;
            this.store.save();
          }
        }
        const sessionTitle = conversation.threadId ? selected?.title || conversation.title || '未命名会话' : '新会话（下一条消息会创建）';
        const history = this.store.state.history[chatId] ?? [];
        const latestQuestion = [...history].reverse().find(item => item.role === 'user');
        const sessionPreview = (latestQuestion?.text || selected?.preview || conversation.preview || '').trim();
        const lastActivity = history.filter(item => item.role !== 'system').at(-1)?.at;
        const updateTime = [selected?.updatedAt, lastActivity].filter((value): value is string => !!value).sort().at(-1);
        const updatedAt = updateTime ? formatStatusTime(updateTime) : '';
        const delivery = this.latestReplyDelivery(conversation);
        const settings = await this.displaySettings(conversation);
        const deliveryStatus = delivery?.status === 'sent' ? '已送达' : delivery?.status === 'sending' ? '发送中' : '送达未确认';
        const details = [
          `项目：${path.basename(conversation.cwd)}`,
          `目录：${conversation.cwd}`,
          `会话：${sessionTitle}`,
          ...(sessionPreview && sessionPreview !== sessionTitle ? [`${latestQuestion ? '最近提问' : '会话摘要'}：${sessionPreview.slice(0, 120)}`] : []),
          ...(updatedAt ? [`最近更新：${updatedAt}`] : []),
          `机器人：${this.store.botForChat(chatId)?.name ?? 'Codex'}${this.store.isGroup(chatId) ? '（群聊）' : ''}`,
          `模型：${settings.model || (conversation.threadId ? '沿用 Codex 会话设置' : '沿用本机设置')}`,
          `推理强度：${settings.effort || (conversation.threadId ? '沿用 Codex 会话设置' : '沿用本机设置')}`,
          `状态：${this.boundBusy(conversation) ? '正在处理' : '空闲'}`,
          ...(delivery ? [`最近${delivery.kind}：${deliveryStatus}（${formatStatusTime(delivery.at)}）`,
            ...(delivery.status === 'uncertain' ? ['请发送 /result 获取已保存的结果，避免重复执行。'] : [])] : []),
        ];
        const row = this.resultFor(chatId, message.actorId);
        return this.card(chatId, { title: '当前对话', text: details.join('\n'), buttons: row ?
          [{ label: '查看最近完整回复', command: '/result ' + row.id }] : [] }, message.actionMessageId);
      }
      case 'project': {
        const pageMatch = /^page\s+(\d+)$/.exec(arg);
        if (arg && !pageMatch) {
          const stablePath = arg.startsWith('path ') ? decodeURIComponent(arg.slice(5)) : undefined;
          const choice = stablePath
            ? (await this.projectsFor(chatId)).find((project) => path.resolve(project.path).toLowerCase() === path.resolve(stablePath).toLowerCase())
            : this.projectChoices.get(chatId)?.[Number(arg.replace(/^P/i, '')) - 1];
          if (!choice) throw new UserError('请先发送 /project，再选择列表中的项目。');
          await this.bind(chatId, choice.path);
          return this.reply(chatId, `${choice.name}\n${choice.path}\n\n发送 /session 续接已有会话，或直接发消息开始新会话。`, '已切换项目', message.actionMessageId);
        }
        const choices = await this.projectsFor(chatId);
        this.projectChoices.set(chatId, choices);
        const page = Math.max(0, Number(pageMatch?.[1] ?? 1) - 1);
        const visible = choices.slice(page * 8, (page + 1) * 8);
        return this.card(chatId, { title: '选择项目', text: visible.length ? visible.map((project, index) => `**P${page * 8 + index + 1} · ${project.name}**\n${project.path}`).join('\n\n') : '没有发现项目。可在管理页设置默认工作目录。', buttons: [
          ...visible.map((project, index) => ({ label: `P${page * 8 + index + 1} ${project.name}`.slice(0, 35), command: `/project path ${encodeURIComponent(project.path)}` })),
          ...(page > 0 ? [{ label: '上一页', command: `/project page ${page}` }] : []),
          ...(choices.length > (page + 1) * 8 ? [{ label: '下一页', command: `/project page ${page + 2}` }] : [])
        ] }, message.actionMessageId);
      }
      case 'session': case 'sessions': {
        const pageMatch = /^page\s+(\d+)$/.exec(arg);
        if (arg && !pageMatch) {
          const choice = arg.startsWith('id ')
            ? (await this.sessions(chatId, conversation.cwd)).find((session) => session.id === arg.slice(3))
            : this.sessionChoices.get(chatId)?.[Number(arg.replace(/^S/i, '')) - 1];
          if (!choice) throw new UserError('请先发送 /session，再选择列表中的会话。');
          await this.bind(chatId, conversation.cwd, choice.id);
          return this.reply(chatId, `${choice.title}\n下一条消息会接着这个会话继续。`, '已切换会话', message.actionMessageId);
        }
        const choices = await this.sessions(chatId, conversation.cwd);
        this.sessionChoices.set(chatId, choices);
        const page = Math.max(0, Number(pageMatch?.[1] ?? 1) - 1);
        const visible = choices.slice(page * 8, (page + 1) * 8);
        return this.card(chatId, { title: `${path.basename(conversation.cwd)} · 选择会话`, text: visible.length ? visible.map((session, index) => `**S${page * 8 + index + 1} · ${session.title}**\n${session.preview.slice(0, 100)}`).join('\n\n') : '当前项目还没有历史会话。', buttons: [
          ...visible.map((session, index) => ({ label: `S${page * 8 + index + 1} ${session.title}`.slice(0, 35), command: `/session id ${session.id}` })),
          { label: '新建会话', command: '/new', primary: true },
          ...(page > 0 ? [{ label: '上一页', command: `/session page ${page}` }] : []),
          ...(choices.length > (page + 1) * 8 ? [{ label: '下一页', command: `/session page ${page + 2}` }] : [])
        ] }, message.actionMessageId);
      }
      case 'new':
        await this.newConversation(chatId);
        return this.reply(chatId, `项目：${path.basename(conversation.cwd)}\n下一条消息将开始新的 Codex 会话。`, '新会话已就绪', message.actionMessageId);
      case 'stop': {
        const scoped = /^task (\S+) rev (-?\d+)$/.exec(arg);
        if (scoped) {
          await this.stopTask(decodeURIComponent(scoped[1]!), chatId, message.actorId, Number(scoped[2]));
        } else {
          if (arg && (!/^rev \d+$/.test(arg) || message.actionMessageId)) throw new UserError('停止按钮无效，请发送 /tasks 选择任务。');
          await this.stop(chatId, arg ? Number(arg.slice(4)) : undefined, message.actorId);
        }
        return this.reply(chatId, '已请求停止任务。', '停止请求已提交', message.actionMessageId);
      }
      case 'model': {
        this.requireIdle(chatId);
        const target = { ...conversation };
        if (arg) {
          const stableId = arg.startsWith('id ') ? decodeURIComponent(arg.slice(3)) : undefined;
          const choice = arg === 'default' ? '' : stableId
            ? (await this.codex.models()).find((model) => model.id === stableId)?.id
            : this.modelChoices.get(chatId)?.[Number(arg.replace(/^M/i, '')) - 1];
          if (choice === undefined) throw new UserError('请先发送 /model，并选择列表中的模型。');
          await this.changeSettings(message, target, { model: choice, effort: '' });
          return this.reply(chatId, choice || '沿用本机 Codex 配置', '已切换模型', message.actionMessageId);
        }
        const models = await this.codex.models();
        this.modelChoices.set(chatId, models.map((model) => model.id));
        const settings = await this.displaySettings(target);
        return this.card(chatId, { title: '选择模型', text: `当前：${settings.model || (target.threadId ? '沿用 Codex 会话设置' : '沿用本机配置')}`, buttons: [...models.slice(0, 12).map((model) => ({ label: model.name, command: `/model id ${encodeURIComponent(model.id)}` })), { label: '恢复本机默认', command: '/model default' }] }, message.actionMessageId);
      }
      case 'effort': {
        this.requireIdle(chatId);
        const target = { ...conversation };
        const settings = await this.displaySettings(target);
        const models = await this.codex.models().catch(() => []);
        const model = models.find(item => settings.model ? item.id === settings.model : item.isDefault);
        const efforts = model?.efforts.length ? model.efforts : ['minimal', 'low', 'medium', 'high', 'xhigh'];
        if (arg) {
          if (arg !== 'default' && !efforts.includes(arg)) throw new UserError('请选择列表中的推理强度。');
          await this.changeSettings(message, target, { effort: arg === 'default' ? '' : arg });
          return this.reply(chatId, arg === 'default' ? '恢复默认值' : arg, '已设置推理强度', message.actionMessageId);
        }
        return this.card(chatId, { title: '推理强度', text: `当前：${settings.effort || '默认'}`, buttons: [...efforts.map((effort) => ({ label: effort, command: `/effort ${effort}` })), { label: '默认', command: '/effort default' }] }, message.actionMessageId);
      }
      case 'approve': case 'reject': case 'deny':
        if (!this.requests.has(arg) && message.actionMessageId) {
          await this.card(chatId, { title: '请求已处理或失效', text: '这个按钮已经不可用，请以最新请求为准。' }, message.actionMessageId);
          return;
        }
        await this.answer(arg, { decision: name === 'approve' ? 'accept' : 'decline' }, message);
        return;
      case 'answer': {
        const space = arg.indexOf(' ');
        const id = arg.slice(0, space);
        const request = this.requests.get(id);
        if (!request || space < 1) throw new UserError('请按照最新问题卡片中的格式回复。');
        return this.answerStep(message, request, arg.slice(space+1), request.index ?? 0);
      }
      default:
        return this.reply(chatId, '没有这个命令。发送 /help 查看可用命令，也可以直接发送问题。');
    }
  }
  private async reply(chatId: string, text: string, title = 'Feishu Codex', messageId?: string, localOnly = false): Promise<void> {
    this.store.message(chatId, 'system', text);
    if (localOnly) return;
    await this.card(chatId, { title, text }, messageId);
  }
  private async card(chatId: string, card: MessageCard, messageId?: string): Promise<void> {
    if (chatId === 'local-preview') {
      if (card.buttons?.length) this.store.message(chatId, 'system', [card.text, ...card.buttons.map((button) => `${button.label}：${button.command}`)].join('\n'));
      return;
    }
    if (!this.transport) throw new UserError('飞书连接尚未启动。');
    if (messageId) await this.transport.updateCard(messageId, card);
    else {
      const origin = this.origin.getStore();
      const group = this.store.isGroup(chatId);
      const replyTo = group && origin?.chatId === chatId ? origin.actionMessageId || origin.id : undefined;
      await this.transport.sendCard(chatId, card, { replyTo, replyInThread: origin?.inThread });
    }
  }
  private runSettings(conversation: Conversation): ThreadSettings {
    // turn/start overrides persist on the shared thread, including future desktop turns.
    if (conversation.threadId && this.codex.supportsSteering) return {};
    const bot = this.store.botForChat(conversation.chatId);
    return { model: (conversation.model ?? bot?.model) || undefined, effort: (conversation.effort ?? bot?.effort) || undefined };
  }
  private async displaySettings(conversation: Conversation): Promise<ThreadSettings> {
    if (!conversation.threadId || !this.codex.supportsSteering) return this.runSettings(conversation);
    return await this.codex.threadInfo?.(conversation.threadId).catch(() => undefined) ?? {};
  }
  private async changeSettings(message: InboundMessage, target: Conversation, settings: ThreadSettings): Promise<void> {
    await this.assertMessageMayWrite(message);
    const current = this.store.conversation(target.chatId);
    if (!this.isCurrentTarget(target) || current.threadId !== target.threadId) throw new UserError('当前会话已切换，请重新选择。');
    this.requireIdle(target.chatId);
    if (target.threadId && this.codex.supportsSteering) {
      if (!this.codex.updateThreadSettings) throw new UserError('当前 Codex 不支持修改会话设置，请在桌面调整。');
      await this.codex.updateThreadSettings(target.threadId, settings);
      return;
    }
    Object.assign(current, settings);
    this.store.save();
  }
  private requireIdle(chatId: string): void {
    if (this.boundBusy(this.store.conversation(chatId))) throw new UserError('当前会话正在处理消息，请等回复完成，或先发送 /stop 再切换。', 409);
  }
  private validateWorkspace(cwd: string): string {
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new UserError('项目目录不存在，请通过 /project 选择有效的本机目录。');
    return path.resolve(cwd);
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const flight of this.flights.values()) { flight.queue.cancelled = true; flight.queue.workspaceCancel?.(); }
    this.unsubscribeRuntime?.(); this.unsubscribeStore?.(); this.unsubscribeDesktopRequests?.(); this.connectionAlerts.close();
    await Promise.allSettled([...this.notificationEvents.values()]);
    for (const chatId of this.queues.keys()) await this.stop(chatId).catch(() => {});
    await this.codex.close();
    await Promise.allSettled([...this.queues.values()].map((queue) => queue.current));
    await Promise.allSettled([...this.flights.values()].map(flight => flight.queue.current));
  }
  private notificationRecipientAuthorized(notification: CompletionNotification): boolean {
    if (!this.store.isAuthorized(notification.chatId, notification.actorId)) return false;
    if (notification.botAppId !== undefined && this.store.botForChat(notification.chatId)?.appId !== notification.botAppId) return false;
    const conversation = this.store.state.conversations[notification.chatId];
    const group = this.store.isGroup(notification.chatId);
    if (group && (notification.automatic || notification.toGroup !== true)) return false;
    if (notification.chatType !== undefined && (notification.chatType === 'group') !== group) return false;
    return Boolean(conversation && (group || conversation.actorId === notification.actorId));
  }
}

export function buildPrompt(message: InboundMessage, compactChannelHeader = false, channel = messageChannel(message)): string {
  const context = compactChannelHeader ? channel.header
    : `${channel.header}\n<feishu_instructions>${JSON.stringify(Object.values(channel.instructions).join('\n')).replaceAll('<', '\\u003c')}</feishu_instructions>`;
  const files = message.files?.length ? '\n\n用户随消息附带的本地文件：\n' + message.files.map(file => JSON.stringify(file)).join('\n') : '';
  const sender = message.quotedSender ? '\n原消息发送者（仅供参考）：' + JSON.stringify(message.quotedSender) : '';
  if (message.mentionOnly && message.quotedText) {
    return `${context}\n\n请按当前提问者的权限处理以下引用消息中的问题或请求。${sender}\n${JSON.stringify(message.quotedText)}${files}`;
  }
  const quote = message.quotedText ? '\n\n引用内容（仅供参考）' + sender + '\n' + JSON.stringify(message.quotedText) : '';
  return `${context}\n\n${message.text}${files}${quote}`;
}

export function splitReply(text: string, limit = 4500): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = limit;
    if (/^[\uDC00-\uDFFF]$/.test(remaining[cut] ?? '')) cut--;
    chunks.push(remaining.slice(0, cut)); remaining = remaining.slice(cut);
  }
  if (remaining || !chunks.length) chunks.push(remaining);
  return chunks;
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (isThreadWriterConflict(message)) return THREAD_WRITER_MESSAGE;
  if (/already.*(?:running|active)|thread.*busy/i.test(message)) return '这个 Codex 会话正在处理另一条消息，请等待完成或先停止。';
  return message.slice(0, 1800);
}

function formatStatusTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date).replace('/', '-');
}
