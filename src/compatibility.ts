import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { supportsChannelContext } from './channel-context.js';
import { WebsocketCodexConnection, type CodexConnection } from './codex-websocket.js';

type Binding = { revision: string; desktop: string; installed: string | null; cli: string; launcher: string };
type Result = { status: 'ok' | 'warning' | 'error'; detail: string };
export type CompatibilityReport = {
  checking: boolean; version?: string; checkedAt?: string;
  items: (Result & { title: string })[];
};
type Protocol = { context: boolean; resume: boolean };
const ok = (detail: string): Result => ({ status: 'ok', detail });
const warn = (detail: string): Result => ({ status: 'warning', detail });
const fail = (detail: string): Result => ({ status: 'error', detail });
const run = promisify(execFile);
function probeOptions() {
  const env = { ...process.env };
  // A diagnostic invocation must never take the launcher's primary server path.
  delete env.BROWSER_USE_ACCESS_EXECUTOR_ID;
  return { windowsHide: true, timeout: 18_000, maxBuffer: 128 * 1024, env };
}

// The schema exporter does not start a thread, touch a conversation or consume a model turn.
export async function inspectProtocol(command: string, args: string[] = []): Promise<Protocol> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-codex-schema-'));
  try {
    await run(command, [...args, 'app-server', 'generate-json-schema', '--experimental', '--out', dir], probeOptions());
    const read = async (name: string) => JSON.parse(await readFile(path.join(dir, 'v2', name + 'Params.json'), 'utf8'));
    const [start, steer, resume, thread] = await Promise.all([
      read('TurnStart'), read('TurnSteer'), read('ThreadResume').catch(() => null), read('ThreadRead').catch(() => null),
    ]);
    return {
      context: supportsChannelContext(start) && supportsChannelContext(steer),
      resume: Boolean(thread?.properties?.includeTurns && resume?.properties?.threadId && resume?.properties?.excludeTurns
        && start?.properties?.input && start?.properties?.threadId),
    };
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined); }
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function checkRuntimeFiles(binding: Binding, directory: string) {
  const { desktop, installed, cli, launcher } = binding;
  const official = path.join(path.dirname(desktop), 'resources', 'codex.exe');
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (!installed || !same(desktop, installed)) throw Error('registration');
  if (!(await stat(official)).isFile() || (!same(cli, official) && await digest(cli) !== await digest(official))) throw Error('backend');
  // Never run a path supplied by a thread or a server. Require the installed, hash-verified launcher.
  const shipped = fileURLToPath(new URL('../../desktop/feishu-codex-link.exe', import.meta.url));
  if (!launcher || !same(path.dirname(path.dirname(launcher)), directory)
    || !/^link-[0-9A-F]{20}$/i.test(path.basename(path.dirname(launcher)))
    || path.basename(launcher) !== 'feishu-codex-link.exe'
    || await digest(launcher).catch(() => '') !== await digest(shipped)) throw Error('launcher');
}

// Exercise the detached helper path that failed after the Store update. This also
// lets the launcher repair missing copies without starting a second app server.
export async function checkBrowserHelper(binding: Binding, directory: string) {
  const { stdout } = await run(binding.launcher, ['app-server', '--print-startup-config'], probeOptions());
  const version = JSON.parse(stdout)?.appServerVersion;
  if (typeof version !== 'string' || !version) throw Error('startup');
  const packageName = path.basename(path.dirname(path.dirname(binding.desktop)));
  const cache = path.join(directory, 'cli-' + packageName, 'codex.exe');
  const official = path.join(path.dirname(binding.desktop), 'resources', 'codex.exe');
  if (await digest(cache) !== await digest(official)) throw Error('helper');
}

export async function inspectSession(connection: Pick<CodexConnection, 'request'>) {
  const request = (method: string, params: Record<string, unknown>) => connection.request(method, params, 6500);
  const sessions = async () => {
    // A read of metadata is sufficient. Never resume, subscribe to or claim a user's thread.
    const page = await request('thread/loaded/list', { limit: 1 }) as { data: string[] };
    if (!Array.isArray(page?.data)) throw Error();
    let id = page.data[0];
    if (!id) {
      const list = await request('thread/list', { limit: 1, archived: false }) as { data: {id: string}[] };
      if (!Array.isArray(list?.data)) throw Error();
      if (!list.data.length) return ok('会话列表可读，续聊接口已就绪。暂无会话可抽查。');
      id = list.data[0]?.id;
    }
    if (typeof id !== 'string' || !id) throw Error();
    const result = await request('thread/read', { threadId: id, includeTurns: false }) as { thread?: {id: string; canAcceptDirectInput?: boolean} };
    if (result?.thread?.id !== id) throw Error();
    if (result.thread.canAcceptDirectInput === false) return warn('可读取会话信息，但抽查的会话不接受直接输入，请打开普通会话后重试。');
    return ok('可读取会话信息，续聊接口已就绪。未提交测试消息。');
  };
  const browser = async () => {
    const page = await request('mcpServerStatus/list', { serverName: 'cua_repl', limit: 1 }) as {
      data: { name: string; runtimeStatus?: string; tools?: { js?: { name: string } }; toolsError?: string }[];
    };
    const tool = page.data.find(item => item.name === 'cua_repl');
    return tool?.tools?.js?.name === 'js' && !tool.toolsError && (!tool.runtimeStatus || tool.runtimeStatus === 'connected')
      ? ok('@Chrome 和 @Browser 共用的工具入口与辅助程序正常。未检查扩展连接或站点授权。')
      : warn('未找到可用的官方浏览器工具，请检查 Codex 的电脑使用插件后重新检测。');
  };
  const [threads, browsers] = await Promise.all([
    sessions().catch(() => fail('读取会话失败，请在 Codex 中打开会话后重新检测。')),
    browser().catch(() => warn('无法读取浏览器工具状态，请等待插件启动后重新检测。')),
  ]);
  return { threads, browsers };
}

async function checkConnection(directory: string, revision: string) {
  const client = new WebsocketCodexConnection(undefined, 6500, directory);
  try {
    if (client.desktopRevision !== revision) throw Error();
    await client.initialize();
    const auth = await client.request('account/read', { refreshToken: false }) as { account?: unknown; requiresOpenaiAuth?: boolean };
    if (!auth?.account && auth?.requiresOpenaiAuth !== false) throw Error();
    return await inspectSession(client);
  } finally { await client.close(); }
}

const defaults = { files: checkRuntimeFiles, schema: inspectProtocol, live: checkConnection, helper: checkBrowserHelper };
type Run = { revision: string; protocol: Promise<Protocol | undefined>; report: CompatibilityReport; retryAt?: number; retried: boolean };

export class CompatibilityMonitor {
  private current?: Run;
  constructor(private readonly directory: string, private readonly changed: () => void, private readonly probes = defaults) {}

  private binding(): Binding | undefined {
    try {
      const value = JSON.parse(readFileSync(path.join(this.directory, 'active.json'), 'utf8'));
      if (/^[0-9a-f]{32}$/.test(value?.revision) && typeof value.desktop === 'string') return value;
    } catch { /* The desktop removes active.json when a connection is lost. */ }
  }

  get report() { return this.current?.report; }

  // Each connection receives a fresh revision, including after a Store package change.
  refresh(force = false) {
    const binding = this.binding();
    if (!binding) {
      if (this.current) { this.current = undefined; this.changed(); }
      return;
    }
    const previous = this.current;
    const same = previous?.revision === binding.revision;
    if (same && (previous.report.checking || (!force && (!previous.retryAt || Date.now() < previous.retryAt)))) return;
    const version = /OpenAI\.Codex_([\d.]+)_/i.exec(binding.desktop)?.[1];
    const files = this.probes.files(binding, this.directory).then(() => ok('桌面与运行中的后台版本一致。'), cause =>
      fail(cause?.message === 'launcher' ? '启动组件校验失败，请在应用中重试连接。'
        : '桌面安装版本与后台不一致或无法核实，请在任务空闲后重启 Codex。'));
    const protocol = files.then(check => check.status === 'ok' ? this.probes.schema(binding.launcher) : undefined).catch(() => undefined);
    // Run after schema generation so a cold cache is prepared only once.
    const helper = protocol.then(async () => {
      if ((await files).status !== 'ok') return warn('无法验证浏览器辅助程序，请检查启动组件。');
      await this.probes.helper(binding, this.directory);
    }).catch(() => warn('浏览器辅助程序无法启动或与桌面版本不一致，请重试连接。'));
    const run: Run = { revision: binding.revision, protocol, report: { checking: true, version, items: [] }, retried: !!same && !force };
    this.current = run;
    this.changed();
    const live = this.probes.live(this.directory, binding.revision).catch(() => undefined);
    void Promise.all([files, protocol, live, helper]).then(([versions, schema, session, browserIssue]) => {
      if (this.current !== run || this.binding()?.revision !== run.revision) return;
      const items = [
        { title: '桌面与后台', ...versions },
        { title: '飞书接入', ...(session ? ok('飞书服务已连接到桌面后台，Codex 登录正常。') : fail('无法连接共享后台，请确认桌面已打开并登录。')) },
        { title: '隐藏指令', ...(schema?.context ? ok('新消息和中途补充都支持隐藏指令。')
          : fail(schema ? '当前接口不支持隐藏指令，请更新 Codex。' : '无法验证隐藏指令，请重试。飞书任务暂不提交。')) },
        { title: '浏览器工具', ...(browserIssue ?? session?.browsers ?? warn('连接恢复后请重新检测。')) },
        { title: '会话与续聊', ...(!schema?.resume ? fail('无法确认续聊接口，请检查 Codex 版本后重试。')
          : session?.threads ?? warn('连接恢复后请重新检测。')) },
      ];
      run.report = { checking: false, version, checkedAt: new Date().toISOString(), items };
      if (!run.retried && items.some(item => item.status !== 'ok')) run.retryAt = Date.now() + 15_000;
      this.changed();
    });
  }

  async requireContext(revision?: string) {
    this.refresh();
    const run = this.current;
    if (!revision || !run || run.revision !== revision) throw Error('Codex 连接已变化，本条消息未提交，请重试。');
    const schema = await run.protocol;
    if (this.current !== run || this.binding()?.revision !== revision || !schema?.context) {
      throw Error('未能确认 Codex 支持隐藏指令，本条消息未提交。请在应用设置中重新检测兼容性。');
    }
    return true;
  }
}
