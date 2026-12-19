import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { atomicJson, captureProcessTree, closeWindowVerified, inspectWindows, readJson, runPowerShell, stopVerified } from './windows.mjs';
import { canonicalEnvironment, canRetireReusedIdentity, desktopMode, matchesEntry, recordedProcessState, RestartBudget, samePath, sameProcess, writePermission } from './lifecycle.mjs';
import { assertDesktopExitState, checkIdleServices, closeSharedDesktop, desktopExitPlan, finishConfirmedServices, serviceExitIdentity, waitForChildExit } from './shutdown.mjs';
import { recoverRuntimeEndpoint, runtimeEndpointConflict } from './runtime-endpoint.mjs';
import { applicationExecutables, independentDesktop, stopIndependentDesktop } from './switch-desktop.mjs';
import { defaultCodexHome, installBundledSkill, managedSkillOwner } from './bundled-skill.mjs';
import { waitForLaunchAccount } from './launch-account.mjs';
import { inspectTask } from './runtime-task-state.mjs';
import { forceQuitOwnedServices, stopOwnedRuntimeForUpgrade } from './force-quit.mjs';
import { CodexUpdateRecovery } from './update-recovery.mjs';
import { RuntimeBundles } from './runtime-bundle.mjs';
import { playwrightMcpOverrides } from './playwright-mcp.mjs';

export async function runtimeProbe(url, { idle = false, account = false, details = false, timeout = 5_000 } = {}) {
  const socket = new WebSocket(url, { handshakeTimeout: timeout, maxPayload: 2 * 1024 * 1024 });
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
    if (!['--root', '--data-dir', '--port', '--bridge-port', '--ws-url'].includes(args[i]) || !args[i + 1]) throw new Error('后台启动参数无效。');
    result[args[i].slice(2)] = args[i + 1];
  }
  return result;
}

async function pipeReady(pipe) {
  return new Promise(resolve => {
    const socket = net.createConnection(pipe);
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 500);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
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
  const savedRuntime = await readJson(path.join(dataDir, 'runtime.json')) || {};
  const accessible = async value => typeof value === 'string' && value && Boolean(await fs.stat(value).catch(() => null));
  const customCodex = savedRuntime.codexPath && !/[\\/]OpenAI[\\/]Codex[\\/]bin[\\/]/i.test(savedRuntime.codexPath) && await accessible(savedRuntime.codexPath) ? savedRuntime.codexPath : null;
  const customMcpNode = savedRuntime.mcpNodePath && !/[\\/]OpenAI[\\/]Codex[\\/]runtimes[\\/]cua_node[\\/]/i.test(savedRuntime.mcpNodePath) && await accessible(savedRuntime.mcpNodePath) ? savedRuntime.mcpNodePath : null;
  let wsUrl = options.wsUrl || savedRuntime.wsUrl || 'ws://127.0.0.1:18791';
  let ws = new URL(wsUrl);
  if (ws.protocol !== 'ws:' || ws.hostname !== '127.0.0.1' || ws.username || ws.password || ws.pathname !== '/' || ws.search || ws.hash || Number(ws.port) < 1024) throw new Error('Codex 连接地址必须是本机地址。');
  if (![port, bridgePort].every(value => Number.isInteger(value) && value >= 1024 && value < 65536) || new Set([port, bridgePort, Number(ws.port)]).size !== 3) throw new Error('后台端口配置无效。');
  startup.phase('deployment');
  const deployment = await readJson(path.join(directory, 'deployment.json'));
  if (!deployment || deployment.state !== 'active' || !samePath(deployment.productRoot, root)) throw new Error('尚未完成桌面版设置。请打开 Feishu Codex，按提示继续。');
  await fs.mkdir(directory, { recursive: true });
  startup.phase('trackedIdentities');
  const ports = [port, bridgePort, Number(ws.port)];
  const inspector = options.inspector || inspectWindows;
  const executePowerShell = options.runPowerShell || runPowerShell;
  const trackedPids = new Set([process.pid]);
  const recorded = await Promise.all(['host', 'relay', 'runtime', 'bridge'].map(name => readJson(path.join(directory, `${name}-identity.json`))));
  for (const saved of recorded) {
    if (Number.isInteger(saved?.pid)) trackedPids.add(saved.pid);
  }
  startup.phase('windowsInspection');
  const initialInspectionStarted = performance.now();
  let snapshot = await inspector(root, ports, [...trackedPids]);
  let inspectedAt = initialInspectionStarted, inspection;
  async function inspectFresh(maxAge = 0) {
    if (!inspection && maxAge > 0 && performance.now() - inspectedAt <= maxAge) return snapshot;
    if (!inspection) inspection = inspector(root, ports, [...trackedPids]).then(value => { snapshot = value; inspectedAt = performance.now(); return value; }).finally(() => { inspection = null; });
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
  const stablePipe = savedRuntime.desktopToolsPipe || '\\\\.\\pipe\\feishu-codex-desktop-tools';
  const components = Object.fromEntries(['relay', 'runtime', 'bridge'].map(name => [name, { name, state: 'stopped', budget: new RestartBudget(), identity: null, child: null, error: '', stableAt: 0 }]));
  let stopping = false, busy = null, launchedDesktop = await readJson(path.join(directory, 'desktop-identity.json'));
  let exitFailure = '';
  let desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
  const updateRecovery = new CodexUpdateRecovery(options.updateRecovery);
  let updateState = updateRecovery.observe(snapshot, desktop, launchedDesktop);
  let lastNativeCodexPath = snapshot.nativeCodexPath;
  const runtimeBundles = new RuntimeBundles(dataDir);
  const prepareBundle = options.prepareRuntime || (source => runtimeBundles.prepare(source));
  let runtimePreparation;
  async function prepareRuntime(source) {
    runtimePreparation = { announced: false };
    try { return await prepareBundle(source); }
    finally { runtimePreparation = undefined; }
  }
  let runtimeBundle, runtimeUpgrade, runtimePreparationError = '', lastRuntimeError = '', lastRuntimePrune = 0;
  let endpointChange, endpointDesktop, endpointRecoveryError = '';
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
    const gate = writePermission({ runtime: components.runtime, bridge: components.bridge, desktop, stopping });
    publicState = { version: 1, appVersion: '0.2.10', pid: process.pid, state: stopping ? 'stopping' : gate.canWrite ? 'ready' : 'paused', ...gate,
      runtime: plain(components.runtime), bridge: plain(components.bridge), relay: plain(components.relay), desktop,
      bridgeUrl: `http://127.0.0.1:${bridgePort}`, updatedAt: new Date().toISOString() };
    if (exitFailure) Object.assign(publicState, { state: 'error', reason: `退出未完成，服务自动重启已暂停。可再次退出，或点击“重试连接”恢复服务。${exitFailure}` });
    const recovery = runtimeUpgrade
      ? { state: components.runtime.state === 'blocked' && runtimeUpgrade.stopped ? 'expired' : 'recovering',
          message: components.runtime.state === 'blocked' && runtimeUpgrade.stopped ? 'Codex 运行文件切换暂未完成，请重试连接或查看日志。'
            : runtimeUpgrade.uncertain ? '暂时无法确认 Codex 状态，将自动重试运行文件切换。'
              : runtimeUpgrade.waiting ? 'Codex 运行文件已更新，等待当前任务结束后切换。' : '正在切换完整的 Codex 运行文件，桌面和飞书服务保持运行。' }
      : runtimePreparationError ? { state: 'recovering', message: runtimePreparationError } : updateState;
    if (recovery && !stopping) Object.assign(publicState, { state: 'paused', codexUpdate: recovery, canWrite: false, reason: recovery.message });
    if ((endpointChange || endpointDesktop || endpointRecoveryError) && !stopping) Object.assign(publicState, { state: 'paused', canWrite: false,
      reason: endpointRecoveryError || 'Codex 连接端口被占用，正在自动更换端口并恢复连接。' });
    if (runtimePreparation?.announced && !stopping) {
      publicState.runtime.state = 'preparing';
      publicState.state = 'paused';
      publicState.canWrite = false;
      publicState.reason = '正在准备 Codex 运行文件，请稍候。';
    }
    if (persist) await persistState(publicState);
    return publicState;
  }

  function definition(name) {
    if (name === 'runtime') {
      const exe = runtimeBundle?.exe || components.runtime.identity?.exe;
      if (!exe) throw new Error('未找到已安装的 Codex 后台，请先安装并打开官方 Codex 一次。');
      const notifyServer = path.join(root, 'build', 'server', 'notify-mcp.js');
      const notifyCommand = customMcpNode || process.execPath;
      // Keep every override after the subcommand. Mixing root and app-server
      // -c options makes Codex discard the root overrides, including this MCP.
      return { exe, args: ['app-server', '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', '-c', 'features.code_mode_host=true',
        '-c', `mcp_servers.feishu_completion.command=${JSON.stringify(notifyCommand)}`,
        '-c', `mcp_servers.feishu_completion.args=${JSON.stringify([notifyServer])}`,
        '-c', 'mcp_servers.feishu_completion.tool_timeout_sec=60',
        '-c', `mcp_servers.feishu_completion.env.FEISHU_CODEX_PORT=${JSON.stringify(String(bridgePort))}`,
        ...playwrightMcpOverrides({ root, nodePath: notifyCommand, dataDir }),
        '--listen', wsUrl, '--analytics-default-enabled', '-c', 'plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true'], port: Number(ws.port), entry: null };
    }
    const entry = path.join(root, 'build', 'server', name === 'bridge' ? 'server.js' : 'desktop-tools-relay.js');
    return { exe: process.execPath, args: [entry, ...(name === 'relay' ? ['--pipe', stablePipe] : [])], entry, port: name === 'bridge' ? bridgePort : 0 };
  }

  async function ensure(name, startupTrace) {
    if (stopping) return;
    const item = components[name];
    if (!item.identity) item.identity = await readJson(path.join(directory, `${name}-identity.json`));
    if (name === 'runtime') {
      const source = customCodex || snapshot.desktopRuntimePath || snapshot.nativeCodexPath;
      try {
        const prepared = await prepareRuntime(source);
        if (!samePath(prepared.exe, runtimeBundle?.exe)) await log(`Codex 运行文件已完整校验：${prepared.sourcePath || source}`);
        runtimeBundle = prepared;
        runtimePreparationError = ''; lastRuntimeError = '';
        if (runtimeUpgrade) runtimeUpgrade.target = runtimeBundle.exe;
      } catch (error) {
        runtimePreparationError = error.message;
        if (lastRuntimeError !== error.message) {
          lastRuntimeError = error.message;
          await log(`Codex 运行文件未就绪：${error.message} · ${source || '未发现来源'}${error.cause ? ` · ${error.cause.code || error.cause.message}${error.cause.path ? ' · ' + path.basename(error.cause.path) : ''}` : ''}`);
        }
        if (!item.identity || !sameProcess(item.identity, snapshot.processes.find(candidate => candidate.pid === item.identity.pid))) {
          item.state = 'blocked'; item.error = runtimePreparationError; return;
        }
      } finally { startupTrace?.phase('runtime'); }
    }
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
    if (canRetireReusedIdentity(item.identity, live, spec.entry, listeners, name === 'runtime' ? wsUrl : undefined)) {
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
      if (name === 'runtime' && publicState.runtime.state === 'preparing') await publish();
      const env = canonicalEnvironment(process.env, { CODEX_HOME: codexHome, FEISHU_CODEX_DATA_DIR: dataDir, FEISHU_CODEX_PORT: bridgePort,
        FEISHU_CODEX_WS_URL: wsUrl, FEISHU_CODEX_DESKTOP_HOST: '1', FEISHU_CODEX_WRITE_GATE_FILE: path.join(directory, 'host-state.json'),
        FEISHU_CODEX_UI_DIR: path.join(root, 'build', 'ui'), CODEX_APP_TOOLS_PIPE_PATH: stablePipe,
        CODEX_MCP_NODE_PATH: customMcpNode || process.execPath, CODEX_APP_SERVER_WS_URL: null, CODEX_APP_SERVER_FORCE_CLI: null });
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
    let ready = false;
    try {
      if (name === 'runtime') ready = listeners.length > 0 && (await probe(wsUrl)).ready;
      else if (name === 'bridge') {
        if (listeners.length) { const response = await fetch(`http://127.0.0.1:${bridgePort}/health`, { signal: AbortSignal.timeout(2_000) }); const health = await response.json(); ready = response.ok && health.name === 'feishu-codex' && health.pid === live.pid; }
      } else ready = await pipeReady(stablePipe);
    } catch { ready = false; }
    item.state = ready ? 'ready' : 'unhealthy';
    item.error = ready ? '' : '进程仍在运行，但暂未就绪。已暂停发送，不会强行结束正在进行的任务。';
    if (ready) item.budget.stable();
    if (name === 'runtime' && runtimeBundle && !runtimePreparationError) {
      if (!samePath(live.exe, runtimeBundle.exe)) {
        if (!runtimeUpgrade) await log('Codex 运行文件发生变化，将在任务空闲后切换到应用保管的完整版本。');
        runtimeUpgrade ||= { previous: { ...item.identity }, target: runtimeBundle.exe, stopped: false, nextAt: 0 };
      } else if (ready && runtimeUpgrade) {
        runtimeUpgrade = null;
        await log('Codex 完整运行文件切换完成；桌面、飞书和控制服务未重启。');
      }
      if (ready && Date.now() - lastRuntimePrune >= 60_000) {
        lastRuntimePrune = Date.now();
        await runtimeBundles.prune([...snapshot.processes.map(process => process.exe), runtimeBundle.exe]).catch(() => {});
      }
    }
  }

  async function migrateRuntime() {
    const migration = runtimeUpgrade;
    if (stopping || !migration || migration.stopped || runtimePreparationError || Date.now() < migration.nextAt) return;
    const item = components.runtime;
    try {
      const idle = await probe(wsUrl, { idle: true, timeout: 8_000 });
      if (!idle?.ready || !Number.isInteger(idle.active)) { migration.uncertain = true; await publish(); return; }
      migration.uncertain = false;
      if (idle.active !== 0) { migration.waiting = true; await publish(); return; }
      migration.waiting = false;
      snapshot = await inspectFresh();
      const live = snapshot.processes.find(candidate => candidate.pid === migration.previous.pid);
      const listeners = snapshot.connections.filter(connection => connection.state === 'Listen' && connection.localPort === Number(ws.port));
      if (!sameProcess(migration.previous, live) || !sameProcess(item.identity, live)
        || listeners.some(connection => connection.pid !== live.pid || connection.localAddress !== '127.0.0.1')) throw Error('Codex 后台身份或端口已变化，未执行切换。');
      const target = await prepareRuntime(customCodex || snapshot.desktopRuntimePath || snapshot.nativeCodexPath);
      if (!samePath(target.exe, migration.target)) return;
      const confirmed = await probe(wsUrl, { idle: true, timeout: 8_000 });
      if (!confirmed?.ready || confirmed.active !== 0) { migration.waiting = true; return; }
      await (options.stopRuntimeForUpgrade || stopOwnedRuntimeForUpgrade)({ root, dataDir, identity: migration.previous });
      migration.stopped = true;
      const recorded = await readJson(path.join(directory, 'runtime-identity.json'));
      if (sameProcess(recorded, migration.previous)) await fs.unlink(path.join(directory, 'runtime-identity.json'));
      item.identity = null; item.child = null; item.launchSpec = null; item.budget.reset(); item.state = 'starting'; item.error = '';
      await log('旧 Codex 后台已退出，正在使用完整的新运行文件恢复原连接地址。');
      snapshot = await inspectFresh();
      await ensure('runtime');
    } catch (error) {
      migration.uncertain = true;
      migration.nextAt = Date.now() + 5_000;
      await log(`Codex 运行文件切换暂未完成，将重试：${error.message}`);
    }
    await publish();
  }

  function refreshUpdateState() {
    const before = updateRecovery.pending;
    updateState = updateRecovery.observe(snapshot, desktop, launchedDesktop);
    if (snapshot.nativeCodexPath && !samePath(snapshot.nativeCodexPath, lastNativeCodexPath)) {
      lastNativeCodexPath = snapshot.nativeCodexPath;
      components.runtime.budget.reset();
    }
    if (!before && updateRecovery.pending) {
      for (const component of Object.values(components)) component.budget.reset();
      void log('检测到 Codex 商店版本更新，正在恢复连接；保留仍可用的任务后台。');
    }
  }

  async function recoverCodexUpdate() {
    if (stopping || !updateRecovery.pending || ['runtime', 'bridge', 'relay'].some(name => components[name].state !== 'ready')) return false;
    const action = updateRecovery.action(snapshot, desktop);
    if (!action) return false;
    try {
      // Do not recycle the shared backend or interrupt desktop/phone work that
      // is still running after the application window exits for an update.
      const idle = await probe(wsUrl, { idle: true });
      if (!idle?.ready || !Number.isInteger(idle.active)) return false;
      if (idle.active !== 0) { updateRecovery.waitForTasks(); updateState = updateRecovery.observe(snapshot, desktop, launchedDesktop); await publish(); return false; }
      updateRecovery.resume();
      snapshot = await inspectFresh();
      desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
      refreshUpdateState();
      const fresh = updateRecovery.action(snapshot, desktop);
      if (!fresh || fresh.kind !== action.kind || (fresh.desktop && !sameProcess(action.desktop, fresh.desktop))) return false;
      await waitForLaunchAccount(probe, wsUrl, { log });
      const stillIdle = await probe(wsUrl, { idle: true });
      if (!stillIdle?.ready || !Number.isInteger(stillIdle.active)) return false;
      if (stillIdle.active !== 0) { updateRecovery.waitForTasks(); return false; }
      if (fresh.kind === 'reconnect') {
        await (options.stopIndependentDesktop || stopIndependentDesktop)({ inspect: () => inspectFresh(),
          expected: fresh.desktop, sharedPort: Number(ws.port), launched: launchedDesktop,
          preserveExecutables: applicationExecutables(root),
          requestClose: identity => closeWindowVerified(root, dataDir, identity), terminate: identity => stopVerified(root, dataDir, identity) });
        snapshot = await inspectFresh();
      }
      await openCodex({ recovering: true, accountVerified: true });
      updateRecovery.finish(); updateState = null;
      await log('Codex 更新后的飞书连接已恢复，Feishu Codex 及现有任务后台继续运行。');
      await publish(); return { ok: true, message: 'Codex 更新后的连接已恢复。' };
    } catch (error) {
      updateRecovery.failed();
      await log(`Codex 更新后的连接尚未恢复，将自动重试：${error.message}`);
      return { ok: false, error: error.message };
    }
  }

  async function recoverEndpoint() {
    if (options.wsUrl || stopping) return;
    const runtime = components.runtime;
    if (runtime.child && runtime.child.exitCode === null && runtime.child.signalCode === null) return;
    const identity = runtime.identity || await readJson(path.join(directory, 'runtime-identity.json'));
    if (!endpointChange) {
      if (!runtimeEndpointConflict(snapshot, identity, wsUrl)) { endpointRecoveryError = ''; return; }
      const next = await recoverRuntimeEndpoint({ snapshot, identity, url: wsUrl, probe, reservedPorts: [port, bridgePort] });
      if (!next) return;
      endpointChange = { next, previousUrl: wsUrl, identity };
      await log(`Codex 连接端口 ${ws.port} 已被占用，正在选择其他可用端口；不会停止占用端口的程序。`);
    }
    await publish();
    // The old bridge holds the previous WebSocket URL in its environment.
    // Close it only when idle, then start one consumer using the new URL.
    const bridge = components.bridge, spec = definition('bridge');
    const recorded = bridge.identity || await readJson(path.join(directory, 'bridge-identity.json'));
    const live = recorded && snapshot.processes.find(candidate => candidate.pid === recorded.pid);
    const listeners = snapshot.connections.filter(item => item.state === 'Listen' && item.localPort === bridgePort);
    if (live) {
      if (!sameProcess(recorded, live) || !samePath(live.exe, spec.exe) || !matchesEntry(live, spec.entry)
        || listeners.some(item => item.pid !== live.pid || item.localAddress !== '127.0.0.1')) throw Error('无法核验飞书服务归属，暂缓更换端口。');
      if (!endpointChange.bridgeClosing) {
        const response = await fetch(`http://127.0.0.1:${bridgePort}/api/idle-state`, { signal: AbortSignal.timeout(3000) });
        const idle = response.ok && await response.json();
        if (!idle || typeof idle.activeWork !== 'boolean' || !Array.isArray(idle.conversations) || !Array.isArray(idle.pendingRequests)
          || typeof idle.csrfToken !== 'string') throw Error('暂时无法确认飞书任务状态，稍后自动重试端口恢复。');
        if (idle.activeWork || idle.pendingRequests.length || idle.conversations.some(item => item.busy)) {
          endpointRecoveryError = 'Codex 端口被占用，等待飞书当前任务结束后自动恢复连接。'; return;
        }
        const closed = await fetch(`http://127.0.0.1:${bridgePort}/api/shutdown`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': idle.csrfToken }, body: '{}', signal: AbortSignal.timeout(5000) });
        if (!closed.ok) throw Error('飞书服务仍在处理任务，稍后自动重试端口恢复。');
        endpointChange.bridgeClosing = true;
      }
      endpointRecoveryError = '正在重连飞书服务，消息不会自动重复提交。'; return;
    }
    if (listeners.length || (recorded && recordedProcessState(recorded, snapshot.processes) !== 'dead')) throw Error('飞书服务尚未完全退出，稍后自动重试端口恢复。');
    // Recheck the runtime after the bridge has released its consumers. An
    // inspection change must never authorize replacing a live backend.
    if (identity && recordedProcessState(identity, snapshot.processes) !== 'dead') throw Error('Codex 后台状态已变化，暂缓更换端口。');
    const configuration = await readJson(path.join(dataDir, 'runtime.json')) || {};
    if (configuration.wsUrl && ![endpointChange.previousUrl, endpointChange.next].includes(configuration.wsUrl)) throw Error('Codex 连接配置已变化，请重试连接。');
    const previous = await readJson(path.join(directory, 'runtime-identity.json'));
    if (previous && !sameProcess(previous, endpointChange.identity)) throw Error('Codex 后台归属已变化，暂缓更换端口。');
    if (desktop.mode === 'shared' && sameProcess(launchedDesktop, snapshot.desktopRoots?.[0])) endpointDesktop = { ...launchedDesktop };
    await atomicJson(path.join(directory, 'runtime-endpoint-recovery.json'), { previousUrl: endpointChange.previousUrl,
      wsUrl: endpointChange.next, previousIdentity: endpointChange.identity, recoveredAt: new Date().toISOString() });
    await atomicJson(path.join(dataDir, 'runtime.json'), { ...configuration, mode: 'shared', wsUrl: endpointChange.next });
    wsUrl = endpointChange.next; ws = new URL(wsUrl); ports[2] = Number(ws.port);
    for (const name of ['runtime', 'bridge']) {
      await fs.unlink(path.join(directory, `${name}-identity.json`)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const item = components[name]; item.identity = null; item.child = null; item.launchSpec = null; item.state = 'stopped'; item.error = ''; item.budget.reset();
    }
    runtimeUpgrade = null; endpointChange = null; endpointRecoveryError = '';
    desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
    await log(`Codex 连接已自动改用本机端口 ${ws.port}，正在恢复服务；原端口的程序保持运行。`);
    snapshot = await inspectFresh();
  }

  async function reconnectEndpointDesktop() {
    if (!endpointDesktop || stopping || ['runtime', 'bridge', 'relay'].some(name => components[name].state !== 'ready')) return;
    if (snapshot.desktopRoots.some(item => !sameProcess(item, endpointDesktop)) || snapshot.unknownDesktop) {
      endpointDesktop = null; return; // Never restart a separately opened desktop.
    }
    if (snapshot.desktopRoots.length) {
      await closeSharedDesktop({ inspect: () => inspectFresh(), initialSnapshot: snapshot, sharedPort: Number(ws.port), launched: endpointDesktop,
        assertIdle: async () => {
          const state = await probe(wsUrl, { idle: true });
          if (!state?.ready || state.active !== 0) throw Error('等待 Codex 当前任务结束后恢复桌面连接。');
        }, captureTree: identity => captureProcessTree(root, dataDir, identity),
        requestClose: identity => closeWindowVerified(root, dataDir, identity), terminate: identity => stopVerified(root, dataDir, identity) });
    }
    launchedDesktop = null;
    await fs.unlink(path.join(directory, 'desktop-identity.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const reconnecting = endpointDesktop; endpointDesktop = null;
    try { await openCodex(); await log('Codex 桌面已重新连接到自动恢复的本机端口。'); }
    catch (error) { endpointDesktop = reconnecting; throw error; }
  }

  async function tick({ recover = true, startupTrace } = {}) {
    if (stopping) return publish();
    // Reuse only the first, still-current inspection. Count acquisition time
    // too: a slow Windows query can return a process list already seconds old.
    if (startupTrace && !inspection && inspectedAt === initialInspectionStarted && performance.now() - initialInspectionStarted <= 500) {
      startupTrace.phase('reusedInspection');
    } else {
      startupTrace?.phase('tickInspection');
      snapshot = await inspectFresh();
    }
    startupTrace?.phase('topology');
    desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
    refreshUpdateState();
    try { await recoverEndpoint(); }
    catch (error) {
      if (endpointRecoveryError !== error.message) await log(`Codex 端口自动恢复暂未完成：${error.message}`);
      endpointRecoveryError = error.message;
    }
    // Publish topology changes before starting/checking a component.
    await publish();
    if (endpointChange || endpointRecoveryError) return publicState;
    for (const name of ['relay', 'runtime', 'bridge']) {
      if (stopping) break;
      startupTrace?.phase(name === 'runtime' ? 'runtimePreparation' : name);
      try { await ensure(name, startupTrace); } catch (error) { components[name].state = 'blocked'; components[name].error = error.message; }
      await publish();
    }
    startupTrace?.phase('recovery');
    if (recover) { await migrateRuntime(); await recoverCodexUpdate(); }
    try { await reconnectEndpointDesktop(); }
    catch (error) { await log(`Codex 桌面端口重连暂未完成：${error.message}`); }
    return publicState;
  }
  function serialized(operation) {
    const next = (busy || Promise.resolve()).catch(() => {}).then(operation);
    busy = next;
    void next.finally(() => { if (busy === next) busy = null; }).catch(() => {});
    return next;
  }

  async function checkWrite() {
    snapshot = await inspectFresh(500);
    desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
    refreshUpdateState();
    // Always check fresh topology and component readiness. Persisting its
    // display snapshot is left to tick so a file lock cannot reject a message.
    const current = await publish({ persist: false });
    return { canWrite: current.canWrite, reason: current.reason };
  }

  async function openCodex({ accountVerified = false, recovering = false } = {}) {
    await checkWrite();
    if (runtimeUpgrade || runtimePreparationError) {
      await tick({ recover: false }); await migrateRuntime();
      if (runtimeUpgrade || runtimePreparationError) throw Error(publicState.reason || 'Codex 运行文件正在准备，请稍后重试。');
    }
    if (updateRecovery.pending && !recovering) {
      updateRecovery.retry();
      await tick({ recover: false });
      const result = await recoverCodexUpdate();
      if (result) return result;
      if (updateState?.state === 'recovering') return { ok: true, pending: true, message: updateState.message };
      throw new Error(updateState?.message || 'Codex 更新后的连接正在恢复，请稍后重试。');
    }
    if (desktop.mode === 'shared') {
      await executePowerShell(path.join(root, 'scripts', 'desktop-focus.ps1'), ['-ProcessId', desktop.pids[0]]);
      return { ok: true, message: '已连接飞书和 Codex。' };
    }
    if (desktop.mode !== 'closed') throw new Error(desktop.reason);
    if (!publicState.canWrite && !(recovering && updateState && ['runtime', 'bridge', 'relay'].every(name => components[name].state === 'ready'))) throw new Error(publicState.reason);
    if (!accountVerified) {
      await waitForLaunchAccount(probe, wsUrl, { log });
    }
    // The user may open the original shortcut while account readiness is
    // pending. Revalidate topology before requesting any desktop launch.
    await checkWrite();
    if (desktop.mode === 'shared') return openCodex({ accountVerified: true, recovering });
    if (desktop.mode !== 'closed') throw new Error(desktop.reason);
    if (!publicState.canWrite && !(recovering && updateState && ['runtime', 'bridge', 'relay'].every(name => components[name].state === 'ready'))) throw new Error(publicState.reason);
    const resultFile = path.join(directory, 'desktop-launch-result.json');
    await executePowerShell(path.join(root, 'scripts', 'launch-packaged-shared.ps1'), ['-WsUrl', wsUrl, '-ResultPath', resultFile], { timeout: 45_000 });
    const result = await readJson(resultFile);
    if (!result?.started || result.error) throw new Error(result?.error || 'Codex 启动结果尚未确认。');
    let identity;
    for (let attempt = 0; attempt < 20; attempt++) {
      snapshot = await inspectFresh();
      identity = snapshot.processes.find(candidate => candidate.pid === result.pid);
      if (identity && samePath(identity.exe, result.exe) && identity.startedAt) break;
      identity = null;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!identity) throw new Error('Codex 已请求启动，但进程身份尚未确认。请查看日志后再重试。');
    launchedDesktop = { pid: identity.pid, exe: identity.exe, startedAt: identity.startedAt };
    await atomicJson(path.join(directory, 'desktop-identity.json'), launchedDesktop);
    desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
    await publish();
    return { ok: true, message: 'Codex 已启动，桌面正在连接飞书。' };
  }

  async function prepareSwitch() {
    await checkWrite();
    return { desktop: independentDesktop(snapshot, Number(ws.port), launchedDesktop) };
  }

  async function switchToShared(expectedDesktop, confirmed) {
    if (confirmed !== true || !expectedDesktop?.pid || !expectedDesktop.exe || !expectedDesktop.startedAt) throw new Error('请先确认重启 Codex 并连接飞书。');
    await checkWrite();
    if (!sameProcess(expectedDesktop, independentDesktop(snapshot, Number(ws.port), launchedDesktop))) throw new Error('Codex 状态已变化，请重新点击“连接飞书”并确认。');
    if (['runtime', 'bridge', 'relay'].some(name => components[name].state !== 'ready')) throw new Error('连接服务尚未就绪，请先重试连接；当前 Codex 保持原状。');
    await waitForLaunchAccount(probe, wsUrl, { log });
    stopping = true; await publish();
    try {
      await stopIndependentDesktop({ inspect: () => inspectFresh(), expected: expectedDesktop, sharedPort: Number(ws.port), launched: launchedDesktop,
        preserveExecutables: applicationExecutables(root),
        requestClose: identity => closeWindowVerified(root, dataDir, identity), terminate: identity => stopVerified(root, dataDir, identity) });
      await log('用户确认后已关闭独立 Codex 及其任务后台，正在连接飞书。');
      stopping = false;
      return await openCodex({ accountVerified: true });
    } finally {
      stopping = false;
      try { await checkWrite(); await publish(); }
      catch (error) {
        // Preserve the switch error if Windows is still settling. The next
        // heartbeat will refresh topology; never leave writes enabled from a
        // stale snapshot and never restart/kill a desktop to recover a check.
        desktop = { mode: 'unknown', pids: [], reason: '暂时无法确认 Codex 状态，正在重新检查；可稍后重试连接。' };
        await publish();
        await log(`切换后状态复核失败，将自动重新检查：${error.message}`);
      }
    }
  }

  async function prepareQuit() {
    return { needsConfirmation: true, detail: '将强制结束本应用的服务及关联 Codex，运行中的任务会中断。' };
  }

  function resetRetryBudgets() {
    updateRecovery.retry();
    for (const item of Object.values(components)) item.budget.reset();
  }

  async function shutdown({ closeDesktop = false, uninstall = false, confirmed = false } = {}) {
    if (confirmed) {
      stopping = true; exitFailure = ''; clearInterval(interval);
      let result;
      try { result = await forceQuitOwnedServices({ root, dataDir }); }
      catch (error) { result = { warnings: [error.message] }; }
      await log(`用户确认强制退出：${JSON.stringify(result)}`);
      setTimeout(() => { server.close(); server.closeAllConnections(); (options.exit || process.exit)(0); }, 150);
      return { ok: true, ...result };
    }
    const started = performance.now();
    const timings = {};
    const timed = async (name, operation) => {
      const start = performance.now();
      try { return await operation(); } finally { timings[name] = Math.round(performance.now() - start); }
    };
    const wasStopping = stopping;
    // The user's confirmed exit intent survives partial cleanup failures. Never
    // resurrect a service that this exit request has already stopped.
    if (confirmed) { stopping = true; exitFailure = ''; await publish(); }
    try {
      snapshot = await timed('inspect', () => inspectFresh());
      desktop = desktopMode(snapshot, Number(ws.port), launchedDesktop);
      if (Object.values(components).some(item => item.child?.pid && item.child.exitCode === null && !item.identity)) throw new Error('仍在确认刚启动的服务身份，请稍后退出。');
      const { desktopIdentity, preservedDesktops } = desktopExitPlan(snapshot, Number(ws.port), launchedDesktop);
      if (desktopIdentity && !closeDesktop) throw Object.assign(new Error('本应用打开的 Codex 仍在运行，可以与 Feishu Codex 一起退出。'), { code: 'SHARED_CODEX_RUNNING' });
      // Pause bridge submissions before inspecting tasks or closing the desktop.
      stopping = true; await publish();
      if (confirmed) {
        // Capture before graceful cleanup can orphan children. Identity checks
        // still apply; active/unknown task state is deliberately not consulted.
        const captured = await timed('captureServices', () => Promise.all(['bridge', 'runtime', 'relay'].map(async name => {
          const identity = serviceExitIdentity(snapshot, components[name].identity);
          return identity ? { name, identity: await captureProcessTree(root, dataDir, identity) } : null;
        })));
        if (desktopIdentity) await timed('closeDesktop', () => closeSharedDesktop({ inspect: () => inspectFresh(), initialSnapshot: snapshot,
          sharedPort: Number(ws.port), launched: desktopIdentity, assertIdle: async () => {},
          captureTree: identity => captureProcessTree(root, dataDir, identity),
          requestClose: async identity => { try { await closeWindowVerified(root, dataDir, identity); }
            catch (error) { await log(`正常关闭 Codex 未完成，将复核身份后结束进程：${error.message}`); } },
          terminate: identity => stopVerified(root, dataDir, identity) }));
        assertDesktopExitState(await inspectFresh(), Number(ws.port), launchedDesktop, preservedDesktops);
        await timed('closeServices', () => finishConfirmedServices({
          graceful: async () => {
            if (!captured.some(item => item?.name === 'bridge')) return;
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 3500);
            try {
              const response = await fetch(`http://127.0.0.1:${bridgePort}/api/state`, { signal: controller.signal });
              if (!response.ok) return;
              const state = await response.json();
              if (!state.csrfToken) return;
              await fetch(`http://127.0.0.1:${bridgePort}/api/shutdown`, { method: 'POST', signal: controller.signal,
                headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': state.csrfToken }, body: JSON.stringify({ confirmed: true }) });
              // Give the owned bridge time to release normally.
              const bridge = components.bridge;
              if (bridge.child) await waitForChildExit(bridge.child, 3500);
            } finally { clearTimeout(timeout); }
          },
          release: captured.filter(Boolean).map(item => () => timed(`stop:${item.name}`, () => stopVerified(root, dataDir, item.identity, definition(item.name).port))),
        }));
        clearInterval(interval);
        for (const component of Object.values(components)) component.state = 'stopped';
        await publish(); await log(`用户已确认退出全部服务；任务状态未阻止退出。耗时 ${Math.round(performance.now() - started)}ms；分步 ${JSON.stringify(timings)}`);
        setTimeout(() => { server.close(); server.closeAllConnections(); (options.exit || process.exit)(0); }, 150);
        return { ok: true, closedDesktop: desktopIdentity };
      }
      const assertIdle = async current => {
        const runtimeExists = components.runtime.identity && current.processes.some(candidate => sameProcess(components.runtime.identity, candidate));
        const bridgeExists = components.bridge.identity && current.processes.some(candidate => sameProcess(components.bridge.identity, candidate));
        if (!runtimeExists && desktopIdentity) throw new Error('无法确认 Codex 的任务状态，请恢复连接后再退出。');
        return checkIdleServices({
          runtime: runtimeExists ? () => probe(wsUrl, { idle: true, details: true, timeout: 20_000 }) : undefined,
          bridge: bridgeExists ? async () => {
            const response = await fetch(`http://127.0.0.1:${bridgePort}/api/idle-state`, { signal: AbortSignal.timeout(5_000) });
            if (!response.ok) throw new Error('无法确认飞书任务状态，请稍后重试退出。');
            return response.json();
          } : undefined,
        });
      };
      let current = snapshot;
      if (desktopIdentity) {
        current = await timed('closeDesktop', () => closeSharedDesktop({ inspect: () => inspectFresh(), initialSnapshot: current, sharedPort: Number(ws.port), launched: desktopIdentity, assertIdle,
          captureTree: identity => captureProcessTree(root, dataDir, identity),
          requestClose: identity => closeWindowVerified(root, dataDir, identity), terminate: identity => stopVerified(root, dataDir, identity) }));
        await log('已关闭本应用打开的共享 Codex。');
      }
      // Recheck live work after the close request, then use that same fresh
      // inspection to reject a newly opened desktop before stopping services.
      const state = await timed('checkTasks', () => assertIdle(current));
      const assertDesktopClosed = current => {
        desktop = desktopMode(current, Number(ws.port), launchedDesktop);
        assertDesktopExitState(current, Number(ws.port), launchedDesktop, preservedDesktops);
      };
      assertDesktopClosed(current);
      const bridge = components.bridge;
      if (state) await timed('closeBridge', async () => {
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
      });
      else current = await inspectFresh();
      assertDesktopClosed(current);
      if (components.runtime.identity && current.processes.some(candidate => sameProcess(components.runtime.identity, candidate))) {
        // The bridge is now stopped, so no accepted Feishu/UI submission can
        // cross this final idle barrier before the runtime is stopped.
        await timed('finalTaskCheck', () => checkIdleServices({
          runtime: () => probe(wsUrl, { idle: true, details: true, timeout: 20_000 }),
        }));
      }
      // Both processes have independent verified identities. Neither accepts
      // new work after the bridge stops, so they can release in parallel.
      const releases = await timed('closeServices', () => Promise.allSettled(['runtime', 'relay'].map(async name => {
        const identity = serviceExitIdentity(current, components[name].identity);
        if (identity) await stopVerified(root, dataDir, identity, definition(name).port);
      })));
      const failure = releases.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      clearInterval(interval);
      for (const component of Object.values(components)) component.state = 'stopped';
      await publish(); await log(`桌面后台已安全退出。耗时 ${Math.round(performance.now() - started)}ms；分步 ${JSON.stringify(timings)}`);
      setTimeout(() => { server.close(); server.closeAllConnections(); (options.exit || process.exit)(0); }, 150);
      return { ok: true, closedDesktop: desktopIdentity };
    } catch (error) {
      stopping = confirmed || wasStopping;
      if (confirmed) exitFailure = error.message;
      await log(`退出未完成：${error.message}；耗时 ${Math.round(performance.now() - started)}ms；分步 ${JSON.stringify(timings)}${confirmed ? '；已暂停服务自动重启。' : ''}`);
      await publish(); throw error;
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
      if (action === 'retry' && runtimePreparation && !stopping) {
        resetRetryBudgets();
        runtimePreparation.announced = true;
        reply(200, await publish({ persist: false }));
        return;
      }
      if (action === 'prepareQuit') { reply(200, await prepareQuit()); return; }
      if (action === 'shutdownConfirmed') {
        if (confirmed !== true) throw new Error('请先确认退出全部服务。');
        reply(200, await shutdown({ closeDesktop: true, confirmed: true })); return;
      }
      const result = await serialized(async () => {
        if (action === 'openCodex') return openCodex();
        if (action === 'prepareSwitch') return prepareSwitch();
        if (action === 'switchToShared') return switchToShared(expectedDesktop, confirmed);
        if (action === 'retry') {
          stopping = false;
          exitFailure = '';
          resetRetryBudgets();
          return tick();
        }
        if (action === 'prepareQuit') return prepareQuit();
        if (action === 'shutdownConfirmed') {
          if (confirmed !== true) throw new Error('请先确认退出全部服务。');
          return shutdown({ closeDesktop: true, confirmed: true });
        }
        if (action === 'shutdown') return shutdown();
        if (action === 'shutdownAll') return shutdown({ closeDesktop: true, uninstall: uninstall === true });
        throw new Error('未知桌面操作。');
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
  const interval = setInterval(() => {
    // A file copy or checksum can outlast several polls. Keep reporting
    // preparation while the serialized tick still owns the operation.
    if (busy && runtimePreparation && !stopping) {
      runtimePreparation.announced = true;
      void publish().catch(() => {});
      return;
    }
    if (!busy && stopping && exitFailure) { void publish().catch(() => {}); return; }
    if (!busy && !stopping) void serialized(tick).catch(async error => {
      publicState = { ...publicState, state: 'paused', canWrite: false, reason: '无法读取系统状态，已暂停发送。', updatedAt: new Date().toISOString() };
      await persistState(publicState);
      await log(error.message);
    }).catch(() => {});
  }, options.pollMs || 5_000);
  server.once('close', () => clearInterval(interval));
  void serialized(async () => {
    try { await tick({ startupTrace: startup }); }
    catch (error) { await startup.finish('首轮检查失败', error); return; }
    await startup.finish(`首轮完成（relay=${components.relay.state}, runtime=${components.runtime.state}, bridge=${components.bridge.state}）`);
  });
  return { server, root, dataDir, whenIdle: () => busy || Promise.resolve() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  startHost({ root: args.root, dataDir: args['data-dir'], port: args.port, bridgePort: args['bridge-port'], wsUrl: args['ws-url'] })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
