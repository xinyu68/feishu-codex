import { migrate } from './migration.js';
import { effectiveInstructions, INSTRUCTION_DEFAULTS } from './channel-context.js';
import { writeJson } from './atomic-json.js';
import type { ActorProfile, GroupInfo, GroupSettings, SavedResult } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { ArtifactDelivery, BotProfile, BridgeConfig, ChatMessage, CompletionNotification, Conversation, DesktopNotificationTargetOption, LogEntry, Operation } from './types.js';
import { conversationKey, DEFAULT_BOT_ID, parseRoute } from './routing.js';
import type { MessageDelivery } from './message-request.js';
import type { ConnectionIncident } from './connection-alerts.js';

type PendingActor = { actorId: string; chatId: string; botId?: string; lastSeenAt: string };
type PendingGroup = { botId: string; chatId: string; actorId: string; lastSeenAt: string; title?: string };
type SavedState = {
  connectionIncident?: ConnectionIncident;
  groupsSyncedAt?: string;
  departedGroupNames?: Record<string, string>;
  groupEventTimes?: Record<string, number>;
  version: 1; conversations: Record<string, Conversation>; history: Record<string, ChatMessage[]>;
  pendingActors: PendingActor[]; seen: Record<string, number>; logs: LogEntry[];
  totalTurns: number; dailyMessages: Record<string, number>;
  operations: Record<string, Operation>; deliveries: Record<string, { status: 'sending' | 'sent' | 'uncertain'; at: string }>;
  completedTurns: Record<string, string>;
  expiredTaskKeys: Record<string, true>;
  notifications: Record<string, CompletionNotification>;
  artifacts: Record<string, ArtifactDelivery>;
  messageSends: Record<string, MessageDelivery>;
  pendingGroups: PendingGroup[];
  excludedThreads: string[];
  results: Record<string, SavedResult>;
  threadBindings: Record<string, { chatId: string; actorId: string; cwd: string; chatType: 'p2p' | 'group'; roleManaged?: boolean; roleInstructions?: string; title?: string; preview?: string; updatedAt?: string }>;
};

export function defaultDataDir(): string {
  return process.env.FEISHU_CODEX_DATA_DIR || path.join(os.homedir(), '.feishu-codex');
}

export class Store {
  private listeners = new Set<() => void>();
  choices: ReturnType<typeof migrate> = [];
  readonly dir: string;
  config!: BridgeConfig;
  state!: SavedState;
  constructor(dir = defaultDataDir()) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
    this.load();
  }
  load(choice?: string) {
    const dir = this.dir;
    this.choices = migrate(dir, choice);
    const source = this.choices.length ? path.join(dir, '.unconfigured') : dir;
    this.config = readJson(path.join(source, 'config.json'), {
      appId: '', appSecret: '', enabled: false, allowedActors: [],
      defaultWorkspace: process.cwd(), model: '', effort: '', progress: true, autoNotifyDesktop: true,
      desktopNotificationMode: 'long', desktopNotificationMinMinutes: 1, schema: 2, groups: {}, allowedGroups: [], privateRoleInstructions: '',
      notifyDesktopRequests: true, notifyConnectionIssues: true
    } satisfies BridgeConfig);
    // A legacy group persona did not include member rules. Keep it alongside
    // the new defaults until the owner edits the combined group instructions.
    if (this.config.commonInstructions === undefined) {
      this.config.commonInstructions = '';
      if (this.config.roleInstructions?.trim()) {
        this.config.roleInstructions = this.config.roleInstructions.trim() + '\n' + INSTRUCTION_DEFAULTS.roleInstructions;
      }
    }
    this.state = readJson(path.join(source, 'state.json'), {
      version: 1, conversations: {}, history: {}, pendingActors: [], seen: {},
      logs: [], totalTurns: 0, dailyMessages: {}, operations: {}, deliveries: {}, completedTurns: {}, expiredTaskKeys: {}, notifications: {}, artifacts: {}, messageSends: {},
      pendingGroups: [], threadBindings: {}, results: {}, excludedThreads: []
    } satisfies SavedState);
    // Retire only the automatic background cache. Task IDs, results and
    // conversation bindings are still needed for deduplication and replies.
    if ('groupMessages' in this.state || 'groupContextReceipts' in this.state || 'groupMessageSequence' in this.state) {
      for (const key of ['groupMessages', 'groupContextReceipts', 'groupMessageSequence']) Reflect.deleteProperty(this.state, key);
      for (const c of Object.values(this.state.conversations)) Reflect.deleteProperty(c, 'groupContextBoundary');
      for (const binding of Object.values(this.state.threadBindings)) Reflect.deleteProperty(binding, 'groupContextBoundary');
      for (const op of Object.values(this.state.operations)) Reflect.deleteProperty(op, 'groupContext');
      this.atomicWrite('state.json', this.state);
    }
    for (const c of Object.values(this.state.conversations)) {
      if (c.chatType !== 'group') continue;
      if (!c.threadId) c.cwd = this.groupWorkspace(c.chatId);
      else if (!c.threadCreatedAt) {
        c.threadCreatedAt = Object.values(this.state.operations).find(op => op.chatId === c.chatId && op.threadId === c.threadId)?.at;
      }
    }
    for (const conversation of Object.values(this.state.conversations)) {
      conversation.revision ??= 0;
    }
    // A process restart cannot prove whether an in-flight mutation reached Codex.
    // Keep its message identity permanently claimed; recovery only reads history.
    for (const operation of Object.values(this.state.operations)) {
      if (operation.status === 'submitting' || operation.status === 'submitted') operation.status = 'uncertain';
      else if (operation.status === 'received') operation.status = 'failed';
    }
    for (const delivery of Object.values(this.state.deliveries)) if (delivery.status === 'sending') delivery.status = 'uncertain';
    this.state.notifications ??= {};
    this.state.artifacts ??= {};
    this.state.messageSends ??= {};
    for (const delivery of Object.values(this.state.messageSends)) if (delivery.status === 'sending') delivery.status = 'uncertain';
    for (const artifact of Object.values(this.state.artifacts)) if (artifact.status === 'sending') artifact.status = 'uncertain';
    if (this.initializeNotificationTarget()) this.atomicWrite('config.json', this.config);
    this.pruneTaskRecords();
  }
  saveConfig(patch: Partial<BridgeConfig>): void {
    if (this.choices.length) throw new Error('请先选择要保留的机器人');
    const next: BridgeConfig = { ...this.config, ...patch, schema: 2 };
    if (patch.allowedGroups && !patch.groups) {
      next.groups = { ...next.groups };
      for (const id of new Set([...(this.config.allowedGroups ?? []), ...patch.allowedGroups])) {
        const enabled = patch.allowedGroups.includes(id);
        next.groups[id] = { ...next.groups[id], mode: enabled ? 'all' : 'off',
          enabledAt: enabled ? next.groups[id]?.enabledAt ?? Date.now() : undefined };
      }
    }
    // An open_id belongs to one app. A failed credential swap restores the original config explicitly.
    if (next.appId !== this.config.appId && !Object.hasOwn(patch, 'adminId')) delete next.adminId;
    this.initializeNotificationTarget(next);
    this.atomicWrite('config.json', next);
    this.config = next;
    if (patch.groupWorkspace || patch.defaultWorkspace) {
      for (const c of Object.values(this.state.conversations)) {
        if (!c.threadId && c.chatType === 'group') c.cwd = this.groupWorkspace(c.chatId);
      }
    }
    this.emit();
  }
  save(): void {
    if (this.choices.length) return;
    this.atomicWrite('state.json', this.state);
    if (this.initializeNotificationTarget()) this.atomicWrite('config.json', this.config);
    this.emit();
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(): void { for (const listener of this.listeners) { try { listener(); } catch { /* Persistence must not depend on a UI subscriber. */ } } }
  publicConfig() {
    const { appSecret, ...safe } = this.config;
    return { ...safe, ...effectiveInstructions(safe), instructionDefaults: INSTRUCTION_DEFAULTS,
      hasSecret: Boolean(appSecret), departedGroupNames: this.state.departedGroupNames };
  }
  conversation(chatId: string, actorId = '', cwd = this.config.defaultWorkspace, chatType?: 'p2p' | 'group'): Conversation {
    const route = parseRoute(chatId);
    const group = chatType === 'group' || this.isGroup(chatId);
    let conversation = this.state.conversations[chatId];
    if (!conversation) {
      conversation = {
        chatId, actorId, cwd: group ? this.groupWorkspace(route.id) : cwd, title: '新会话', revision: 0,
        botId: route.botId, rawChatId: route.id, chatType: group ? 'group' : 'p2p',
        updatedAt: new Date().toISOString(), preview: ''
      };
      this.state.conversations[chatId] = conversation;
      this.save();
    }
    if (chatType && conversation.chatType !== chatType) { conversation.chatType = chatType; this.save(); }
    return conversation;
  }
  message(chatId: string, role: ChatMessage['role'], text: string, expectedRevision?: number): void {
    if (expectedRevision !== undefined && (this.state.conversations[chatId]?.revision ?? 0) !== expectedRevision) {
      if (role === 'user') { this.countInbound(); this.save(); }
      return;
    }
    const history = this.state.history[chatId] ??= [];
    const firstUserMessage = role === 'user' && !history.some((item) => item.role === 'user');
    history.push({ id: crypto.randomUUID(), role, text, at: new Date().toISOString() });
    if (history.length > 100) history.splice(0, history.length - 100);
    const conversation = this.state.conversations[chatId];
    if (conversation) {
      conversation.updatedAt = new Date().toISOString();
      if (role === 'user') {
        conversation.preview = text.slice(0, 140);
        if (conversation.chatType !== 'group' && !conversation.threadId && firstUserMessage) conversation.title = Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 80).join('') || '新会话';
      }
      const binding = conversation.threadId ? this.state.threadBindings[conversation.threadId] : undefined;
      if (binding) Object.assign(binding, { title: conversation.title, preview: conversation.preview, updatedAt: conversation.updatedAt });
    }
    if (role === 'user') this.countInbound();
    this.save();
  }
  private countInbound(): void {
    const today = localDay();
    this.state.dailyMessages[today] = (this.state.dailyMessages[today] ?? 0) + 1;
    const days = Object.keys(this.state.dailyMessages).sort();
    for (const day of days.slice(0, -30)) delete this.state.dailyMessages[day];
  }
  claim(id: string): boolean {
    if (this.state.operations[id] || this.state.expiredTaskKeys[taskKey(id)]) return false;
    const now = Date.now();
    if (this.state.seen[id] && now - this.state.seen[id] < 24 * 60 * 60_000) return false;
    this.state.seen[id] = now;
    this.state.seen = Object.fromEntries(Object.entries(this.state.seen)
      .filter(([, at]) => now - at < 24 * 60 * 60_000).sort((a, b) => b[1] - a[1]).slice(0, 10_000));
    this.save();
    return true;
  }
  operation(id: string, patch: Partial<Operation>): void {
    const existing = this.state.operations[id];
    const at = new Date().toISOString();
    this.state.operations[id] = { ...existing, ...patch, id, at: existing?.at ?? at, updatedAt: at } as Operation;
    this.save();
  }
  claimDelivery(key: string): boolean {
    if (this.state.deliveries[key]) return false;
    this.state.deliveries[key] = { status: 'sending', at: new Date().toISOString() };
    this.save();
    return true;
  }
  claimCompletion(key: string): boolean {
    if (this.state.completedTurns[key]) return false;
    this.state.completedTurns[key] = new Date().toISOString();
    this.save();
    return true;
  }
  finishDelivery(key: string, status: 'sent' | 'uncertain'): void {
    this.state.deliveries[key] = { status, at: new Date().toISOString() };
    this.save();
  }
  notification(id: string, patch: Partial<CompletionNotification>): CompletionNotification {
    const existing = this.state.notifications[id];
    this.state.notifications[id] = { ...existing, ...patch, id } as CompletionNotification;
    const ordered = Object.values(this.state.notifications).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    this.state.notifications = Object.fromEntries(ordered.slice(0, 300).map(item => [item.id, item]));
    this.save();
    return this.state.notifications[id]!;
  }
  artifact(id: string, patch: Partial<ArtifactDelivery>): ArtifactDelivery {
    const existing = this.state.artifacts[id];
    this.state.artifacts[id] = { ...existing, ...patch, id } as ArtifactDelivery;
    const ordered = Object.values(this.state.artifacts).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    this.state.artifacts = Object.fromEntries(ordered.slice(0, 300).map(item => [item.id, item]));
    this.save();
    return this.state.artifacts[id]!;
  }
  pendingActor(actorId: string, chatId: string, botId = parseRoute(chatId).botId): boolean {
    const old = this.state.pendingActors.find((item) => item.actorId === actorId && (item.botId ?? DEFAULT_BOT_ID) === botId);
    const notify = !old || Date.now() - Date.parse(old.lastSeenAt) > 5 * 60_000;
    if (old) Object.assign(old, { chatId, lastSeenAt: new Date().toISOString() });
    else this.state.pendingActors.push({ actorId, chatId, botId, lastSeenAt: new Date().toISOString() });
    this.state.pendingActors = this.state.pendingActors.slice(-100);
    this.save();
    return notify;
  }
  authorize(actorId: string, allow: boolean, botId = DEFAULT_BOT_ID, setup = false): void {
    const bot = this.bot(botId);
    if (!bot) throw new Error('机器人不存在');
    const allowedActors = bot.allowedActors.filter((id) => id !== actorId);
    if (allow) allowedActors.push(actorId);
    const pending = this.state.pendingActors.find(a => a.actorId === actorId && (a.botId ?? DEFAULT_BOT_ID) === botId);
    this.saveConfig({ allowedActors, ...(setup && allow ? { adminId: actorId } : {}) });
    if (allow && pending && /^oc_[\w-]+$/.test(pending.chatId) && !this.isGroup(pending.chatId)) {
      this.conversation(pending.chatId, actorId, undefined, 'p2p');
      if (setup) this.saveConfig({ desktopNotificationTarget: { actorId, chatId: pending.chatId, botAppId: bot.appId } });
    }
    this.state.pendingActors = this.state.pendingActors.filter((actor) => actor.actorId !== actorId || (actor.botId ?? DEFAULT_BOT_ID) !== botId);
    this.save();
    this.log('info', `${allow ? '已授权' : '已撤销授权'} ${actorId}`);
  }
  log(level: LogEntry['level'], text: string): void {
    let safe = text;
    if (this.config.appSecret) safe = safe.split(this.config.appSecret).join('[已隐藏]');
    safe = safe.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[已隐藏]');
    this.state.logs.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), level, text: safe.slice(0, 1500) });
    this.state.logs = this.state.logs.slice(0, 200);
    this.save();
    process.stdout.write(`[${new Date().toISOString()}] [${level}] ${safe.slice(0, 1500)}\n`);
  }
  private atomicWrite(name: string, value: unknown): void {
    writeJson(path.join(this.dir, name), value);
  }

  bot(id = DEFAULT_BOT_ID, config = this.config): BotProfile | undefined {
    if (id !== DEFAULT_BOT_ID) return;
    return { id, name: config.botName || 'Codex', appId: config.appId, appSecret: config.appSecret, enabled: config.enabled,
      allowedActors: config.allowedActors, allowedGroups: config.allowedGroups ?? [], roleInstructions: config.roleInstructions ?? '',
      privateRoleInstructions: config.privateRoleInstructions, model: config.model, effort: config.effort };
  }
  botForChat(chatId: string) { return this.bot(parseRoute(chatId).botId); }
  saveBot(id: string, patch: Partial<BotProfile>) {
    if (id !== DEFAULT_BOT_ID) throw new Error('机器人不存在');
    const { name, id: _id, ...changes } = patch;
    this.saveConfig({ ...changes, ...(name && { botName: name }) });
  }
  resetBotBindings() {
    this.state.excludedThreads.push(...Object.keys(this.state.threadBindings));
    this.state.expiredTaskKeys = {};
    for (const key of ['conversations','history','results','threadBindings','notifications','artifacts','operations','messageSends'] as const) this.state[key] = {};
    this.state.pendingGroups = []; this.state.pendingActors = [];
    delete this.state.departedGroupNames;
    delete this.state.groupEventTimes;
    delete this.state.groupsSyncedAt;
    this.saveConfig({ groups: {}, actors: {}, adminId: undefined, allowedGroups: [], allowedActors: [], desktopNotificationTarget: undefined });
    this.save();
  }
  rememberThread(conversation: Conversation, roleInstructions?: string): void {
    if (!conversation.threadId) return;
    if (conversation.chatType === 'group' && (this.state.departedGroupNames?.[conversation.chatId]
      || (conversation.revision ?? 0) < (this.state.conversations[conversation.chatId]?.groupStartRevision ?? 0))) {
      if (!this.isExcludedThread(conversation.threadId)) this.state.excludedThreads.push(conversation.threadId);
      return;
    }
    const previous = this.state.threadBindings[conversation.threadId];
    this.state.threadBindings[conversation.threadId] = { chatId: conversation.chatId, actorId: conversation.actorId, cwd: conversation.cwd,
      chatType: this.isGroup(conversation.chatId) ? 'group' : 'p2p',
      title: conversation.title, preview: conversation.preview, updatedAt: conversation.updatedAt,
      // An existing snapshot also pins the absence of a role, including native threads.
      roleManaged: previous ? previous.roleManaged : roleInstructions !== undefined,
      roleInstructions: previous ? previous.roleInstructions : roleInstructions,
    };
  }
  groupName(id: string) {
    const g = this.config.groups?.[id];
    return g?.alias || g?.name || this.state.departedGroupNames?.[id] || '群聊 · ' + id.slice(-6);
  }
  groupWorkspace(id: string) {
    const current = this.state.conversations[id];
    return current?.threadId ? current.cwd : this.config.groupWorkspace || this.config.defaultWorkspace;
  }
  updateActor(id: string, patch: ActorProfile) {
    if (!/^ou_[\w-]+$/.test(id)) return;
    const actors = this.config.actors ?? {};
    this.saveConfig({ actors: { ...actors, [id]: { ...actors[id], ...patch } } });
  }
  actorName(id: string, sender?: string) {
    const profile = this.config.actors?.[id];
    return profile?.alias || profile?.name || sender || profile?.sender || '用户 · ' + id.slice(-6);
  }
  updateGroup(id: string, patch: Partial<GroupSettings>) {
    const previous = this.config.groups?.[id];
    const mode = previous?.mode ?? 'off';
    this.saveConfig({ groups: { ...this.config.groups, [id]: { mode, ...previous, ...patch } } });
  }
  knownGroups() {
    return new Set([...Object.keys(this.config.groups ?? {}), ...(this.config.allowedGroups ?? []),
      ...this.state.pendingGroups.map(g => g.chatId)]);
  }
  applyGroupChanges(items: GroupInfo[], removed: Set<string>, fullSync = false, joinedAt?: number) {
    const known = this.knownGroups();
    const groups = { ...this.config.groups };
    const changed: string[] = [];
    let added = 0, updated = 0;
    for (const { chatId, name, avatar } of items) {
      const old = groups[chatId];
      const next: GroupSettings = {
        mode: 'off', ...old, name: name?.trim().slice(0, 100) || old?.name,
        avatar: avatar?.startsWith('https://') ? avatar : old?.avatar, refreshedAt: Date.now(),
        ...(joinedAt && { joinedAt }),
      };
      // Feishu rotates the numbered CDN host even if the avatar hasn't changed.
      const shard = /^https:\/\/s\d+-imfile\./;
      if (old?.avatar && next.avatar?.replace(shard, '') === old.avatar.replace(shard, '')) next.avatar = old.avatar;
      if (!known.has(chatId)) added++;
      else if (next.name !== old?.name || next.avatar !== old?.avatar) updated++;
      if (next.name !== old?.name) changed.push(chatId);
      groups[chatId] = next;
    }
    const departed = { ...this.state.departedGroupNames };
    for (const { chatId } of items) delete departed[chatId];
    for (const id of removed) {
      departed[id] = this.groupName(id);
      delete groups[id];
    }
    // Revoke access before detaching threads, so active work and approvals stop immediately.
    if (items.length || removed.size) this.saveConfig({
      groups, allowedGroups: (this.config.allowedGroups ?? []).filter(id => !removed.has(id)),
    });
    this.state.departedGroupNames = departed;
    if (removed.size) {
      this.state.pendingGroups = this.state.pendingGroups.filter(g => !removed.has(g.chatId));
      for (const id of removed) {
        const c = this.state.conversations[id];
        if (c) this.state.conversations[id] = {
          chatId: id, chatType: 'group', actorId: '', cwd: this.config.groupWorkspace || this.config.defaultWorkspace,
          title: '新会话', preview: '', updatedAt: new Date().toISOString(), revision: (c.revision ?? 0) + 1,
          groupStartRevision: (c.revision ?? 0) + 1,
        };
        delete this.state.history[id];
      }
      for (const [threadId, binding] of Object.entries(this.state.threadBindings)) {
        if (!removed.has(binding.chatId)) continue;
        this.state.excludedThreads.push(threadId);
        delete this.state.threadBindings[threadId];
      }
      for (const [id, row] of Object.entries(this.state.results)) if (removed.has(row.chatId)) delete this.state.results[id];
      for (const row of Object.values(this.state.notifications)) if (removed.has(row.chatId) && row.status === 'registered') row.status = 'cancelled';
      for (const row of Object.values(this.state.artifacts)) if (removed.has(row.chatId) && row.status === 'registered') row.status = 'failed';
    }
    if (fullSync) this.state.groupsSyncedAt = new Date().toISOString();
    this.save();
    return { added, updated, removed: removed.size, changed };
  }
  isGroup(chatId: string, config = this.config): boolean {
    return this.state.conversations[chatId]?.chatType === 'group' || !!config.groups?.[chatId]
      || !!this.state.departedGroupNames?.[chatId]
      || !!config.allowedGroups?.includes(chatId) || this.state.pendingGroups.some(row => row.chatId === chatId);
  }
  isAuthorized(chatId: string, actorId: string, chatType?: 'p2p' | 'group'): boolean {
    if (chatId === 'local-preview') return true;
    if (!actorId || chatId.startsWith('bot:')) return false;
    const group = this.isGroup(chatId) || chatType === 'group';
    if (!group) return this.config.allowedActors.includes(actorId);
    return !!this.config.allowedGroups?.includes(chatId) &&
      this.config.groups?.[chatId]?.mode === 'all';
  }
  pendingGroup(botId: string, chatId: string, actorId: string): boolean {
    const old = this.state.pendingGroups.find(group => group.botId === botId && group.chatId === chatId);
    const notify = !old || Date.now() - Date.parse(old.lastSeenAt) > 5 * 60_000;
    if (old && !notify) return false;
    if (old) Object.assign(old, { actorId, lastSeenAt: new Date().toISOString() });
    else this.state.pendingGroups.push({ botId, chatId, actorId, lastSeenAt: new Date().toISOString() });
    this.state.pendingGroups = this.state.pendingGroups.slice(-100);
    this.save(); return notify;
  }
  authorizeGroup(botId: string, chatId: string, allow: boolean, settings: Pick<GroupSettings, 'alias'> = {}): void {
    const bot = this.bot(botId);
    if (!bot) throw new Error('机器人不存在');
    const allowedGroups = bot.allowedGroups.filter(id => id !== chatId);
    if (allow) allowedGroups.push(chatId);
    const old = this.config.groups?.[chatId];
    this.saveConfig({ allowedGroups, groups: { ...this.config.groups, [chatId]: {
      ...old, mode: allow ? 'all' : 'off', enabledAt: allow ? Date.now() : undefined,
      epoch: (old?.epoch ?? 0) + 1, ...settings
    } } });
    this.state.pendingGroups = this.state.pendingGroups.filter(group => group.botId !== botId || group.chatId !== chatId);
    this.save();
  }

  notificationTargets(config = this.config): DesktopNotificationTargetOption[] {
    const bot = this.bot(DEFAULT_BOT_ID, config)!;
    return Object.values(this.state.conversations).flatMap(conversation => {
      const route = parseRoute(conversation.chatId);
      if (!/^oc_[\w-]+$/.test(route.id) || conversationKey(route.botId, route.id) !== conversation.chatId
        || !/^ou_[\w-]+$/.test(conversation.actorId) || this.isGroup(conversation.chatId, config)
        || !bot?.appId.trim() || !bot.appSecret.trim() || !bot.allowedActors.includes(conversation.actorId)) return [];
      return [{ chatId: conversation.chatId, actorId: conversation.actorId, botAppId: bot.appId, botId: bot.id, botName: bot.name }];
    });
  }
  private initializeNotificationTarget(config = this.config): boolean {
    if (config.desktopNotificationTarget !== undefined || this.choices.length) return false;
    const candidates = this.notificationTargets(config);
    if (candidates.length !== 1) return false;
    const { chatId, actorId, botAppId } = candidates[0]!;
    config.desktopNotificationTarget = { chatId, actorId, botAppId };
    return true;
  }
  saveResult(row: SavedResult) {
    const ordered = [row, ...Object.values(this.state.results).filter(item => item.id !== row.id)].slice(0, 300);
    this.state.results = Object.fromEntries(ordered.map(item => [item.id, item]));
    this.save();
  }
  isExcludedThread(id: string) { return this.state.excludedThreads.includes(id); }
  isExpiredTurn(threadId: string, turnId: string): boolean {
    return !!this.state.expiredTaskKeys[taskKey(threadId, turnId)];
  }
  pruneTaskRecords(now = Date.now()): void {
    if (this.choices.length) return;
    const cutoff = now - 30 * 24 * 60 * 60_000;
    const expired = Object.values(this.state.operations).filter(op => op.source === 'feishu'
      && ['completed', 'failed', 'uncertain'].includes(op.status)
      && Date.parse(op.updatedAt || op.at) <= cutoff);
    if (!expired.length) return;
    const operations = { ...this.state.operations };
    const expiredTaskKeys = { ...this.state.expiredTaskKeys };
    for (const op of expired) {
      // A delayed Feishu event or Codex snapshot must not replay a forgotten task.
      expiredTaskKeys[taskKey(op.id)] = true;
      if (op.threadId && op.turnId) expiredTaskKeys[taskKey(op.threadId, op.turnId)] = true;
      delete operations[op.id];
    }
    try {
      this.atomicWrite('state.json', { ...this.state, operations, expiredTaskKeys });
    } catch {
      console.warn('运行记录清理暂未写入，稍后自动重试。');
      return;
    }
    Object.assign(this.state, { operations, expiredTaskKeys });
    this.emit();
  }
  adminCandidates(): string[] {
    const ids = new Set(this.config.allowedActors);
    if (this.config.adminId) ids.add(this.config.adminId);
    for (const { actorId, chatId, botId } of this.state.pendingActors) {
      if ((botId ?? DEFAULT_BOT_ID) === DEFAULT_BOT_ID && (chatId === actorId || /^oc_[\w-]+$/.test(chatId)) && !this.isGroup(chatId)) ids.add(actorId);
    }
    for (const op of Object.values(this.state.operations)) {
      if (op.source === 'feishu' && /^oc_[\w-]+$/.test(op.chatId) && this.isGroup(op.chatId)) ids.add(op.actorId);
    }
    return [...ids].filter(id => typeof id === 'string' && /^ou_[\w-]+$/.test(id));
  }
}

function taskKey(...ids: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(ids)).digest('base64url');
}
function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return structuredClone(fallback);
  try { return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }; }
  catch { throw new Error(`无法读取本地配置 ${file}。请修复 JSON 或恢复备份，服务不会覆盖原文件。`); }
}

export function localDay(): string {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
