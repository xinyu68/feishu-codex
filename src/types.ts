import type { PermissionInput } from './feishu-permissions.js';

export type ConnectionStatus = 'stopped' | 'connecting' | 'connected' | 'error';
export type BotProfile = {
  id: string; name: string; appId: string; appSecret: string; enabled: boolean;
  allowedActors: string[]; allowedGroups: string[]; roleInstructions: string; privateRoleInstructions?: string; model: string; effort: string;
};
export type BridgeConfig = {
  appId: string; appSecret: string; enabled: boolean; allowedActors: string[];
  groupWorkspace?: string;
  actors?: Record<string, ActorProfile>;
  defaultWorkspace: string; model: string; effort: string; progress: boolean; autoNotifyDesktop: boolean;
  desktopNotificationMode: 'all' | 'long'; desktopNotificationMinMinutes: number;
  notifyDesktopRequests?: boolean;
  notifyConnectionIssues?: boolean;
  botName?: string; commonInstructions?: string; roleInstructions?: string; privateRoleInstructions?: string; allowedGroups?: string[];
  adminId?: string;
  groups?: Record<string, GroupSettings>;
  schema?: number;
  desktopNotificationTarget?: DesktopNotificationTarget | null;
};
export type DesktopNotificationTarget = { chatId: string; actorId: string; botAppId: string };
export type DesktopNotificationTargetOption = DesktopNotificationTarget & { botId: string; botName: string };
export type ActorProfile = { name?: string; alias?: string; avatar?: string; sender?: string; refreshedAt?: number };
export type GroupSettings = {
  mode: 'all' | 'off'; name?: string; avatar?: string; alias?: string; refreshedAt?: number; epoch?: number;
  joinedAt?: number; enabledAt?: number;
};
export type SavedResult = {
  id: string; chatId: string; actorId: string; appId: string; cwd: string; threadId: string; turnId: string;
  text: string; title: string; at: string; messageIds: string[]; sourceId?: string;
};
export type Project = { path: string; name: string; threadCount: number; lastActiveAt: string };
export type ThreadSummary = { id: string; title: string; cwd: string; updatedAt: string; preview: string };
export type ModelInfo = { id: string; name: string; efforts: string[]; defaultEffort: string; isDefault?: boolean };
export type HistoryMessage = { role: 'user' | 'assistant'; text: string; at?: string; id?: string; turnId?: string; phase?: string };
export type Conversation = {
  chatId: string; actorId: string; title: string; cwd: string; threadId?: string;
  botId?: string; rawChatId?: string; chatType?: 'p2p' | 'group'; botName?: string;
  revision?: number;
  threadCreatedAt?: string;
  syncedTitle?: string;
  model?: string; effort?: string; updatedAt: string; preview: string;
  /** First revision allowed to bind a thread after the bot left this group. */
  groupStartRevision?: number;
};
export type LogEntry = { id: string; at: string; level: 'info' | 'warn' | 'error'; text: string };
export type ChatMessage = { id: string; role: 'user' | 'assistant' | 'system'; text: string; at: string; streaming?: boolean; phase?: string; turnId?: string };
export type InboundMessage = {
  id: string; chatId: string; actorId: string; text: string; at?: string;
  /** A group mention with no added text or attachment. A quoted message can supply the question. */
  mentionOnly?: boolean;
  botId?: string; rawChatId?: string; chatType?: 'p2p' | 'group'; senderName?: string; replyTo?: string; quotedText?: string; quotedBot?: boolean; quoteUnavailable?: boolean;
  quotedSender?: string; quoteError?: string;
  inThread?: boolean;
  feishuThreadId?: string;
  images?: string[]; files?: string[]; actionMessageId?: string;
  /** Internal management preview flag; never accepted from Feishu event payloads. */
  localOnly?: boolean;
  expectedRevision?: number;
  expectedThreadId?: string;
  temporary?: boolean;
};
export type CardButton = { label: string; command: string; primary?: boolean };
export type MessageCard = {
  title: string; text: string; tone?: 'blue' | 'green' | 'orange' | 'red'; buttons?: CardButton[];
  /** The conversation associated with this reply's switch button. */
  sessionTitle?: string;
  /** Bridge-resolved recipient identity; never inferred from display names or model text. */
  mention?: { openId: string };
};
export type CodexQuestion = { id: string; question: string; options?: { label: string; description?: string }[] };
export type RuntimeRequest = {
  id: string; kind: 'approval' | 'question'; title: string; text: string;
  questions?: CodexQuestion[];
};
export type RuntimeAnswer = { decision?: 'accept' | 'decline'; answers?: Record<string, { answers: string[] }> };
export type RuntimeRequestContext = { signal: AbortSignal; cancel: (reason?: string) => void };
export type DesktopRuntimeRequest = RuntimeRequestContext & { threadId: string; turnId?: string; request: RuntimeRequest };
export type ChannelInstructions = {
  rules: string; common?: string; private?: string; group?: string; identity?: string;
};
export type CodexRunInput = {
  cwd: string; threadId?: string; prompt: string; images?: string[]; model?: string; effort?: string;
  roleInstructions?: string;
  /** Bridge-owned channel identity; never inferred from user text. */
  channel?: 'feishu' | 'local-preview';
  /** Turn-scoped application context, never saved as native thread instructions. */
  channelInstructions?: ChannelInstructions;
  /** Prevent accidental steering of another user’s turn. */
  allowSteering?: boolean;
  onThread?: (id: string) => void;
  /** Completed Codex commentary only; transport acknowledgements are not task progress. */
  onProgress?: (text: string) => void;
  onRequest?: (request: RuntimeRequest, context?: RuntimeRequestContext) => Promise<RuntimeAnswer>;
  onSubmitted?: (event: { threadId: string; turnId?: string; mode: 'start' | 'steer'; status: 'submitting' | 'submitted' | 'uncertain' | 'rejected' }) => void;
  onBeforeSubmit?: () => void | Promise<void>;
  /** Recheck access and format the message for the connected runtime before submission. */
  preparePrompt?: (threadId: string, options?: { compactChannelHeader: boolean }) => string | Promise<string>;
};
export type RuntimeEvent = { method: string; threadId?: string; turnId?: string; params?: Record<string, unknown> };
export type BridgeEvent = { type: 'state' | 'history' | 'runtime'; chatId?: string; threadId?: string; event?: RuntimeEvent; delta?: { threadId: string; turnId: string; itemId: string; text: string; phase?: string } };
export type Operation = { request?: string; result?: string; sender?: string; summary?: string; id: string; chatId: string; actorId: string; cwd: string; threadId?: string; revision: number; source: 'feishu' | 'management'; status: 'received' | 'submitting' | 'submitted' | 'uncertain' | 'completed' | 'failed'; turnId?: string; mode?: 'start' | 'steer'; at: string; updatedAt: string; error?: string };
export type CompletionNotification = {
  id: string; threadId: string; turnId: string; chatId: string; actorId: string;
  cwd: string; title: string; requestedAt: string;
  status: 'registered' | 'sent' | 'uncertain' | 'cancelled' | 'skipped';
  automatic?: boolean; toGroup?: boolean; sessionTitle?: string; result?: string;
  timing?: TurnTiming; skipReason?: 'short' | 'timing-unavailable';
  outcome?: 'completed' | 'failed' | 'interrupted'; completedAt?: string; messageId?: string;
  /** Pin the receiving application across configuration changes while a task is running. */
  botAppId?: string;
  chatType?: 'p2p' | 'group';
};
export type ArtifactDeliveryResult = {
  path: string; name: string; kind: 'image' | 'file';
  status: 'sent' | 'failed'; messageId?: string; error?: string;
};
export type ArtifactDelivery = {
  id: string; threadId: string; turnId: string; itemId: string; chatId: string; actorId: string;
  requestedAt: string; paths: string[];
  status: 'registered' | 'sending' | 'sent' | 'partial' | 'failed' | 'uncertain';
  results?: ArtifactDeliveryResult[]; summaryMessageId?: string;
};
export type ThreadSettings = { model?: string; effort?: string };
export type RuntimeThreadInfo = ThreadSettings & { threadId: string; cwd: string; title: string; isUserThread?: boolean };
export type TurnTiming = { startedAtMs?: number; completedAtMs?: number; durationMs?: number };
export interface CodexRuntime {
  readonly supportsSteering?: boolean;
  run(input: CodexRunInput): Promise<{ threadId: string; text: string; turnId?: string; images?: string[] }>;
  subscribe?(listener: (event: RuntimeEvent) => void): () => void;
  subscribeDesktopRequests?(listener: (request: DesktopRuntimeRequest) => Promise<RuntimeAnswer | undefined>): () => void;
  watch?(threadId: string): Promise<void>;
  watchLoaded?(): Promise<void>;
  unwatch?(threadId: string): Promise<void>;
  stop(threadId: string): Promise<void>;
  release(threadId: string): Promise<void>;
  models(): Promise<ModelInfo[]>;
  history(threadId: string, turnIds?: string[]): Promise<HistoryMessage[]>;
  status(): Promise<{ available: boolean; version?: string; authenticated?: boolean; error?: string }>;
  threadInfo?(threadId: string): Promise<RuntimeThreadInfo>;
  updateThreadSettings?(threadId: string, settings: ThreadSettings): Promise<void>;
  turnStatus?(threadId: string, turnId: string): Promise<'inProgress' | 'completed' | 'failed' | 'interrupted' | 'unknown'>;
  turnTiming?(threadId: string, turnId: string): Promise<TurnTiming>;
  nameThread?(threadId: string, name: string): Promise<void>;
  close(): Promise<void>;
  usage?(): Promise<CodexUsage>;
}
export type FeishuSendOptions = { replyTo?: string; replyInThread?: boolean; mention?: MessageCard['mention']; signal?: AbortSignal; canSend?: () => boolean };
export type GroupInfo = { chatId: string; name?: string; avatar?: string; dissolved?: boolean };
export type GroupEvent = GroupInfo & {
  kind: 'added' | 'removed' | 'disbanded' | 'updated';
  eventId?: string; at?: number;
};

export interface FeishuTransport {
  isAvailable?(chatId: string): boolean;
  start(): Promise<void>;
  close(): Promise<void>;
  checkPermissions?(): Promise<PermissionInput & { note?: string }>;
  userInfo?(actorId: string): Promise<{ name?: string; avatar?: string }>;
  groupSenderName?(message: InboundMessage): Promise<string | undefined>;
  groupInfo?(chatId: string): Promise<{ name?: string; avatar?: string }>;
  listGroups?(): Promise<GroupInfo[]>;
  groupContext?(message: InboundMessage): Promise<string>;
  sendPost?(chatId: string, text: string, options?: FeishuSendOptions): Promise<string>;
  sendText(chatId: string, text: string, options?: FeishuSendOptions): Promise<string>;
  sendCard(chatId: string, card: MessageCard, options?: FeishuSendOptions): Promise<string>;
  sendImage(chatId: string, imagePath: string, options?: FeishuSendOptions): Promise<string>;
  sendFile(chatId: string, filePath: string, options?: FeishuSendOptions): Promise<string>;
  updateCard(messageId: string, card: MessageCard, options?: FeishuSendOptions): Promise<void>;
  recallCard?(messageId: string): Promise<void>;
  markCompleted?(messageId: string): Promise<void>;
  markFailed?(messageId: string): Promise<void>;
  startTyping(messageId: string): Promise<() => Promise<void>>;
}
export type FeishuOptions = {
  appId: string; appSecret: string; attachmentDir: string;
  onMessage: (message: InboundMessage) => Promise<void>;
  onStatus: (status: ConnectionStatus, detail?: string) => void;
  log: (level: LogEntry['level'], text: string) => void;
  allowAttachments?: (actorId: string, chatId?: string, chatType?: 'p2p' | 'group') => boolean;
  allowGroup?: (chatId: string) => boolean;
  onGroupEvent?: (event: GroupEvent) => void | Promise<void>;
  onPermissionError?: () => void;
};

export type UsageWindow = {
  usedPercent: number | null;
  windowDurationMins: number | null;
  resetsAt: number | null;
};
export type UsageLimit = {
  id: string;
  name: string | null;
  planType: string | null;
  primary: UsageWindow | null;
  secondary: UsageWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
};
export type CodexUsage = {
  accountType: string;
  planType: string | null;
  limits: UsageLimit[];
  resetCredits: number | null;
  ordinaryUsageAllowed: boolean | null;
  fetchedAt: string;
};
