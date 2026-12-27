import path from 'node:path';

export function canonicalEnvironment(source, overrides = {}) {
  const result = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key.startsWith('=')) continue;
    const normalized = key.toUpperCase();
    if (!(normalized in result) || key === normalized) result[normalized] = String(value);
  }
  delete result.ELECTRON_RUN_AS_NODE;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) delete result[key.toUpperCase()];
    else result[key.toUpperCase()] = String(value);
  }
  return result;
}

export function samePath(a, b) {
  return typeof a === 'string' && typeof b === 'string'
    && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
}

export function sameProcess(expected, actual) {
  return Boolean(expected && actual && Number(expected.pid) === Number(actual.pid)
    && expected.startedAt === actual.startedAt && samePath(expected.exe, actual.exe));
}

export function recordedProcessState(expected, processes) {
  if (!expected?.pid || !expected.startedAt || !expected.exe) return 'unknown';
  const actual = processes.find(item => item.pid === expected.pid);
  if (!actual) return 'dead';
  if (!actual.startedAt) return 'unknown';
  if (actual.startedAt !== expected.startedAt) return 'dead';
  return sameProcess(expected, actual) ? 'alive' : 'unknown';
}

export function canRetireReusedIdentity(expected, actual, entry, listeners, runtimeUrl) {
  if (typeof expected?.exe !== 'string' || !expected.exe || !expected.startedAt || !actual || expected.pid !== actual.pid || !actual.startedAt || actual.startedAt === expected.startedAt || listeners.length) return false;
  if (actual.exe && !samePath(expected.exe, actual.exe)) return true;
  // Windows can hide a service's path and command line while exposing its image name.
  if (!actual.exe && typeof actual.name === 'string' && /^[^\\/:*?"<>|\x00-\x1f]+\.exe$/i.test(actual.name)
    && path.win32.isAbsolute(expected.exe) && path.win32.basename(expected.exe).toLowerCase() !== actual.name.toLowerCase()
    && Date.parse(actual.startedAt) > Date.parse(expected.startedAt)) return true;
  if (!actual.commandLine) return false;
  if (entry) return !matchesEntry(actual, entry);
  return runtimeUrl ? !(/\bapp-server\b/.test(actual.commandLine) && actual.commandLine.includes(runtimeUrl)) : false;
}

export function matchesEntry(process, entry) {
  if (!process?.commandLine || !entry) return false;
  const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)"?${escaped}(?:"|\\s|$)`, 'i').test(process.commandLine);
}

export const startupTimeoutMs = 60_000;

// Only a standalone app-server launched by this desktop is evidence that
// reconnecting requires a restart. A missing session file alone isn't.
function hasStandaloneServer(processes, root) {
  const byPid = new Map(processes.map(item => [item.pid, item]));
  return processes.some(item => {
    if (!/(?:^|[\\/])codex\.exe$/i.test(item.exe ?? '') || !/\bapp-server\b/.test(item.commandLine ?? '')
        || /--(?:print-startup-config|help|version|listen|ws-auth|ws-token-file)\b/.test(item.commandLine)) return false;
    let parent = byPid.get(item.parentPid);
    // The launcher can also fall back to running the unmodified CLI directly.
    if (/(?:^|[\\/])feishu-codex-link\.exe$/i.test(parent?.exe ?? '')) parent = byPid.get(parent.parentPid);
    return parent?.pid === root.pid || (parent?.parentPid === root.pid && samePath(parent.exe, root.exe));
  });
}

export function desktopMode(snapshot, sharedPort, launched) {
  const roots = snapshot.desktopRoots ?? [];
  if (snapshot.unknownDesktop) return { mode: 'unknown', pids: [], identityPending: roots.length <= 1, reason: '无法确认正在运行的 Codex 身份，已暂停发送。' };
  if (!roots.length) return { mode: 'closed', pids: [], reason: '' };
  if (Object.hasOwn(snapshot,'nativeSession')) {
    if (roots.length !== 1) return {mode:'unknown',pids:[],reason:'检测到多个 Codex 窗口进程，已暂停连接。'};
    if (snapshot.nativeSession) return { mode:'shared',pids:[roots[0].pid],reason:'' };
    const root = roots[0], pids = [root.pid];
    const age = Date.now() - Date.parse(root.startedAt);
    if (!Number.isFinite(age) || age < 0) return {mode:'unknown',pids,reason:'无法确认 Codex 启动时间，请重试连接。'};
    if (hasStandaloneServer(snapshot.processes ?? [], root)) {
      return {mode:'independent',pids,reason:'Codex 未加载连接组件。请保存工作并重新打开 Codex。'};
    }
    if (age >= startupTimeoutMs) return {mode:'unknown',pids,reason:'Codex 连接等待超时，仍在自动检测。'};
    return {mode:'starting',pids,reason:age < 30_000 ? '正在启动 Codex…' : 'Codex 启动时间较长，正在等待连接…'};
  }
  let shared = 0;
  for (const root of roots) {
    const tree = new Set([root.pid]);
    let changed;
    do {
      changed = false;
      for (const item of snapshot.processes) {
        if (tree.has(item.parentPid) && !tree.has(item.pid)) { tree.add(item.pid); changed = true; }
      }
    } while (changed);
    const independent = snapshot.processes.some(item => tree.has(item.pid)
      && /(?:^|[\\/])codex\.exe$/i.test(item.exe ?? '') && /\bapp-server\b/.test(item.commandLine ?? ''));
    if (independent) return { mode: 'independent', pids: roots.map(item => item.pid), reason: 'Codex 尚未连接飞书。请点击“连接飞书”，确认后将自动重启。' };
    const connected = snapshot.connections?.some(item => tree.has(item.pid) && item.remotePort === sharedPort && item.remoteAddress === '127.0.0.1');
    if (connected || sameProcess(launched, root)) shared++;
  }
  if (shared === roots.length && roots.length === 1) return { mode: 'shared', pids: roots.map(item => item.pid), reason: '' };
  return { mode: 'unknown', pids: roots.map(item => item.pid), reason: 'Codex 的连接方式尚未确认，暂时停止发送。' };
}

export class RestartBudget {
  failures = [];
  nextAt = 0;
  constructor({ maxFailures = 5, windowMs = 300_000, now = Date.now } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.now = now;
  }
  failed() {
    const now = this.now();
    this.failures = this.failures.filter(at => now - at < this.windowMs);
    this.failures.push(now);
    this.nextAt = now + Math.min(30_000, 1_000 * 2 ** (this.failures.length - 1));
  }
  get blocked() { return this.failures.length >= this.maxFailures; }
  get ready() { return !this.blocked && this.now() >= this.nextAt; }
  reset() { this.failures = []; this.nextAt = 0; }
  stable() { this.failures = this.failures.filter(at => this.now() - at < this.windowMs); }
}

export function writePermission({ runtime, bridge, desktop, stopping = false }) {
  if (stopping) return { canWrite: false, reason: '后台正在退出。' };
  if (['independent', 'unknown', 'starting'].includes(desktop.mode)) return { canWrite: false, reason: desktop.reason };
  if (runtime.state !== 'ready') return { canWrite: false, reason: runtime.error || 'Codex 服务尚未就绪，消息不会自动重发。' };
  if (bridge.state !== 'ready') return { canWrite: false, reason: bridge.error || '飞书服务尚未就绪。' };
  return { canWrite: true, reason: '' };
}
