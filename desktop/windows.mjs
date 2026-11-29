import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { canonicalEnvironment } from './lifecycle.mjs';

export const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');

export function runWindowlessScript(script, args = [], { timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(wscript, ['//B', '//NoLogo', script, ...args.map(String)], {
      windowsHide: true, env: canonicalEnvironment(process.env), stdio: 'ignore',
    });
    let settled = false;
    const finish = operation => { if (settled) return; settled = true; clearTimeout(timer); operation(); };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error('Windows 无窗口操作超时。')));
    }, timeout);
    child.once('error', error => finish(() => reject(error)));
    child.once('exit', code => finish(() => code === 0 ? resolve() : reject(Object.assign(
      new Error(`Windows 无窗口操作失败（${code ?? 'unknown'}）。`), { exitCode: code }))));
  });
}

export function runPowerShell(script, args = [], { timeout = 30_000, interactive = false, completion } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', ...(interactive ? [] : ['-NonInteractive', '-WindowStyle', 'Hidden']), '-ExecutionPolicy', 'Bypass', '-File', script, ...args.map(String)], {
      windowsHide: !interactive, env: canonicalEnvironment(process.env), stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', settled = false, polling = false, drainTimer, receiptTimer;
    const finish = (error, terminate = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(drainTimer); clearInterval(receiptTimer);
      if (terminate) child.kill();
      child.stdout?.destroy(); child.stderr?.destroy();
      if (error) reject(error); else resolve(stdout.trim());
    };
    // PowerShell helpers emit UTF-8. Decode across chunk boundaries so a split
    // Chinese character is not replaced before the next buffer arrives.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', value => { stdout += value; if (stdout.length > 8_000_000) child.kill(); });
    child.stderr?.on('data', value => { stderr += value; if (stderr.length > 1_000_000) child.kill(); });
    const timer = setTimeout(() => {
      const progress = stdout.trim().split(/\r?\n/).at(-1)?.slice(0, 160);
      finish(new Error(`Windows 操作超时（${path.basename(script)}${progress ? `；${progress}` : ''}）。部分操作可能已完成，请重试。`), true);
    }, timeout);
    const result = code => code === 0 ? null : new Error(stderr.trim() || stdout.trim() || `Windows 操作失败（${code}）`);
    child.once('error', error => finish(error));
    child.once('close', code => finish(result(code)));
    // A descendant may retain inherited pipes after the helper has exited.
    child.once('exit', code => { if (!settled) drainTimer = setTimeout(() => finish(result(code)), 100); });
    if (completion) receiptTimer = setInterval(async () => {
      if (settled || polling) return;
      polling = true;
      try {
        const receipt = JSON.parse((await fs.readFile(completion.file, 'utf8')).replace(/^\uFEFF/, ''));
        if (receipt.schema === 1 && receipt.operationId === completion.operationId && receipt.success === true) finish(null, true);
      } catch { /* Missing or incomplete receipts never count as success. */ }
      finally { polling = false; }
    }, 100);
  });
}

const inspectorWorkers = new Map();
let inspectorRequestId = 0;

class InspectorWorker {
  constructor(script) {
    this.script = script;
    this.pending = new Map();
    this.queue = [];
    this.active = null;
    this.stderr = '';
    this.failed = false;
    this.child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', script, '-Server', '-ProgressOutput'], {
      windowsHide: true, env: canonicalEnvironment(process.env), stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.unref();
    this.child.stdin.unref?.(); this.child.stdout.unref?.(); this.child.stderr.unref?.();
    this.ready = new Promise((resolve, reject) => {
      this.child.once('spawn', resolve);
      this.child.once('error', reject);
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => this.onLine(line));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => { this.stderr = `${this.stderr}${chunk}`.slice(-64_000); });
    this.child.once('error', error => this.fail(error));
    this.child.once('exit', code => this.fail(new Error(this.stderr.trim() || `Windows 检查进程已退出（${code ?? 'unknown'}）`)));
  }

  onLine(line) {
    let response;
    try { response = JSON.parse(line); }
    catch { this.fail(new Error('Windows 检查进程返回了无效数据。')); return; }
    const request = this.pending.get(String(response.id));
    if (!request) return;
    if (response.stage) { request.stage = response.stage; return; }
    this.pending.delete(String(response.id)); clearTimeout(request.timer);
    this.active = null;
    if (response.ok && response.result) request.resolve(response.result);
    else request.reject(new Error(response.error || 'Windows 检查失败。'));
    this.pump();
  }

  fail(error) {
    if (this.failed) return;
    this.failed = true;
    if (inspectorWorkers.get(this.script) === this) inspectorWorkers.delete(this.script);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear(); this.queue = []; this.active = null; this.lines.close();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }

  async request(ports, processIds, timeout = 20_000) {
    await this.ready;
    if (this.failed) throw new Error('Windows 检查进程不可用。');
    const id = String(++inspectorRequestId);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, timeout, stage: 'startup', payload: { id, ports: ports.join(','), processIds: processIds.join(',') } });
      this.queue.push(id);
      this.pump();
    });
  }

  pump() {
    if (this.failed || this.active || !this.queue.length) return;
    const id = this.queue.shift(), request = this.pending.get(id);
    this.active = id;
    // The PowerShell worker is serial. A queued check must receive its own
    // timeout instead of consuming its deadline behind another inspection.
    request.timer = setTimeout(() => {
      const stage = { startup: '启动检测', processes: '进程身份', connections: '端口连接', binaries: '运行文件' }[request.stage] || request.stage;
      this.fail(new Error(`Windows 检查超时（${stage}）。请稍后重试，未停止 Codex 或服务。`));
    }, request.timeout);
    this.child.stdin.write(`${JSON.stringify(request.payload)}\n`, error => { if (error) this.fail(error); });
  }

  close() { this.fail(new Error('Windows 检查进程已关闭。')); }
}

export async function inspectWindows(root, ports, processIds = [], { timeout = 20_000 } = {}) {
  const ids = processIds.filter(value => Number.isInteger(value) && value > 0);
  const script = path.join(root, 'scripts', 'desktop-inspect.ps1');
  let worker = inspectorWorkers.get(script);
  if (!worker || worker.failed) { worker = new InspectorWorker(script); inspectorWorkers.set(script, worker); }
  return worker.request(ports, ids, timeout);
}

export function closeWindowsInspectors() {
  for (const worker of inspectorWorkers.values()) worker.close();
  inspectorWorkers.clear();
}

process.once('exit', closeWindowsInspectors);

const jsonWrites = new Map();
const transientRenameErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function atomicJson(file, value) {
  // Capture the caller's value before waiting for an earlier publication.
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  const destination = path.resolve(file);
  const key = process.platform === 'win32' ? destination.toLowerCase() : destination;
  const previous = jsonWrites.get(key) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, contents, { mode: 0o600 });
      const deadline = performance.now() + 1_500;
      let delay = 25;
      for (;;) {
        try { await fs.rename(temporary, destination); break; }
        catch (error) {
          const remaining = deadline - performance.now();
          if (!transientRenameErrors.has(error.code) || remaining <= 0) throw error;
          await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
          delay = Math.min(delay * 2, 200);
        }
      }
    } finally {
      // Never remove the destination: a failed replacement retains its last
      // complete value, including while Windows readers temporarily deny delete.
      await fs.unlink(temporary).catch(() => {});
    }
  });
  jsonWrites.set(key, write);
  try { await write; }
  finally { if (jsonWrites.get(key) === write) jsonWrites.delete(key); }
}

export async function readJson(file) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function stopVerified(root, dataDir, identity, port = 0) {
  const operationId = randomUUID();
  const file = path.join(dataDir, 'desktop', `stop-${operationId}.json`);
  const resultFile = `${file}.result`;
  await atomicJson(file, identity);
  try { await runPowerShell(path.join(root, 'scripts', 'desktop-stop-owned.ps1'),
    ['-IdentityFile', file, '-Port', port, '-ResultFile', resultFile, '-OperationId', operationId],
    { timeout: 30_000, completion: { file: resultFile, operationId } }); }
  finally { await fs.unlink(file).catch(() => {}); await fs.unlink(resultFile).catch(() => {}); }
}

export async function closeWindowVerified(root, dataDir, identity) {
  const file = path.join(dataDir, 'desktop', `close-${randomUUID()}.json`);
  await atomicJson(file, identity);
  try { await runPowerShell(path.join(root, 'scripts', 'desktop-close-window.ps1'), ['-IdentityFile', file], { timeout: 15_000 }); }
  finally { await fs.unlink(file).catch(() => {}); }
}

export async function captureProcessTree(root, dataDir, identity) {
  const file = path.join(dataDir, 'desktop', `tree-${randomUUID()}.json`);
  await atomicJson(file, identity);
  try {
    const tree = JSON.parse(await runPowerShell(path.join(root, 'scripts', 'desktop-capture-tree.ps1'), ['-IdentityFile', file]));
    return { ...identity, tree };
  } finally { await fs.unlink(file).catch(() => {}); }
}
