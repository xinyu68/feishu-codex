import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { atomicJson, closeWindowVerified, inspectWindows, readJson, runPowerShell, stopVerified } from './windows.mjs';
import { canonicalEnvironment, canRetireReusedIdentity, desktopMode, matchesEntry, RestartBudget, samePath, sameProcess, startupTimeoutMs, writePermission } from './lifecycle.mjs';
import { checkIdleServices, closeSharedDesktop, waitForChildExit } from './shutdown.mjs';
import { availableSessions, matchSession, sessionSecret } from './native-link.mjs';
import { applicationExecutables, stopIndependentDesktop } from './switch-desktop.mjs';
import { defaultCodexHome, installBundledSkill, managedSkillOwner } from './bundled-skill.mjs';
import { inspectTask } from './runtime-task-state.mjs';

export async function runtimeProbe(url, { credential, idle = false, account = false, details = false, timeout = 5_000 } = {}) {
  const socket = new WebSocket(url, { ...(credential && { headers: { Authorization: 'Bearer ' + credential } }), handshakeTimeout: timeout, maxPayload: 2 * 1024 * 1024 });
  const pending = new Map();
  let seq = 0;
  let timer;
  let rejectOpen;
  let stage = 'WebSocket';
  const generations = new Map();
  const fail = error => { rejectOpen?.(error); for (const request of pending.values()) request.reject(error); pending.clear(); };
  const rpc = (method, params) => new Promise((resolve, reject) => {
    stage = method;
    const id = ++seq; pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params }), error => { if (error) { pending.delete(id); reject(error); } });
  });
  socket.on('error', fail);
  socket.on('close', () => fail(Object.assign(new Error('Codex 连接已断开。'), { code: 'RUNTIME_CONNECTION_CLOSED', stage })));
  socket.on('message', data => {
    try {
      const value = JSON.parse(data.toString()); const request = pending.get(value.id);
      if (value.method === 'turn/started' && value.params?.threadId) {
        const id = value.params.threadId;
        generations.set(id, (generations.get(id) || 0) + 1);
      }
      if (!request || value.method) return;
      pending.delete(value.id);
      if (value.error) {
        const rpcCode = Number.isInteger(value.error.code) ? value.error.code : null;
        const denied = /unauthorized|forbidden|invalid.?grant|revoked|authentication required|not logged|sign.?in required/i.test(String(value.error.message || ''));
        const unavailable = request.method === 'account/read' && !denied
          && (rpcCode === -32603 || (rpcCode >= -32099 && rpcCode <= -32000));
        request.reject(Object.assign(new Error(unavailable ? 'Codex 登录状态暂时无法读取，正在等待服务恢复。'
          : `Codex 状态查询失败（${request.method}${rpcCode === null ? '' : `，RPC ${rpcCode}`}）。请检查 Codex 登录与连接。`),
        { code: unavailable ? 'RUNTIME_ACCOUNT_UNAVAILABLE' : 'RUNTIME_RPC_REJECTED', stage: request.method, rpcCode }));
      } else if (!Object.hasOwn(value, 'result')) request.reject(Object.assign(new Error(`Codex 返回了无效响应（${request.method}）。`), { code: 'RUNTIME_PROTOCOL_ERROR', stage: request.method }));
      else request.resolve(value.result);
    } catch { fail(new Error('Codex 连接状态异常。')); }
  });
  try {
    return await Promise.race([(async () => {
      await new Promise((resolve, reject) => { rejectOpen = reject; socket.once('open', resolve); }); rejectOpen = undefined;
      await rpc('initialize', { clientInfo: { name: 'feishu_codex_desktop_host', version: '0.2.10' }, capabilities: { experimentalApi: true } });
      socket.send(JSON.stringify({ method: 'initialized', params: {} }));
      if (account) {
        const result = await rpc('account/read', { refreshToken: false });
        const authenticated = Boolean(result?.account) || result?.requiresOpenaiAuth === false;
        if (!idle) return { ready: true, authenticated, accountType: result?.account?.type || null };
      } else if (!idle) return { ready: true };
      const ids = new Set(), seen = new Set(); let cursor;
      do {
        const page = await rpc('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(page?.data) || page.data.some(id => typeof id !== 'string') || !(page.nextCursor === null || typeof page.nextCursor === 'string')) throw new Error('无法确认运行中的任务。');
        page.data.forEach(id => ids.add(id)); cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error('任务列表分页异常。');
        if (cursor) seen.add(cursor);
      } while (cursor);
      const tasks = [];
      for (const threadId of ids) tasks.push(await inspectTask(rpc, threadId, { generation: id => generations.get(id) || 0 }));
      // A turn can start in a newly loaded thread while the listed threads are being checked.
      for (const id of generations.keys()) if (!ids.has(id)) tasks.push({ id, title: '新会话' });
      for (const task of tasks) if (generations.get(task.id)) { task.active = true; task.reason = '刚刚收到任务开始事件'; }
      const active = tasks.filter(task => task.active).length;
      return { ready: true, active, ...(details ? { tasks: tasks.filter(task => task.active) } : {}) };
    })(), new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(
      stage === 'account/read' ? 'Codex 登录状态读取超时，请稍后重试。' : `Codex 未及时响应（${stage}）。`
    ), { code: 'RUNTIME_PROBE_TIMEOUT', stage })), timeout); })]);
  } finally { clearTimeout(timer); fail(new Error('状态查询结束。')); socket.terminate(); }
}

function parseArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--root', '--data-dir', '--port', '--bridge-port'].includes(args[i]) || !args[i + 1]) throw new Error('后台启动参数无效。');
    result[args[i].slice(2)] = args[i + 1];
  }
  return result;
}
export async function startHost(options = {}) {
  if (process.platform !== 'win32') throw new Error('当前版本仅支持 Windows。');
  const dataDir = path.resolve(options.dataDir || process.env.FEISHU_CODEX_DATA_DIR || path.join(process.env.USERPROFILE, '.feishu-codex'));
  const directory = path.join(dataDir, 'desktop');
  const log = async text => { await fs.appendFile(path.join(directory, 'host.log'), `${new Date().toISOString()} ${text}\n`).catch(() => {}); };
  const started = performance.now(), timings = {};
  let stage = 'configuration', stageStarted = started;
  const startup = {
    phase(next) {
      const now = performance.now();
      timings[stage] = Math.round(now - stageStarted);
      stage = next; stageStarted = now;
    },
    async finish(result, error) {
      const last = stage;
      this.phase('finished');
      const cause = error instanceof SyntaxError ? '（JSON 格式错误）' : Number.isInteger(error?.errno) ? `（系统错误 ${error.errno}）` : '';
      await log(`桌面后台启动计时：${result}${cause}；阶段 ${last}；总计 ${Math.round(performance.now() - started)}ms；分步(ms) ${JSON.stringify(timings)}`);
    },
  };
  try { return await runHost(options, dataDir, directory, log, startup); }
  catch (error) {
    // The scheduled VBScript runs without a console, even on an early failure.
    await fs.mkdir(directory, { recursive: true }).catch(() => {});
    await startup.finish('启动失败', error);
    throw error;
  }
}

async function runHost(options, dataDir, directory, log, startup) {
  const root = path.resolve(options.root || path.dirname(path.dirname(fileURLToPath(import.meta.url))));
  const codexHome = path.resolve(options.codexHome || defaultCodexHome());
  const probe = options.runtimeProbe || runtimeProbe;
  const port = Number(options.port || 18792), bridgePort = Number(options.bridgePort || 8790);
  if (![port,bridgePort].every(n => Number.isInteger(n) && n >= 1024 && n <= 65535) || port === bridgePort) throw Error('服务端口无效。');
  const linkDir = path.join(directory,'native');
  const activeFile = path.join(linkDir,'active.json');
  let entry, registrationError = '', endpoint, sessions = [];
  async function register(enable = false) {
    try {
      entry = options.linkEntry || (await executePowerShell(path.join(root,'scripts','desktop-link.ps1'),
        ['-Mode',samePath(dataDir,path.join(process.env.USERPROFILE,'.feishu-codex')) ? 'Install' : 'Stage',
          '-Root',root,'-DataDir',dataDir,'-NodePath',process.execPath,'-BridgePort',String(bridgePort), ...(enable ? ['-Enable'] : [])])).trim();
      registrationError = '';
    } catch (error) { registrationError = error.message; await log('连接组件注册失败：' + registrationError); }
  }
  startup.phase('deployment');
  const deployment = await readJson(path.join(directory, 'deployment.json'));
  if (!deployment || deployment.state !== 'active' || !samePath(deployment.productRoot, root)) throw new Error('尚未完成桌面版设置。请打开 Feishu Codex，按提示继续。');
  await fs.mkdir(directory, { recursive: true });
  startup.phase('trackedIdentities');
  const ports = [port,bridgePort];
  const inspector = options.inspector || inspectWindows;
  const executePowerShell = options.runPowerShell || runPowerShell;
  const trackedPids = new Set([process.pid]);
  const recorded = await Promise.all(['host','bridge'].map(name => readJson(path.join(directory, `${name}-identity.json`))));
  for (const saved of recorded) {
    if (Number.isInteger(saved?.pid)) trackedPids.add(saved.pid);
  }
  startup.phase('windowsInspection');
  const initialInspectionStarted = performance.now();
  let snapshot = await inspector(root, ports, [...trackedPids]);
  let inspectedAt = initialInspectionStarted, inspection;
  async function inspectFresh(maxAge = 0) {
    if (!inspection && maxAge > 0 && performance.now() - inspectedAt <= maxAge) return snapshot;
    if (!inspection) inspection = (async () => {
      sessions = await availableSessions(linkDir);
      const requested = [...new Set([...ports,...sessions.map(s => s.port)])];
      const value = await inspector(root,requested,[...trackedPids]);
      snapshot = { ...value, nativeSession: matchSession(value,sessions) };
      inspectedAt = performance.now();
      return snapshot;
    })().finally(() => { inspection = null; });
    return inspection;
  }
  startup.phase('hostOwnership');
  const ownIdentity = snapshot.processes.find(item => item.pid === process.pid);
  if (!ownIdentity?.startedAt || !ownIdentity?.exe) throw new Error('无法确认后台进程身份。');
  const oldHost = await readJson(path.join(directory, 'host-identity.json'));
  if (oldHost && sameProcess(oldHost, snapshot.processes.find(item => item.pid === oldHost.pid))) throw new Error('桌面后台已经运行。');
  if (snapshot.connections.some(item => item.state === 'Listen' && item.localPort === port)) throw new Error('桌面后台端口被其他程序占用。');
  startup.phase('bundledSkill');
  try {
    const skill = await installBundledSkill({ root, codexHome });
    if (skill.status !== 'unchanged') await log(`内置 Skill：${skill.status} · ${skill.path}${['conflict', 'modified'].includes(skill.status) ? '（保留现有文件）' : ''}`);
    if (['installed', 'updated', 'unchanged'].includes(skill.status)) {
      await atomicJson(path.join(directory, 'managed-skill-home.json'), { schema: 1, owner: managedSkillOwner, codexHome });
    }
  } catch (error) { await log(`内置 Skill 暂未安装：${error.code || error.message}；共享服务继续运行。`); }
  const cleanupMarker = path.join(directory, 'legacy-cleanup.json');
  if (await readJson(path.join(directory, 'managed-hermes-homes.json')) && !await readJson(cleanupMarker)) {
    try {
      const { removeHermesIntegrations } = await import(pathToFileURL(path.join(root, 'build/server/hermes-cleanup.js')).href);
      const results = await removeHermesIntegrations({ productRoot: root, dataDir });
      const statuses = results.map(({ mcp, skill }) => ({ mcp, skill }));
      await atomicJson(cleanupMarker, { statuses });
      await log('旧版集成清理结果 ' + JSON.stringify(statuses));
    } catch (error) { await log('暂未完成旧版集成清理 ' + error.message); }
  }
  startup.phase('hostState');
  const token = randomBytes(32).toString('hex');
  const components = Object.fromEntries(['runtime', 'bridge'].map(name => [name, { name, state: 'stopped', budget: new RestartBudget(), identity: null, child: null, error: '', stableAt: 0 }]));
  let stopping = false, busy = null, launchDeadline = 0;
  let desktop = {mode:'unknown',pids:[],reason:'正在检测官方 Codex…'};
  const recovery = new RestartBudget({maxFailures:3});
  let connectedRoot, retryLaunchAt = 0;
  let observedRoot, observedAt, sessionSeenAt, connectedAt;
  await register();
  await fs.unlink(activeFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
  let publicState;

  let lastPersistenceErrorAt = 0;
  async function persistState(value) {
    try { await atomicJson(path.join(directory, 'host-state.json'), value); }
    catch (error) {
      // The file is a heartbeat for readers, not the live permission decision.
      // Readers still fail closed if it remains stale. Never crash the host or
      // stop healthy components because a Windows reader briefly locks it.
      if (Date.now() - lastPersistenceErrorAt > 30_000) {
        lastPersistenceErrorAt = Date.now();
        await log(`后台状态文件暂时无法更新（${error.code || 'WRITE_FAILED'}），将在下轮重试。`);
      }
    }
  }

  async function publish({ persist = true } = {}) {
    const plain = item => ({ state: item.state, pid: item.identity?.pid || null, error: item.error || null, failures: item.budget.failures.length, nextRetryAt: item.budget.nextAt || null });
    const { runtime, bridge } = components;
    const gate = writePermission({ runtime, bridge, desktop, stopping });
    let state = stopping ? 'stopping' : gate.canWrite ? 'ready' : 'paused';
    if (state === 'paused') {
      if (!publicState) {
        // The shell may read /status before the first process inspection completes.
        state = 'starting';
      } else if (['blocked','backoff','unhealthy'].includes(bridge.state)) {
        gate.reason = bridge.error || '飞书服务启动失败，正在等待重试。';
      } else if (runtime.state === 'starting' || (desktop.mode === 'closed' && launchDeadline > Date.now())) {
        state = 'starting';
        if (runtime.state !== 'starting') gate.reason = '正在启动 Codex…';
      } else if (runtime.state === 'ready' && bridge.state === 'starting') {
        state = 'starting';
        gate.reason = '正在启动本机消息服务…';
      }
    }
    publicState = { version: 1, appVersion: '0.2.10', pid: process.pid, state, ...gate,
      runtime: plain(components.runtime), bridge: plain(components.bridge), desktop, nativeDesktop: true,
      bridgeUrl: `http://127.0.0.1:${bridgePort}`, updatedAt: new Date().toISOString() };
    if (registrationError) Object.assign(publicState,{state:'error',reason:registrationError,canWrite:false});
    if (persist) await persistState(publicState);
    return publicState;
  }

  function definition() {
    const entry = path.join(root,'build','server','server.js');
    return { exe: process.execPath, args: [entry], entry, port: bridgePort };
  }

  async function ensureBridge() {
    const name = 'bridge';
    if (stopping) return;
    const item = components[name];
    if (!item.identity) item.identity = await readJson(path.join(directory, `${name}-identity.json`));
    const spec = definition(name);
    if (!item.identity && item.child) {
      if (item.child.exitCode !== null || item.child.signalCode !== null) {
        item.child = null; item.budget.failed(); item.state = 'backoff';
      } else {
        const candidate = snapshot.processes.find(process => process.pid === item.child.pid);
        const startedSpec = item.launchSpec || spec;
        if (candidate && candidate.parentPid === process.pid && samePath(candidate.exe, startedSpec.exe) && (!startedSpec.entry || matchesEntry(candidate, startedSpec.entry))) {
          item.identity = { pid: candidate.pid, exe: candidate.exe, startedAt: candidate.startedAt };
          await atomicJson(path.join(directory, `${name}-identity.json`), item.identity);
        } else {
          item.state = 'unhealthy'; item.error = '进程已启动，正在等待 Windows 确认身份；不会重复启动或强制停止。'; return;
        }
      }
    }
    // A clean shutdown leaves identity files behind. Only charge a failure for this run.
    const previousRun = item.state === 'stopped' && !item.child;
    let live = item.identity && snapshot.processes.find(candidate => candidate.pid === item.identity.pid);
    const listeners = spec.port ? snapshot.connections.filter(connection => connection.state === 'Listen' && connection.localPort === spec.port) : [];
    if (canRetireReusedIdentity(item.identity, live, spec.entry, listeners, undefined)) {
      if (name === 'bridge') {
        const lock = path.join(dataDir, 'service.lock');
        const value = (await fs.readFile(lock, 'utf8').catch(() => '')).trim();
        if (value === String(item.identity.pid)) await fs.unlink(lock);
      }
      await fs.unlink(path.join(directory, `${name}-identity.json`)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await log(`${name} 原进程已退出，编号被其他程序复用；仅清除旧记录，未停止其他进程。`);
      item.identity = null; item.child = null; live = null;
      if (!previousRun) item.budget.failed();
    }
    if (live && (!sameProcess(item.identity, live) || (spec.entry && (!samePath(live.exe, spec.exe) || !matchesEntry(live, spec.entry))))) {
      item.state = 'blocked'; item.error = '服务身份已变化。请先查看日志，不会停止或接管其他程序。'; return;
    }
    if (listeners.some(connection => !live || connection.pid !== live.pid || connection.localAddress !== '127.0.0.1')) {
      item.state = 'blocked'; item.error = `端口 ${spec.port} 被其他服务占用，未启动重复服务。`; return;
    }
    if (!live) {
      if (item.identity && item.state !== 'backoff' && item.state !== 'blocked') {
        if (!previousRun) item.budget.failed();
        if (item.child?.exitCode != null || item.child?.signalCode != null) item.child = null;
        item.identity = null;
        await fs.unlink(path.join(directory, `${name}-identity.json`)).catch(() => {});
      }
      if (item.budget.blocked) { item.state = 'blocked'; item.error = '5 分钟内连续退出 5 次，已停止重试。修复后点击“重试连接”。'; return; }
      if (!item.budget.ready) { item.state = 'backoff'; return; }
      item.state = 'starting'; item.error = '';
      const env = canonicalEnvironment(process.env, { CODEX_HOME: codexHome, FEISHU_CODEX_DATA_DIR: dataDir, FEISHU_CODEX_PORT: bridgePort,
        FEISHU_CODEX_LINK_DIR: linkDir, FEISHU_CODEX_WS_URL: null, FEISHU_CODEX_DESKTOP_HOST: '1', FEISHU_CODEX_WRITE_GATE_FILE: path.join(directory, 'host-state.json'),
        FEISHU_CODEX_UI_DIR: path.join(root, 'build', 'ui'), CODEX_APP_TOOLS_PIPE_PATH: null,
        CODEX_MCP_NODE_PATH: process.execPath, CODEX_CLI_PATH: null, CODEX_APP_SERVER_WS_URL: null, CODEX_APP_SERVER_FORCE_CLI: null });
      const output = await fs.open(path.join(directory, `${name}.stdout.log`), 'a');
      const error = await fs.open(path.join(directory, `${name}.stderr.log`), 'a');
      try {
        if (stopping) return;
        const child = (options.spawnProcess || spawn)(spec.exe, spec.args, { cwd: dataDir, env, windowsHide: true, stdio: ['ignore', output.fd, error.fd] });
        item.child = child;
        item.launchSpec = spec;
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        trackedPids.add(child.pid);
        child.on('error', failure => { void log(`${name}: ${failure.message}`); });
        let identity;
        for (let attempt = 0; attempt < 5; attempt++) {
          snapshot = await inspectFresh();
          identity = snapshot.processes.find(candidate => candidate.pid === child.pid);
          if (identity && identity.parentPid === process.pid && samePath(identity.exe, spec.exe) && (!spec.entry || matchesEntry(identity, spec.entry))) break;
          identity = null;
          if (child.exitCode !== null || child.signalCode !== null) break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (!identity) throw new Error('进程身份暂未确认，保留进程句柄继续检查。');
        item.identity = { pid: identity.pid, exe: identity.exe, startedAt: identity.startedAt };
        await atomicJson(path.join(directory, `${name}-identity.json`), item.identity);
        await log(`${name} 已启动（PID ${identity.pid}）。`);
      } catch (failure) {
        item.error = failure.message;
        if (item.child?.pid && item.child.exitCode === null && item.child.signalCode === null) item.state = 'unhealthy';
        else { item.state = 'backoff'; item.budget.failed(); item.child = null; }
      } finally { await output.close(); await error.close(); }
      return;
    }
    let ready = false, mismatched = false;
    try {
      if (listeners.length) {
        const response = await fetch(`http://127.0.0.1:${bridgePort}/health`, { signal: AbortSignal.timeout(2_000) });
        const health = await response.json();
        mismatched = health.name !== 'feishu-codex' || health.pid !== live.pid;
        ready = response.ok && !mismatched;
      }
    } catch { ready = false; }
    if (mismatched) { item.state = 'blocked'; item.error = '飞书服务身份不匹配，请检查本机服务后重试。'; return; }
    // A newly spawned bridge can take several seconds to bind on a cold boot.
    // Do not grant this grace period after it has already served a health check.
    if (item.state === 'starting') {
      const elapsed = Date.now() - Date.parse(live.startedAt);
      if (!ready && elapsed >= 0 && elapsed < startupTimeoutMs) return;
      await log(`飞书消息服务启动计时：${ready ? '就绪' : '等待超时'}，耗时 ${elapsed}ms。`);
    }
    item.state = ready ? 'ready' : 'unhealthy';
    item.error = ready ? '' : '进程仍在运行，但暂未就绪。已暂停发送，不会强行结束正在进行的任务。';
    if (ready) item.budget.stable();
  }

  function classify(current) {
    const result = desktopMode(current, current.nativeSession?.port, null);
    if (result.mode === 'starting' && connectedAt && sameProcess(observedRoot, current.desktopRoots[0])) {
      return { mode:'unknown', pids:result.pids, reason:'Codex 连接已断开，正在自动检测。' };
    }
    return result;
  }

  // Windows can lose the path of a short-lived ChatGPT.exe during enumeration.
  // Reinspect the whole process tree and socket before dropping a working link.
  async function inspectForConnection(maxAge = 0) {
    let current = await inspectFresh(maxAge);
    for (const wait of [200, 500, 1000]) {
      if (stopping || !classify(current).identityPending) break;
      await delay(wait);
      if (stopping) break;
      current = await inspectFresh();
    }
    return current;
  }

  async function connectDesktop(current) {
    desktop = classify(current);
    const next = current.nativeSession;
    const runtime = components.runtime;
    const previous = connectedRoot;
    const rootProcess = current.desktopRoots[0];
    if (desktop.mode === 'closed') {
      if (observedRoot && !connectedAt) await log('Codex 在连接完成前退出。');
      if (observedRoot || current.desktopExit) launchDeadline = 0;
      observedRoot = null;
    } else if (rootProcess && !current.unknownDesktop && current.desktopRoots.length === 1 && !sameProcess(observedRoot, rootProcess)) {
      observedRoot = rootProcess;
      observedAt = Date.now();
      sessionSeenAt = connectedAt = null;
      await log(`检测到 Codex 进程（PID ${rootProcess.pid}），已运行 ${observedAt - Date.parse(rootProcess.startedAt)}ms。`);
    }
    if (desktop.mode === 'closed' && previous) {
      const exit = current.desktopExit;
      const changed = current.desktopPackagePath && !samePath(previous.exe,current.desktopPackagePath);
      if (changed || (exit?.pid === previous.pid && exit.code != null && exit.code !== 0)) {
        recovery.failed();
        if (!recovery.blocked) retryLaunchAt = Date.now()+3000;
      }
      connectedRoot = null;
    }
    if (!next || desktop.mode !== 'shared' || endpoint?.proxy !== next.proxy || endpoint?.url !== next.url) {
      if (endpoint) await fs.unlink(activeFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      endpoint = undefined;
      runtime.state = desktop.mode === 'starting' ? 'starting' : 'stopped'; runtime.identity = null;
      runtime.error = desktop.reason || 'Codex 已退出，重新打开后将自动连接。';
    }
    if (desktop.mode !== 'closed') retryLaunchAt = 0;
    if (!next || desktop.mode !== 'shared') return;
    connectedRoot = rootProcess;
    if (!sessionSeenAt) {
      sessionSeenAt = Date.now();
      await log(`Codex 连接计时：等待会话 ${sessionSeenAt - observedAt}ms。`);
    }
    launchDeadline = 0;
    try {
      const credential = await sessionSecret(linkDir,next.proxy);
      const result = await probe(next.url,{credential,account:true});
      if (!result.ready || result.authenticated === false) throw Error('请先在官方 Codex 窗口登录。');
      // Publish only after matching the process tree and authenticating the live socket.
      // Store registration can change before the old desktop actually exits.
      const binding = {
        url: next.url, proxy: next.proxy, server: next.server, cli: next.cli,
        desktop: connectedRoot.exe, installed: current.desktopPackagePath || null,
        launcher: entry || null, startedAt: connectedRoot.startedAt,
      };
      const key = JSON.stringify(binding);
      if (endpoint?.key !== key) await atomicJson(activeFile, { ...binding, revision: randomBytes(16).toString('hex') });
      endpoint = { ...next, key };
      runtime.identity = current.processes.find(p => p.pid === next.server);
      runtime.state = 'ready'; runtime.error = '';
      if (!connectedAt) {
        connectedAt = Date.now();
        await log(`Codex 连接计时：会话验证 ${connectedAt - sessionSeenAt}ms，检测到进程至就绪 ${connectedAt - observedAt}ms。`);
      }
    } catch (error) {
      if (endpoint) await fs.unlink(activeFile).catch(()=>{});
      endpoint = undefined;
      const waiting = !connectedAt && Date.now() - Date.parse(rootProcess.startedAt) < startupTimeoutMs
        && ['RUNTIME_PROBE_TIMEOUT', 'RUNTIME_ACCOUNT_UNAVAILABLE', 'RUNTIME_CONNECTION_CLOSED', 'ECONNREFUSED'].includes(error.code);
      runtime.state = waiting ? 'starting' : 'unhealthy';
      runtime.error = waiting ? '正在等待 Codex 完成连接…' : error.message;
    }
  }

  async function tick({startupTrace} = {}) {
    startupTrace?.phase('connectDesktop');
    const current = await inspectForConnection();
    await connectDesktop(current);
    await publish();
    if (retryLaunchAt && Date.now() >= retryLaunchAt && !stopping) {
      retryLaunchAt = 0;
      try { await openCodex(); } catch (error) { await log(error.message); }
    }
    startupTrace?.phase('bridge');
    try { await ensureBridge(); } catch (error) {
      components.bridge.state = 'blocked'; components.bridge.error = error.message;
    }
    return publish();
  }

  function serialized(operation) {
    const next = (busy || Promise.resolve()).catch(() => {}).then(operation);
    busy = next;
    void next.finally(() => { if (busy === next) busy = null; }).catch(() => {});
    return next;
  }

  async function checkWrite() {
    const current = await inspectForConnection(500);
    const candidate = current.nativeSession;
    const mode = classify(current);
    if (!candidate || !endpoint || endpoint.proxy !== candidate.proxy || endpoint.server !== candidate.server || endpoint.url !== candidate.url || mode.mode !== 'shared')
      return {canWrite:false,reason:mode.reason || 'Codex 正在等待连接，请打开官方桌面后重试。'};
    const state = await publish({persist:false});
    return {canWrite:state.canWrite,reason:state.reason};
  }

  async function openCodex() {
    if (!entry || registrationError) await register();
    if (registrationError) throw Error(registrationError);
    const current = await inspectFresh();
    desktop = classify(current);
    if (desktop.mode === 'shared') {
      await executePowerShell(path.join(root,'scripts','desktop-focus.ps1'),['-ProcessId',desktop.pids[0]]);
      return {ok:true};
    }
    if (launchDeadline > Date.now()) return {ok:true,pending:true};
    if (desktop.mode !== 'closed') throw Error(desktop.reason);
    const resultFile = path.join(directory,'desktop-launch-result.json');
    const launchStarted = Date.now();
    launchDeadline = launchStarted + 20_000;
    await publish();
    try {
      await executePowerShell(path.join(root,'scripts','launch-native.ps1'),['-EntryPath',entry,'-ResultPath',resultFile],{timeout:45000});
      const result = await readJson(resultFile);
      if (!result?.started || result.error) throw Error(result?.error || 'Codex 启动结果尚未确认。');
      await log(`Codex 启动命令耗时 ${Date.now() - launchStarted}ms。`);
      return {ok:true,message:'已打开 Codex，正在等待连接。'};
    } catch (error) {
      launchDeadline = 0;
      await publish();
      if ((await inspectFresh()).desktopRoots?.length === 1) return {ok:true,pending:true};
      throw error;
    }
  }
  async function prepareSwitch() {
    const current = await inspectFresh();
    return {desktop:classify(current).mode === 'independent' ? current.desktopRoots[0] : null};
  }
  async function switchToShared(expected,confirmed) {
    if (confirmed !== true || !sameProcess(expected,(await prepareSwitch()).desktop)) throw Error('Codex 状态已变化，请重新确认。');
    await stopIndependentDesktop({inspect:()=>inspectFresh(),expected,sharedPort:0,launched:null,
      preserveExecutables: applicationExecutables(root),
      requestClose: identity => closeWindowVerified(root,dataDir,identity),terminate:identity=>stopVerified(root,dataDir,identity)});
    launchDeadline = 0;
    return openCodex();
  }

  async function shutdown({closeDesktop=false}={}) {
    const bridge = components.bridge;
    const assertIdle = async current => {
      const target = current.nativeSession;
      const exists = bridge.identity && current.processes.some(p=>sameProcess(bridge.identity,p));
      if (bridge.child && !bridge.identity && bridge.child.exitCode === null) throw Error('正在确认飞书进程，请稍后再退出。');
      if (current.connections.some(c=>c.state==='Listen' && c.localPort===bridgePort && (!exists || c.pid!==bridge.identity.pid))) throw Error('飞书服务归属已变化，未关闭应用。');
      if (closeDesktop && current.desktopRoots.length && !target) throw Error('无法确认 Codex 连接，请单独退出 Codex。');
      return checkIdleServices({
        runtime: closeDesktop && target ? async () => probe(target.url,{credential:await sessionSecret(linkDir,target.proxy),idle:true,details:true,timeout:20000}) : undefined,
        bridge: exists ? async () => {
          const result = await fetch('http://127.0.0.1:'+bridgePort+'/api/idle-state',{signal:AbortSignal.timeout(5000)});
          if (!result.ok) throw Error('无法确认飞书任务状态。');
          return result.json();
        } : undefined,
      });
    };
    stopping = true;
    await publish();
    try {
      let current = await inspectFresh();
      if (closeDesktop && current.nativeSession) {
        current = await closeSharedDesktop({ inspect:()=>inspectFresh(), initialSnapshot:current, sharedPort:current.nativeSession.port,
          launched:current.desktopRoots[0], assertIdle,
          requestClose: identity => closeWindowVerified(root,dataDir,identity),
          terminate: identity => stopVerified(root,dataDir,identity) });
      }
      const state = await assertIdle(current);
      if (state) await (async () => {
        const response = await fetch(`http://127.0.0.1:${bridgePort}/api/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': state.csrfToken }, body: '{}', signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error('飞书服务暂时无法安全退出，请稍后重试。');
        const deadline = performance.now() + 15_000;
        if (bridge.child?.pid === bridge.identity.pid) await waitForChildExit(bridge.child);
        let exited = false;
        while (performance.now() < deadline) {
          current = await inspectFresh();
          if (!current.processes.some(candidate => sameProcess(bridge.identity, candidate)) && !current.connections.some(connection => connection.state === 'Listen' && connection.localPort === bridgePort)) { exited = true; break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!exited) throw new Error('飞书服务尚未完成退出，未强行终止。');
      })();

      clearInterval(interval);
      await fs.unlink(activeFile).catch(()=>{});
      await log('飞书服务已退出。');
      setTimeout(()=>{server.close();server.closeAllConnections();(options.exit||process.exit)(0);},150);
      return {ok:true,closedDesktop:closeDesktop};
    } catch (error) {
      stopping = false;
      await publish();
      throw error;
    }
  }

  const server = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8'); response.setHeader('Cache-Control', 'no-store');
    const reply = (status, body) => { response.writeHead(status); response.end(JSON.stringify(body)); };
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) || request.headers.host !== `127.0.0.1:${port}` || request.headers.origin) { reply(403, { error: '仅允许本机桌面应用连接。' }); return; }
    if (request.method === 'GET' && request.url === '/status') { reply(200, publicState); return; }
    if (request.method !== 'POST' || request.url !== '/control' || request.headers['x-host-token'] !== token) { reply(403, { error: '桌面控制授权无效。' }); return; }
    try {
      let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 4096) throw new Error('请求过大。'); }
      const { action, expectedDesktop, confirmed, uninstall } = JSON.parse(body);
      // A read-only freshness check need not wait behind slow component health
      // probes. The shared inspection coalesces simultaneous bridge checks.
      if (action === 'checkWrite') { reply(200, await checkWrite()); return; }
      const result = await serialized(async () => {
        if (action === 'openCodex') return openCodex();
        if (action === 'prepareSwitch') return prepareSwitch();
        if (action === 'switchToShared') return switchToShared(expectedDesktop,confirmed);
        if (action === 'retry') {
          components.bridge.budget.reset(); recovery.reset(); launchDeadline = 0;
          await register(true); return tick();
        }
        if (action === 'shutdown') return shutdown();
        if (action === 'shutdownAll') return shutdown({closeDesktop:uninstall !== true});
        throw Error('未知桌面操作。');
      });
      reply(200, result);
    } catch (error) { await log(`桌面控制检查失败：${error.message}`); reply(409, { error: error.message, ...(error.code === 'SHARED_CODEX_RUNNING' ? { code: error.code } : {}) }); }
  });
  await publish();
  startup.phase('controlListener');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  startup.phase('controlFiles');
  try {
    await atomicJson(path.join(directory, 'host-identity.json'), { pid: ownIdentity.pid, exe: ownIdentity.exe, startedAt: ownIdentity.startedAt });
    await atomicJson(path.join(directory, 'host-control.json'), { port, token, pid: process.pid, root, dataDir });
  } catch (error) {
    server.close(); server.closeAllConnections();
    throw error;
  }
  await log('桌面后台已启动；不会在 Windows 登录时自动启动。');
  let nextInspection = 0;
  const interval = setInterval(() => {
    const starting = publicState.state === 'starting' || components.bridge.state === 'starting';
    if (busy || stopping || (!options.pollMs && !starting && performance.now() < nextInspection)) return;
    nextInspection = performance.now() + 5_000;
    void serialized(tick).catch(async error => {
      publicState = { ...publicState, state: 'paused', canWrite: false, reason: '无法读取系统状态，已暂停发送。', updatedAt: new Date().toISOString() };
      await persistState(publicState);
      await log(error.message);
    }).catch(() => {});
  }, options.pollMs || 1_000);
  server.once('close', () => clearInterval(interval));
  void serialized(async () => {
    try { await tick({ startupTrace: startup }); }
    catch (error) { await startup.finish('首轮检查失败', error); return; }
    await startup.finish(`首轮完成（runtime=${components.runtime.state}, bridge=${components.bridge.state}）`);
  });
  return { server, root, dataDir, whenIdle: () => busy || Promise.resolve() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  startHost({ root: args.root, dataDir: args['data-dir'], port: args.port, bridgePort: args['bridge-port'] })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
