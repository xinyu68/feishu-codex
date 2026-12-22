import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { RuntimeRequestContext } from './types.js';

export type RpcParams = Record<string, unknown>;
export type RpcMessage = { id?: string | number; method?: string; params?: RpcParams; result?: unknown; error?: { message?: string; code?: number } };
export const IGNORE_SERVER_REQUEST = Symbol('ignore-unowned-server-request');
export class CodexRpcError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}
/** Only transport failures permit reconnecting; RPC rejections keep their original semantics. */
export class CodexTransportError extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); }
}
export interface CodexConnection {
  readonly shared: boolean;
  readonly desktopRevision?: string;
  readonly exited: Promise<void>;
  readonly isClosed: boolean;
  initialized: RpcParams;
  onNotification?: (method: string, params: RpcParams) => void;
  onFailure?: (error: Error) => void;
  onRequest?: (method: string, params: RpcParams, context?: RuntimeRequestContext & { id: string | number }) => Promise<unknown>;
  initialize(): Promise<void>;
  request(method: string, params: RpcParams, timeoutMs?: number): Promise<unknown>;
  close(): Promise<void>;
}

export function validateCodexWebsocketUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Codex 连接地址必须是 ws://127.0.0.1:端口'); }
  const port = Number(url.port);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !Number.isInteger(port) || port < 1024 || port > 65535 || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Codex 连接地址只允许 ws://127.0.0.1:1024..65535，不允许额外路径、远程地址或凭据');
  }
  return url.toString();
}

// Resolve again for every connection. Desktop upgrades and restarts rotate
// both the port and the credential without restarting the Feishu listener.
export function desktopEndpoint(directory: string): { url: string; token: string; revision?: string } {
  try {
    const { url, proxy, revision } = JSON.parse(fs.readFileSync(path.join(directory, 'active.json'), 'utf8'));
    if (!Number.isSafeInteger(proxy) || proxy <= 0) throw new Error();
    const validated = validateCodexWebsocketUrl(url);
    const token = fs.readFileSync(path.join(directory, 'session-' + proxy + '.key'), 'utf8');
    if (!/^[\w-]{43}$/.test(token)) throw new Error();
    return { url: validated, token, ...(typeof revision === 'string' && {revision}) };
  } catch { throw new CodexTransportError('官方 Codex 尚未连接，请打开 Codex 后重试。'); }
}

/** This transport owns only its socket. It never starts, stops or replaces the shared server. */
export class WebsocketCodexConnection implements CodexConnection {
  readonly shared = true;
  readonly desktopRevision?: string;
  readonly exited: Promise<void>;
  initialized: RpcParams = {};
  onNotification?: (method: string, params: RpcParams) => void;
  onFailure?: (error: Error) => void;
  onRequest?: CodexConnection['onRequest'];
  private readonly socket: WebSocket;
  private readonly opened: Promise<void>;
  private closed = false;
  private closing?: Promise<void>;
  private sequence = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly serverRequests = new Map<string, { controller: AbortController; params: RpcParams }>();

  constructor(url: string | undefined, private readonly requestTimeoutMs = 45_000, directory?: string) {
    const endpoint = directory ? desktopEndpoint(directory) : null;
    this.desktopRevision = endpoint?.revision;
    this.socket = new WebSocket(endpoint?.url ?? validateCodexWebsocketUrl(url ?? ''), {
      ...(endpoint && { headers: { Authorization: 'Bearer ' + endpoint.token } }),
      handshakeTimeout: requestTimeoutMs, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });
    this.opened = new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', error => reject(new CodexTransportError('无法连接 Codex 服务，请在 Feishu Codex 中重试连接。', error)));
      this.socket.once('close', () => reject(new CodexTransportError('本机 Codex 连接已关闭')));
    });
    void this.opened.catch(() => undefined);
    this.exited = new Promise(resolve => this.socket.once('close', () => {
      this.fail(new CodexTransportError('本机 Codex 连接已断开。本轮不会自动重发，请检查会话记录后再决定是否重试。'));
      resolve();
    }));
    this.socket.on('error', error => this.fail(new CodexTransportError('Codex 连接失败，本轮消息不会自动重发；请检查会话记录。', error)));
    this.socket.on('message', data => {
      let message: RpcMessage;
      try { message = JSON.parse(data.toString()) as RpcMessage; } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (typeof message.method === 'string') {
        if (message.method === 'serverRequest/resolved') {
          const id = message.params?.requestId;
          const entry = this.serverRequests.get(`${typeof id}:${String(id)}`);
          if (entry && entry.params.threadId === message.params?.threadId) entry.controller.abort('已在其他入口处理或任务已结束');
        } else if (message.method === 'turn/completed') {
          for (const entry of this.serverRequests.values()) if (entry.params.threadId === message.params?.threadId
            && (!entry.params.turnId || entry.params.turnId === asRecord(message.params?.turn).id)) entry.controller.abort('任务已结束，请求已失效');
        }
        if (message.id !== undefined) void this.serverRequest(message);
        else this.onNotification?.(message.method, asRecord(message.params));
        return;
      }
      if (typeof message.id !== 'number') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new CodexRpcError(message.error.message || '本机 Codex 请求失败', message.error.code));
      else pending.resolve(message.result);
    });
  }

  get isClosed(): boolean { return this.closed; }

  async initialize(): Promise<void> {
    await this.opened;
    this.initialized = asRecord(await this.request('initialize', {
      clientInfo: { name: 'feishu_codex', title: 'Feishu Codex', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }));
    this.write({ method: 'initialized', params: {} });
  }

  request(method: string, params: RpcParams, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (this.closed) return Promise.reject(new CodexTransportError('本机 Codex 连接已关闭'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexTransportError(`本机 Codex 请求超时：${method}。未自动重发，请检查会话记录。`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new CodexTransportError('Codex 消息写入连接失败。', error)); }
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.fail(new Error('本机 Codex 客户端连接已关闭'));
      if (this.socket.readyState === WebSocket.CLOSED) return;
      const timer = setTimeout(() => this.socket.terminate(), 1_000);
      try {
        if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
        else this.socket.close(1000);
        await this.exited;
      } finally { clearTimeout(timer); }
    })();
    return this.closing;
  }

  private write(message: RpcMessage): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('本机 Codex 连接尚未就绪或已经关闭');
    this.socket.send(JSON.stringify(message));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.serverRequests.values()) entry.controller.abort('连接已中断，请在 Codex 中确认');
    this.serverRequests.clear();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.onFailure?.(error);
  }

  private async serverRequest(message: RpcMessage): Promise<void> {
    const key = `${typeof message.id}:${String(message.id)}`;
    if (this.serverRequests.has(key)) return;
    const controller = new AbortController();
    this.serverRequests.set(key, { controller, params: asRecord(message.params) });
    try {
      // Unrelated requests can be broadcast to other subscribed clients. Do not approve,
      // decline or send errors for them; only the run that owns the turn may answer.
      const result = message.method === 'currentTime/read' ? { currentTimeAt: Math.floor(Date.now() / 1_000) }
        : this.onRequest ? await this.onRequest(message.method!, asRecord(message.params), { id: message.id!, signal: controller.signal,
          cancel: reason => controller.abort(reason || '请求已失效') }) : IGNORE_SERVER_REQUEST;
      if (!this.closed && !controller.signal.aborted && result !== IGNORE_SERVER_REQUEST) this.write({ id: message.id, result });
    } catch (error) {
      if (!this.closed && !controller.signal.aborted && this.socket.readyState === WebSocket.OPEN) this.write({ id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    } finally { this.serverRequests.delete(key); }
  }
}

function asRecord(value: unknown): RpcParams { return value && typeof value === 'object' && !Array.isArray(value) ? value as RpcParams : {}; }
