import http from 'node:http';
import { spawn } from 'node:child_process';
import { TaskRecords } from './records.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, localDay, defaultDataDir } from './store.js';
import { Bridge, UserError, errorText } from './bridge.js';
import { CodexClient } from './codex.js';
import { CompatibilityMonitor } from './compatibility.js';
import { GROUP_CONTEXT_PATH, groupContextScope, MESSAGE_CONNECTION_PATH, MESSAGE_SEND_PATH, MessageSendError } from './message-request.js';
import { DefaultMessageSender } from './message-sender.js';
import { readRuntimeConfig } from './runtime-config.js';
import { discoverProjects, discoverThreads } from './discovery.js';
import { FeishuClient, FeishuCredentialVerificationError, verifyFeishuCredentials } from './feishu.js';
import { evaluatePermissions, type PermissionCheck } from './feishu-permissions.js';
import { assertWriteAllowed, readDesktopRuntimeStatus } from './write-gate.js';
import { parseRoute } from './routing.js';
import type { BotProfile, BridgeConfig, BridgeEvent, CodexRuntime, ConnectionStatus, FeishuOptions, FeishuTransport, Project, ThreadSummary } from './types.js';

const PRODUCT_VERSION = productVersion();

export async function startServer(options: { port?: number; dataDir?: string; codex?: CodexRuntime; staticDir?: string; writeGateFile?: string; discovery?: { projects: () => Promise<Project[]>; threads: (cwd: string) => Promise<ThreadSummary[]> }; feishu?: { verifyCredentials?: (appId: string, appSecret: string) => Promise<void>; createTransport?: (options: FeishuOptions) => FeishuTransport } } = {}) {
  const dir = options.dataDir ?? defaultDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const releaseLock = acquireLock(dir);
  let store: Store;
  try { store = new Store(dir); } catch (e) { releaseLock(); throw e; }
  const safeText = (text: string, ...extraSecrets: string[]) => {
    let safe = text;
    for (const secret of [store.config.appSecret, ...extraSecrets]) if (secret) safe = safe.split(secret).join('[已隐藏]');
    return safe.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[已隐藏]').slice(0, 1500);
  };
  const port = options.port ?? Number(process.env.FEISHU_CODEX_PORT || 8790);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的服务端口');
  const desktopLink = process.env.FEISHU_CODEX_DESKTOP_HOST === '1' ? process.env.FEISHU_CODEX_LINK_DIR : undefined;
  const runtime = desktopLink ? { mode: 'shared' as const, websocketUrl: undefined } : readRuntimeConfig(store.dir);
  const gateFile = options.writeGateFile ?? process.env.FEISHU_CODEX_WRITE_GATE_FILE;
  const checkWrite = async () => { try { await assertWriteAllowed(gateFile); } catch (error) { throw new UserError(errorText(error), 503); } };
  const compatibility = desktopLink ? new CompatibilityMonitor(desktopLink, () => publish({ type: 'state' })) : undefined;
  const codex = options.codex ?? new CodexClient({ desktopLink, websocketUrl: runtime.websocketUrl,
    channelSupport: compatibility ? connection => compatibility.requireContext(connection.desktopRevision) : undefined,
    canWatch: async () => { try { await checkWrite(); return true; } catch { return false; } },
    isExcludedThread: threadId => store.isExcludedThread(threadId),
  });
  const projects = async () => {
    const discovered = await (options.discovery?.projects ?? discoverProjects)();
    const known = new Map(discovered.map((project) => [canonical(project.path), project]));
    for (const cwd of [store.config.defaultWorkspace, ...Object.values(store.state.conversations).map((item) => item.cwd)]) {
      if (cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() && !known.has(canonical(cwd))) known.set(canonical(cwd), { path: cwd, name: path.basename(cwd), threadCount: 0, lastActiveAt: '' });
    }
    return [...known.values()];
  };
  const threads = options.discovery?.threads ?? discoverThreads;
  const records = new TaskRecords(store, codex);
  const bridge = new Bridge(store, codex, { projects, threads, assertCanWrite: checkWrite });
  if (!store.choices.length) void bridge.startNotificationTracking().catch((error) => store.log('warn', `桌面任务通知监听启动失败：${errorText(error)}`));
  const subscribers = new Set<http.ServerResponse>();
  let eventSequence = 0;
  const broadcast = (frame: string) => {
    for (const subscriber of subscribers) {
      if (subscriber.destroyed || subscriber.writableLength > 256 * 1024) { subscribers.delete(subscriber); subscriber.destroy(); }
      else subscriber.write(frame);
    }
  };
  const publish = (event: BridgeEvent) => {
    const safe = { type: event.type, chatId: event.chatId, threadId: event.threadId };
    const frame = `id: ${++eventSequence}\nevent: ${event.type}\ndata: ${JSON.stringify(safe)}\n\n`;
    broadcast(frame);
  };
  const unsubscribeBridge = bridge.subscribe(publish);
  const heartbeat = setInterval(() => {
    broadcast(': heartbeat\n\n');
  }, 10_000);
  heartbeat.unref();
  let previousHostStatus = '';
  const hostHeartbeat = gateFile ? setInterval(() => {
    compatibility?.refresh();
    const { updatedAt: _updated, ...status } = readDesktopRuntimeStatus(gateFile);
    const current = JSON.stringify(status);
    if (status.state === 'ready') bridge.reportConnectionState(false);
    else if (status.state !== 'starting' && status.state !== 'stopping' && status.desktop?.mode !== 'independent') bridge.reportConnectionState(true);
    void bridge.flushConnectionAlerts().catch(error => store.log('warn', `连接提示检查失败：${errorText(error)}`));
    if (current !== previousHostStatus) { previousHostStatus = current; publish({ type: 'runtime' }); }
  }, 3000) : undefined;
  hostHeartbeat?.unref();
  compatibility?.refresh();
  const startedAt = new Date().toISOString();
  const csrfToken = crypto.randomBytes(32).toString('hex');
  type BotConnection = { status: ConnectionStatus; detail?: string };
  let connection: BotConnection = { status: 'stopped' };
  const connectionFor = () => connection;
  let transport: FeishuTransport | undefined;
  let permissionCheck: PermissionCheck | undefined;
  const messageSender = new DefaultMessageSender(store, () => bridge.transport);
  const messageToken = crypto.randomBytes(32).toString('hex');
  const requireBot = (botId: string): BotProfile => {
    const bot = store.bot(botId);
    if (!bot) throw new UserError('这个机器人不存在，请刷新页面。', 404);
    return bot;
  };
  let changingConnection = false;
  let closing: 'scheduled' | 'inProgress' | undefined;
  const assertOpen = () => { if (closing) throw new UserError('服务正在关闭，请稍后刷新。', 503); };
  let codexStatus: Awaited<ReturnType<typeof codex.status>> = { available: false };
  let statusAt = 0;
  let statusPromise: Promise<void> | undefined;
  const checkCodex = async () => {
    if (statusAt && Date.now() - statusAt < 10_000) return;
    statusPromise ??= codex.status().then((result) => {
      const changed = JSON.stringify(codexStatus) !== JSON.stringify(result);
      codexStatus = result; statusAt = Date.now();
      if (changed) publish({ type: 'runtime' });
    })
      .catch((error) => { codexStatus = { available: false, error: errorText(error) }; statusAt = Date.now(); })
      .finally(() => { statusPromise = undefined; });
    await statusPromise;
  };
  // One in-flight check per connection. Only the current bot can publish its result.
  const checkPermissions = async (client: FeishuTransport) => {
    if (closing || transport !== client || !client.checkPermissions || permissionCheck?.checking) return;
    const pending: PermissionCheck = { items: [], ...permissionCheck, checking: true };
    permissionCheck = pending;
    publish({ type: 'state' });
    let items: PermissionCheck['items'] = [];
    let note: string | undefined;
    try {
      const input = await client.checkPermissions();
      if (input.scopes || input.events || input.callbacks || input.callbackMode) items = evaluatePermissions(input);
      if (input.note) note = safeText(input.note);
    } catch {
      note = '暂时无法获取飞书配置，请稍后重新检测。';
    }
    if (closing || transport !== client || permissionCheck !== pending) return;
    permissionCheck = { checking: false, checkedAt: new Date().toISOString(), items, note };
    publish({ type: 'state' });
  };
  const closeTransport = async () => {
    const previous = transport;
    permissionCheck = undefined;
    bridge.cancelGroupSync();
    transport = bridge.transport = undefined;
    await previous?.close();
  };
  const startTransport = async (bot: BotProfile) => {
    if (closing) throw new UserError('服务正在关闭。', 503);
    let settleReady!: (status: ConnectionStatus) => void;
    const ready = new Promise<ConnectionStatus>((resolve) => { settleReady = resolve; });
    let candidate!: FeishuTransport;
    let lastPermissionError = 0;
    candidate = (options.feishu?.createTransport ?? ((value) => new FeishuClient(value)))({
      appId: bot.appId, appSecret: bot.appSecret,
      attachmentDir: path.join(store.dir, 'attachments', bot.id),
      allowGroup: chat => !closing && transport === candidate && !!store.config.allowedGroups?.includes(chat),
      allowAttachments: (actor, chat, type) => !closing && transport === candidate && store.isAuthorized(chat || actor, actor, type),
      onMessage: async message => {
        if (!closing && transport === candidate && !changingConnection) await bridge.receive(message);
      },
      onGroupEvent: async event => {
        if (!closing && !changingConnection && transport === candidate) await bridge.groupEvent(event);
      },
      onPermissionError: () => {
        if (bridge.transport !== candidate || Date.now() - lastPermissionError < 60_000) return;
        lastPermissionError = Date.now();
        void checkPermissions(candidate);
      },
      onStatus: (status, detail) => {
        if (transport !== candidate) return;
        detail = detail ? safeText(detail, bot.appSecret) : undefined;
        if (status !== 'connected') bridge.cancelGroupSync();
        bridge.transport = status === 'connected' ? candidate : undefined;
        connection = { status, ...(detail ? { detail } : {}) };
        store.log(status === 'error' ? 'error' : 'info', `${bot.name}连接：${status}${detail ? ' · ' + detail : ''}`);
        publish({ type: 'state' });
        if (status === 'connected' || status === 'error') settleReady(status);
        if (status === 'connected' && (!permissionCheck?.checkedAt || Date.now() - Date.parse(permissionCheck.checkedAt) >= 60_000)) {
          void checkPermissions(candidate);
        }
        if (status === 'connected' && !changingConnection) queueMicrotask(deliverPending);
      },
      log: (level, text) => store.log(level, safeText(text, bot.appSecret))
    });
    transport = candidate;
    connection = { status: 'connecting', detail: '正在建立飞书长连接' };
    publish({ type: 'state' });
    await candidate.start();
    return { ready };
  };
  const waitForConnected = async (ready: Promise<ConnectionStatus>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const status = await Promise.race([ready, new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), 15_000); })]);
      if (status !== 'connected') throw new UserError('飞书长连接未建立，请检查网络和应用的长连接配置。', 503);
    } finally { if (timer) clearTimeout(timer); }
  };
  const deliverPending = () => {
    if (bridge.transport?.listGroups) void bridge.syncGroups().catch(error => {
      if (!closing) store.log('warn', '群聊同步失败，请在访问管理中重试。' + safeText(errorText(error)));
    });
    void bridge.refreshGroups().catch(error => store.log('warn', '群信息刷新失败 ' + errorText(error)));
    void bridge.deliverPendingNotifications().catch((error) => store.log('warn', `待发送的桌面任务通知检查失败：${errorText(error)}`));
    void bridge.deliverPendingArtifacts().catch((error) => store.log('warn', `待发送的飞书成品检查失败：${errorText(error)}`));
  };
  const setConnection = async (enabled: boolean, botId = 'default', initialStart = false) => {
    if (changingConnection) throw new UserError('连接状态正在更新，请稍后重试。', 409);
    if (!initialStart && bridge.hasActiveWork()) throw new UserError('请先停止正在执行的对话，再调整连接。', 409);
    const bot = requireBot(botId);
    if (enabled && (!bot.appId || !bot.appSecret)) throw new UserError('请先填写飞书 App ID 和 App Secret。');
    if (bot.enabled === enabled && ((enabled && connectionFor().status === 'connected') || (!enabled && !transport))) return;
    changingConnection = true;
    try {
      await closeTransport();
      connection = { status: 'stopped' };
      store.saveBot(botId, { enabled });
      if (enabled) {
        await startTransport(requireBot(botId));
        deliverPending();
      }
    } catch (error) {
      connection = { status: 'error', detail: safeText(errorText(error)) };
      await closeTransport().catch(() => {});
      throw error;
    } finally { changingConnection = false; publish({ type: 'state' }); }
  };

  const activateCredentials = async (appId: string, appSecret: string, botId = 'default', patch: Partial<BotProfile> = {}) => {
    if (changingConnection) throw new UserError('连接状态正在更新，请稍后重试。', 409);
    if (bridge.hasActiveWork()) throw new UserError('请等当前对话完成后再更换应用凭据。', 409);
    if (!/^cli_[\da-f]{16}$/i.test(appId) || !appSecret) throw new UserError('请填写有效的飞书 App ID 和 App Secret。');
    changingConnection = true;
    const previous = store.bot(botId);
    const original = store.config;
    if (previous && previous.appId !== appId && (previous.allowedActors.length || previous.allowedGroups.length)) {
      // open_id belongs to an application, so authorizations never carry to a replacement application.
      patch = { ...patch, allowedActors: [], allowedGroups: [] };
    }
    let swapped = false;
    try {
      try { await (options.feishu?.verifyCredentials ?? verifyFeishuCredentials)(appId, appSecret); }
      catch (error) {
        if (error instanceof FeishuCredentialVerificationError) throw new UserError(safeText(error.message, appSecret), error.invalid ? 400 : 503);
        throw new UserError('暂时无法向飞书验证应用凭据，请检查网络后重试。', 503);
      }
      if (closing) throw new UserError('服务正在关闭，请重新打开后连接。', 503);
      if (bridge.hasActiveWork()) throw new UserError('验证期间有对话开始执行，请等任务完成后重试连接。', 409);
      swapped = true;
      await closeTransport();
      connection = { status: 'stopped' };
      store.saveBot(botId, { ...patch, appId, appSecret, enabled: true });
      const { ready } = await startTransport(requireBot(botId));
      await waitForConnected(ready);
      if (previous && previous.appId !== appId) store.resetBotBindings();
      deliverPending();
      return { config: store.publicConfig(), connection };
    } catch (error) {
      if (swapped) {
        await closeTransport().catch(() => {});
        store.saveConfig(original);
        connection = { status: 'stopped' };
        if (previous?.enabled) {
          try { const { ready } = await startTransport(previous); await waitForConnected(ready); deliverPending(); }
          catch { store.log('error', '原飞书连接恢复失败，请手动重试连接。'); }
        }
      }
      throw error;
    } finally { changingConnection = false; publish({ type: 'state' }); }
  };

  const server = http.createServer(async (request, response) => {
    try {
      assertOpen();
      const requestHost = request.headers.host ?? '';
      const host = new URL(`http://${requestHost}`);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) throw new UserError('只接受本机访问。', 403);
      const origin = request.headers.origin;
      if (origin && origin !== `http://${requestHost}`) throw new UserError('不接受跨站请求。', 403);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.feishucdn.com https://*.feishu.cn https://*.larksuitecdn.com https://*.larkoffice.com https://*.larksuite.com; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
      const url = new URL(request.url ?? '/', host);
      if (url.pathname === '/health' && request.method === 'GET') return json(response, { status: 'ok', name: 'feishu-codex', version: PRODUCT_VERSION, pid: process.pid });
      if (url.pathname === MESSAGE_CONNECTION_PATH || url.pathname === MESSAGE_SEND_PATH || url.pathname === GROUP_CONTEXT_PATH) {
        if (origin || request.headers['sec-fetch-site']) throw new UserError('即时消息接口仅供本机 MCP 调用。', 403);
        if (url.pathname === MESSAGE_CONNECTION_PATH && request.method === 'GET') return json(response, { name: 'feishu-codex-message', token: messageToken });
        if (url.pathname === MESSAGE_CONNECTION_PATH || request.method !== 'POST') throw new UserError('请求方法不支持。', 405);
        const token = request.headers['x-feishu-mcp-token'];
        if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(messageToken))) throw new UserError('MCP 连接已失效，请重新连接。', 403);
        if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new UserError('请使用 JSON 请求。', 415);
        const input = await readBody(request);
        assertOpen();
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        if (response.destroyed || request.aborted) cancel();
        try {
          const engine = request.headers['x-feishu-mcp-engine'] ?? 'codex';
          if (engine !== 'codex') throw new UserError('旧版消息工具已停用。', 400);
          if (url.pathname === GROUP_CONTEXT_PATH) {
            const { threadId, turnId } = groupContextScope(input);
            return json(response, { text: await bridge.groupContext(threadId, turnId, controller.signal) });
          }
          return json(response, await messageSender.send(input, controller.signal));
        }
        finally { response.off('close', cancel); }
      }
      if (url.pathname.startsWith('/api/')) {
        if (request.method !== 'GET') {
          if (request.headers['x-bridge-token'] !== csrfToken) throw new UserError('页面连接已更新，请刷新后重试。', 403);
          if (!request.headers['content-type']?.includes('application/json')) throw new UserError('请使用 JSON 请求。', 415);
        }
        if (request.method === 'GET' && url.pathname === '/api/state') {
          void checkCodex();
          return json(response, {
            csrfToken, service: { name: 'Feishu Codex', version: PRODUCT_VERSION, startedAt, uptimeSeconds: Math.floor((Date.now() - Date.parse(startedAt)) / 1000) },
            config: store.publicConfig(), connection: connectionFor(), permissionCheck, compatibility: compatibility ? compatibility.report ?? null : undefined,
            codex: { ...codexStatus, mode: runtime.mode },
            runtime: readDesktopRuntimeStatus(gateFile),
            stats: { messagesToday: store.state.dailyMessages[localDay()] ?? 0, totalTurns: store.state.totalTurns },
            pendingActors: store.state.pendingActors, adminCandidates: store.adminCandidates(),
            pendingGroups: store.state.pendingGroups, groupsSyncedAt: store.state.groupsSyncedAt,
            migration: store.choices, notificationTargets: store.notificationTargets(),
            groupSessions: bridge.groupSessions(), operations: records.list(),
            activeWork: bridge.hasActiveWork() || messageSender.hasPending(), logs: store.state.logs
          });
        }
        if (request.method === 'GET' && url.pathname === '/api/idle-state') {
          const state = bridge.shutdownState();
          return json(response, { ...state, csrfToken, activeWork: state.activeWork || messageSender.hasPending() });
        }
        if (request.method === 'GET' && url.pathname === '/api/runtime-status') return json(response, readDesktopRuntimeStatus(gateFile));
        if (request.method === 'GET' && url.pathname === '/api/events') {
          if (subscribers.size >= 16) throw new UserError('打开的管理窗口过多，请关闭多余窗口后重试。', 429);
          response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          response.write(`event: state\ndata: ${JSON.stringify({ type: 'state', reconnect: true })}\n\n`);
          subscribers.add(response);
          response.once('close', () => subscribers.delete(response));
          return;
        }
        if (request.method === 'GET' && url.pathname === '/api/models') return json(response, { models: await codex.models() });
        if (request.method === 'GET') throw new UserError('没有这个接口', 404);
        const body = await readBody(request);
        assertOpen();
        if (store.choices.length && url.pathname !== '/api/shutdown') {
          if (request.method !== 'POST' || url.pathname !== '/api/migration') throw new UserError('请先选择要保留的机器人', 409);
          const choice = required(body.id, '机器人编号');
          if (!store.choices.some(c => c.id === choice)) throw new UserError('无效机器人');
          store.load(choice);
          if (store.config.enabled) await setConnection(true, 'default', true);
          await bridge.startNotificationTracking();
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/records') {
          void records.recover(() => !closing, () => publish({ type: 'state' }))?.catch(() => store.log('warn', '暂时无法读取历史任务。'));
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/records/detail') {
          const op = store.state.operations[required(body.id, '任务编号')];
          if (!op || op.source !== 'feishu') throw new UserError('未找到飞书任务。', 404);
          return json(response, records.details(op));
        }
        if (request.method === 'POST' && url.pathname === '/api/open-thread') {
          const threadId = required(body.threadId, '会话编号');
          if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId)
              || store.isExcludedThread(threadId) || !store.state.threadBindings[threadId]) throw new UserError('该会话不可用。');
          if (process.platform !== 'win32') throw new UserError('请在 Windows 桌面打开会话。');
          await new Promise<void>((resolve, reject) => {
            const child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), ['codex://threads/' + threadId],
              { windowsHide: true, stdio: 'ignore' });
            child.once('error', reject);
            child.once('spawn', () => { child.unref(); resolve(); });
          });
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/compatibility/check') {
          if (!compatibility) throw new UserError('仅桌面接入支持兼容性自检。', 409);
          compatibility.refresh(true);
          if (!compatibility.report) throw new UserError('请先打开 Codex 并连接飞书。', 409);
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/permissions/check') {
          if (changingConnection || !bridge.transport?.checkPermissions) throw new UserError('请先连接飞书机器人再检测。', 409);
          void checkPermissions(bridge.transport);
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/groups/sync') {
          if (changingConnection) throw new UserError('连接状态正在更新，请稍后重试。', 409);
          try { return json(response, await bridge.syncGroups()); }
          catch (error) {
            if (error instanceof UserError) throw error;
            store.log('warn', '群聊同步失败 ' + safeText(errorText(error)));
            throw new UserError('群聊同步失败，请检查网络和飞书群信息权限后重试。', 503);
          }
        }
        if (request.method === 'POST' && url.pathname === '/api/groups/reset') {
          const targets = body.sessions;
          if (!targets || typeof targets !== 'object' || Array.isArray(targets) || !Object.keys(targets).length
             || Object.entries(targets).some(([id, thread]) => !/^oc_[\w-]+$/.test(id) || typeof thread !== 'string')) throw new UserError('请选择有效的群会话。');
          const workspace = body.groupWorkspace === undefined ? undefined : validateConfig({ groupWorkspace: body.groupWorkspace }).groupWorkspace;
          return json(response, await bridge.resetGroups(targets as Record<string, string>, workspace));
        }
        if (request.method === 'POST' && url.pathname === '/api/credentials') {
          requireBot('default');
          const credentials = validateConfig(body);
          const appId = credentials.appId ?? store.config.appId;
          const appSecret = credentials.appSecret ?? (appId === store.config.appId ? store.config.appSecret : '');
          return json(response, await activateCredentials(appId, appSecret));
        }
        if (request.method === 'PUT' && url.pathname === '/api/config') {
          if (changingConnection) throw new UserError('连接状态正在更新，请稍后重试。', 409);
          const patch = validateConfig(body);
          if (body.adminId !== undefined) {
            if (body.adminId !== '' && (typeof body.adminId !== 'string' || !store.adminCandidates().includes(body.adminId))) throw new UserError('请从当前机器人的可选账号中选择管理员');
            patch.adminId = String(body.adminId) || undefined;
          }
          const credentialsChanged = (patch.appId !== undefined && patch.appId !== store.config.appId) || Boolean(patch.appSecret && patch.appSecret !== store.config.appSecret);
          if (credentialsChanged && bridge.hasActiveWork()) throw new UserError('请等当前对话完成后再更换应用凭据。', 409);
          const appChanged = patch.appId !== undefined && patch.appId !== store.config.appId;
          if (appChanged) {
            if (!patch.appSecret) patch.appSecret = '';
            patch.allowedActors = []; patch.allowedGroups = []; patch.adminId = undefined;
          }
          if (patch.allowedGroups?.some(id => store.state.departedGroupNames?.[id])) throw new UserError('机器人已不在该群，请重新同步群聊。', 409);
          for (const key of ['desktopNotificationTarget'] as const) {
            const target = patch[key];
            if (!target) continue;
            const matches = (candidate: NonNullable<BridgeConfig[typeof key]>) => candidate.chatId === target.chatId
              && candidate.actorId === target.actorId && candidate.botAppId === target.botAppId;
            if (!store.notificationTargets(store.config).some(matches)
                || !store.notificationTargets({ ...store.config, ...patch }).some(matches)) {
              throw new UserError('默认通知接收位置不可用，请选择仍获授权的飞书私聊。');
            }
          }
          if (patch.groupWorkspace) bridge.checkGroupWorkspaceChange();
          if (credentialsChanged && store.config.enabled) await setConnection(false);
          if (patch.defaultWorkspace && !store.config.groupWorkspace && !patch.groupWorkspace) patch.groupWorkspace = store.config.defaultWorkspace;
          store.saveConfig(patch);
          if (appChanged) store.resetBotBindings();
          store.log('info', '已保存连接设置');
          return json(response, { config: store.publicConfig() });
        }
        if (request.method === 'POST' && url.pathname === '/api/connection') {
          if (typeof body.enabled !== 'boolean') throw new UserError('缺少连接开关');
          await setConnection(body.enabled);
          return json(response, { connection: connectionFor() });
        }
        if (request.method === 'POST' && url.pathname === '/api/actors') {
          const actorId = required(body.actorId, '账号 ID');
          const botId = optional(body.botId) ?? 'default';
          requireBot(botId);
          if (!/^ou_[\w-]+$/.test(actorId)) throw new UserError('飞书账号 ID 或授权操作无效。');
          if (body.alias !== undefined || body.refresh === true) {
            if (store.config.adminId !== actorId && !store.config.allowedActors.includes(actorId) && !store.state.pendingActors.some(a => a.actorId === actorId)
                && !Object.values(store.state.operations).some(op => op.actorId === actorId)) throw new UserError('未找到该账号。');
            if (body.alias !== undefined) store.updateActor(actorId, { alias: validateString(body.alias, '用户备注', 80) });
            const found = body.refresh !== true || await bridge.refreshActor(actorId, true);
            return json(response, { ok: true, warning: found ? undefined : '未获取到飞书姓名，请检查通讯录权限或设置本地备注。' });
          }
          if (typeof body.allow !== 'boolean') throw new UserError('飞书账号 ID 或授权操作无效。');
          if (body.setup) {
            if (changingConnection || store.config.allowedActors.length || store.config.adminId || store.config.desktopNotificationTarget) {
              throw new UserError('首次设置已不可用，请刷新后分别设置私聊、管理员和通知接收人。', 409);
            }
            if (!body.allow || !store.state.pendingActors.some(a => a.actorId === actorId && (a.botId ?? 'default') === botId
              && /^oc_[\w-]+$/.test(a.chatId) && !store.isGroup(a.chatId))) throw new UserError('请从私聊申请中选择管理员。');
          }
          store.authorize(actorId, body.allow, botId, body.setup === true);
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/groups') {
          const botId = optional(body.botId) ?? 'default';
          requireBot(botId);
          const chatId = required(body.chatId, '群 ID');
          if (!/^oc_[\w-]+$/.test(chatId)) throw new UserError('无效群聊 ID');
          const settings = body.alias !== undefined ? { alias: validateString(body.alias, '群备注', 80) } : {};
          if (changingConnection || !store.knownGroups().has(chatId)) throw new UserError('群聊列表已变化，请刷新后重试。', 409);
          if (body.allow !== undefined) {
            if (typeof body.allow !== 'boolean') throw new UserError('群聊开关无效');
            store.authorizeGroup(botId, chatId, body.allow, settings);
          } else if (Object.keys(settings).length) store.updateGroup(chatId, settings);
          if (body.refresh || body.allow) await bridge.refreshGroup(chatId, true);
          else if (body.alias !== undefined) await bridge.syncGroupTitle(chatId);
          return json(response, { ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/api/shutdown') {
          if (body.confirmed !== true && (bridge.hasActiveWork() || messageSender.hasPending() || bridge.pendingRequests().length)) {
            throw new UserError('仍有任务、待发送消息或待处理请求，请先处理完再退出。', 409);
          }
          // Stop admitting new work while the shutdown response is being flushed.
          closing = 'scheduled';
          json(response, { ok: true });
          setTimeout(() => { void close().finally(() => { if (isMain()) process.exit(0); }); }, 100);
          return;
        }
        throw new UserError('没有这个接口', 404);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new UserError('不支持的请求方法', 405);
      const staticDir = options.staticDir || process.env.FEISHU_CODEX_UI_DIR || defaultStaticDir();
      const asset = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).slice(1);
      if (!asset || asset.includes('\\') || asset.split('/').some((part) => part === '..' || part.startsWith('.')) || !/\.(html|js|css|svg|png|ico|woff2)$/.test(asset)) throw new UserError('页面不存在', 404);
      const file = path.resolve(staticDir, asset);
      if (!file.startsWith(path.resolve(staticDir) + path.sep)) throw new UserError('页面不存在', 404);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UserError('页面资源尚未准备好', 404);
      const contentTypes: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8' };
      response.setHeader('Content-Type', contentTypes[path.extname(asset)]!);
      response.end(request.method === 'HEAD' ? undefined : fs.readFileSync(file));
    } catch (error) {
      if (!response.headersSent) json(response, { error: safeText(errorText(error)) }, error instanceof UserError || error instanceof MessageSendError ? error.status : 500);
      else response.end();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5000;
  try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); }
  catch (error) { releaseLock(); throw error; }
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const recordCleanup = setInterval(() => store.pruneTaskRecords(), 60 * 60_000);
  recordCleanup.unref();
  store.log('info', `管理页已启动：http://127.0.0.1:${actualPort}`);
  store.log('info', runtime.mode === 'shared' ? 'Codex 使用共享会话服务' : 'Codex 使用每轮独立进程');
  void checkCodex();
  const startup = (async () => {
    if (store.config.enabled && !store.choices.length) await setConnection(true, 'default', true).catch(e => store.log('error', safeText(errorText(e))));
  })();
  const close = async () => {
    if (closing === 'inProgress') return;
    closing = 'inProgress';
    unsubscribeBridge();
    clearInterval(heartbeat);
    clearInterval(recordCleanup);
    clearInterval(hostHeartbeat);
    for (const subscriber of subscribers) subscriber.end();
    subscribers.clear();
    await startup;
    const closeErrors: unknown[] = [];
    await messageSender.close();
    try { await bridge.close(); } catch (error) { closeErrors.push(error); }
    await closeTransport().catch(error => store.log('warn', '飞书连接关闭失败 ' + errorText(error)));
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Browsers may keep speculative sockets open without sending an HTTP request.
      // All model work is stopped above, so no management connection must outlive shutdown.
      server.closeAllConnections();
    });
    releaseLock();
    if (closeErrors.length) throw new AggregateError(closeErrors, '部分对话服务未能正常退出。');
  };
  return { server, store, bridge, port: actualPort, close };
}
function defaultStaticDir(): string {
  const parent = fileURLToPath(new URL('../', import.meta.url));
  const candidates = [path.join(parent, 'ui'), path.join(parent, 'build', 'ui'), path.join(parent, 'public'), path.join(parent, '..', 'public')];
  return candidates.find((directory) => fs.existsSync(path.join(directory, 'index.html')) && (fs.existsSync(path.join(directory, 'assets')) || fs.existsSync(path.join(directory, 'app.js')))) || candidates[0]!;
}

function productVersion(): string {
  for (const relative of ['../package.json', '../../package.json']) {
    try {
      const manifest = JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));
      if (manifest.name === 'feishu-codex' && typeof manifest.version === 'string') return manifest.version;
    } catch { /* Source and packaged server modules have different parent paths. */ }
  }
  return 'unknown';
}

function validateConfig(body: Record<string, unknown>): Partial<BridgeConfig> {
  const result: Partial<BridgeConfig> = {};
  for (const name of ['appId', 'appSecret', 'defaultWorkspace', 'groupWorkspace', 'model', 'effort'] as const) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== 'string' || body[name].length > 1500) throw new UserError(`设置 ${name} 无效`);
    const value = body[name].trim();
    if (name === 'appSecret' && !value) continue;
    result[name] = value;
  }
  if (result.appId && !/^cli_[a-zA-Z0-9]+$/.test(result.appId)) throw new UserError('App ID 应为 cli_ 开头的应用标识。');
  for (const cwd of [result.defaultWorkspace, result.groupWorkspace]) {
    if (cwd !== undefined && (!path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) throw new UserError('请选择存在的本机项目目录。');
  }
  if (body.progress !== undefined) {
    if (typeof body.progress !== 'boolean') throw new UserError('进度设置无效');
    result.progress = body.progress;
  }
  if (body.autoNotifyDesktop !== undefined) {
    if (typeof body.autoNotifyDesktop !== 'boolean') throw new UserError('桌面任务通知设置无效');
    result.autoNotifyDesktop = body.autoNotifyDesktop;
  }
  for (const key of ['notifyDesktopRequests', 'notifyConnectionIssues'] as const) if (body[key] !== undefined) {
    if (typeof body[key] !== 'boolean') throw new UserError('审批或连接提示设置无效');
    result[key] = body[key];
  }
  if (body.desktopNotificationMode !== undefined) {
    if (body.desktopNotificationMode !== 'all' && body.desktopNotificationMode !== 'long') throw new UserError('桌面通知范围无效');
    result.desktopNotificationMode = body.desktopNotificationMode;
  }
  if (body.desktopNotificationMinMinutes !== undefined) {
    if (typeof body.desktopNotificationMinMinutes !== 'number' || !Number.isInteger(body.desktopNotificationMinMinutes)
      || body.desktopNotificationMinMinutes < 1 || body.desktopNotificationMinMinutes > 1440) throw new UserError('通知时长应为 1–1440 的整数分钟');
    result.desktopNotificationMinMinutes = body.desktopNotificationMinMinutes;
  }
  if (body.allowedActors !== undefined) {
    if (!Array.isArray(body.allowedActors) || body.allowedActors.length > 100 || body.allowedActors.some((id) => typeof id !== 'string' || !/^ou_[\w-]+$/.test(id))) throw new UserError('授权名单应为飞书 open_id 列表。');
    result.allowedActors = [...new Set(body.allowedActors as string[])];
  }
  if (body.allowedGroups !== undefined) result.allowedGroups = validateIdList(body.allowedGroups, /^oc_[\w-]+$/, '授权群名单应为飞书 chat_id 列表。');
  if (body.botName !== undefined) result.botName = validateString(body.botName, '机器人名称', 80, true);
  if (body.commonInstructions !== undefined) result.commonInstructions = validateString(body.commonInstructions, '通用指令', 12_000);
  // Allow room for the member rules appended to a legacy 12,000-character persona.
  if (body.roleInstructions !== undefined) result.roleInstructions = validateString(body.roleInstructions, '群聊指令', 13_000);
  if (body.privateRoleInstructions !== undefined) result.privateRoleInstructions = validateString(body.privateRoleInstructions, '私聊指令', 12_000);
  for (const key of ['desktopNotificationTarget'] as const) {
    if (body[key] === undefined) continue;
    const value = body[key];
    if (value === null) result[key] = null;
    else {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('默认通知接收位置格式无效');
      const target = value as Record<string, unknown>;
      if (Object.keys(target).length !== 3 || typeof target.chatId !== 'string' || target.chatId.length > 500
        || typeof target.actorId !== 'string' || !/^ou_[\w-]{1,180}$/.test(target.actorId)
        || typeof target.botAppId !== 'string' || !/^cli_[a-zA-Z0-9]{1,180}$/.test(target.botAppId)) throw new UserError('默认通知接收位置格式无效');
      let route: ReturnType<typeof parseRoute>;
      try { route = parseRoute(target.chatId); } catch { throw new UserError('默认通知接收位置格式无效'); }
      if (!/^oc_[\w-]{1,180}$/.test(route.id)) throw new UserError('默认通知接收位置必须是飞书私聊');
      result[key] = { chatId: target.chatId, actorId: target.actorId, botAppId: target.botAppId };
    }
  }
  return result;
}
function validateString(value: unknown, label: string, max: number, nonempty = false): string {
  if (typeof value !== 'string' || value.length > max || (nonempty && !value.trim())) throw new UserError(`${label}无效`);
  return value.trim();
}
function validateIdList(value: unknown, pattern: RegExp, error: string): string[] {
  if (!Array.isArray(value) || value.length > 100 || value.some(id => typeof id !== 'string' || !pattern.test(id))) throw new UserError(error);
  return [...new Set(value as string[])];
}
function required(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 50_000) throw new UserError(`缺少或无效的${label}`);
  return value.trim();
}
function optional(value: unknown): string | undefined { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }
function canonical(value: string): string { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; }
function json(response: http.ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(value));
}
async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1024 * 1024) throw new UserError('请求内容过大', 413);
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new UserError('请求不是有效的 JSON'); }
}
function acquireLock(dir: string): () => void {
  const file = path.join(dir, 'service.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file); } catch {} }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); alive = true; } catch (checkError) { alive = (checkError as NodeJS.ErrnoException).code === 'EPERM'; } }
      if (alive) throw new Error(`服务已运行（PID ${pid}）。请使用现有管理页。`);
      fs.unlinkSync(file);
    }
  }
  throw new Error('无法取得本地服务锁');
}

function isMain(): boolean { return Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)); }
if (isMain()) {
  startServer().then((app) => {
    const stop = () => { void app.close().finally(() => process.exit(0)); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch((error) => { process.stderr.write(errorText(error) + '\n'); process.exitCode = 1; });
}
