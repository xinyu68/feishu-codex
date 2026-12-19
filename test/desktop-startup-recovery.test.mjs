import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HostConnection } from '../desktop/host-connection.mjs';
import { LaunchCoordinator, LaunchPreferences } from '../desktop/launch-coordinator.mjs';
import { UpdateCoordinator } from '../desktop/update-coordinator.mjs';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';

test('a running but unresponsive host times out and a later response recovers', async () => {
  let now = 0, responsive = false;
  const host = new HostConnection({ start: async () => {},
    readStatus: async () => { if (!responsive) throw Error('unreachable'); return { status: { state: 'ready' } }; },
    taskState: async () => 'running', retry: async () => {}, now: () => now });
  assert.equal((await host.poll()).state, 'starting');
  now = 91_000;
  assert.equal((await host.poll()).state, 'error');
  responsive = true;
  assert.equal((await host.poll()).state, 'ready');
});

test('retry after timeout attempts startup again without duplicate retry requests', async () => {
  let now = 0, starts = 0, retries = 0, responsive = false;
  const host = new HostConnection({ start: async () => { starts++; },
    readStatus: async () => { if (!responsive) throw Error('offline'); return { status: { state: 'paused' } }; },
    taskState: async () => 'running', retry: async () => { retries++; return { state: 'ready' }; }, now: () => now });
  await host.poll(); now = 91_000; await host.poll();
  host.requestRetry(); host.requestRetry(); responsive = true;
  assert.equal((await host.poll()).state, 'ready');
  assert.equal(starts, 2); assert.equal(retries, 1);
});

test('unreadable and damaged preferences permit startup and warn until saved', async () => {
  for (const error of [new SyntaxError('invalid JSON'), Object.assign(Error('denied'), { code: 'EACCES' })]) {
    const preferences = new LaunchPreferences({ read: async () => { throw error; }, write: async () => {} });
    assert.equal((await preferences.load()).closeWindowAction, 'tray');
    assert.ok(preferences.loadError);
    await preferences.set({ openCodexOnLaunch: false, closeWindowAction: 'quit' });
    assert.equal(preferences.loadError, '');
  }
});

test('premature manual open preserves the pending automatic launch', async () => {
  let calls = 0;
  const launch = new LaunchCoordinator({ openCodex: async () => { calls++; } });
  launch.start({ openCodexOnLaunch: true });
  launch.update({ state: 'starting', hostConnecting: true });
  await assert.rejects(launch.openCodex(), /尚未准备好/);
  launch.update({ state: 'ready', desktop: { mode: 'closed' }, canWrite: true });
  await launch.inFlight;
  assert.equal(calls, 1);
});

test('a missing installer fails before the host is shut down and allows redownloading', async () => {
  const updater = new EventEmitter();
  const updates = new UpdateCoordinator({ updater, beforeInstall: async () => assert.fail('must not stop services') });
  updater.emit('update-downloaded', { version: 'next' });
  await assert.rejects(updates.install(), /安装包不存在/);
  assert.equal(updates.getState().phase, 'error');
});

const source = await fs.readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
function quitFixture({ busy = false, force = false, cleanupFails = false } = {}) {
  const calls = [], statuses = [];
  const context = {
    path, dataDir: 'fixture', productRoot: 'fixture', quitting: false, forceExitFailed: false, quitPromise: null, window: {},
    process: { env: {} }, lastStatus: { state: 'ready', canWrite: true }, quitProgress: '',
    preferences: {}, updates: null, publishStatus() { statuses.push(context.currentStatus()); }, showWindow() {},
    migration: { refresh: async () => ({}) }, migrationActive: () => false,
    launch: { cancelPending() {}, inFlight: null, getState: () => ({}) },
    hostConnection: { requestedAt: 0, reset() { calls.push('reset'); } },
    readJson: async () => ({ state: 'active', productRoot: 'fixture' }), samePath: () => true,
    ownedHostPresence: async () => ({ host: 'alive', children: 'alive' }),
    control: async action => { calls.push(action); if (busy) throw Error('任务正在运行'); },
    dialog: { showMessageBox: async (_window, options) => {
      calls.push(options.title);
      return { response: options.title === '暂时不能安全退出' ? (force ? 1 : 0) : 0 };
    } },
    forceQuitOwnedServices: async () => { calls.push('force'); if (cleanupFails) throw Error('cleanup timeout'); return { success: true }; },
    fs: { appendFile: async () => {} }, app: { getVersion: () => 'test', quit: () => calls.push('quit'), exit: () => calls.push('exit') },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function currentStatus()'), source.indexOf('function publishStatus()')), context);
  vm.runInContext(source.slice(source.indexOf('async function forceQuit()'), source.indexOf('async function migrate()')), context);
  return { calls, context, statuses };
}

test('normal idle quit uses safe shutdown and never forces services', async () => {
  const { calls, context } = quitFixture();
  assert.equal((await context.performQuit()).ok, true);
  assert.deepEqual(calls, ['shutdown', 'quit']);
});

test('busy tasks stay running unless force exit is explicitly confirmed', async () => {
  const retained = quitFixture({ busy: true });
  await assert.rejects(retained.context.performQuit(), /任务正在运行/);
  assert.equal(retained.calls.includes('force'), false);
  assert.equal(retained.calls.includes('quit'), false);
  const forced = quitFixture({ busy: true, force: true });
  assert.equal((await forced.context.performQuit()).ok, true);
  assert.equal(forced.calls.includes('force'), true);
  assert.equal(forced.calls.includes('exit'), true);
});

test('failed force cleanup preserves the window and reports failure', async () => {
  const { calls, context } = quitFixture({ busy: true, force: true, cleanupFails: true });
  await assert.rejects(context.performQuit(), /部分后台服务未能退出/);
  assert.equal(context.quitting, false);
  assert.equal(context.forceExitFailed, true);
  assert.equal(context.currentStatus().state, 'error');
  assert.equal(calls.includes('exit'), false);
  assert.equal(calls.includes('退出未完成'), true);
});

test('updates never offer a force-quit fallback for busy tasks', async () => {
  const { calls, context } = quitFixture({ busy: true, force: true });
  await assert.rejects(context.performQuit({ forUpdate: true }), /任务正在运行/);
  assert.deepEqual(calls, ['shutdown']);
  assert.equal(context.currentStatus().state, 'ready');
});

test('a malformed preference value warns, while a fresh install or compatible legacy file stays quiet', async () => {
  let stored = null;
  const preferences = new LaunchPreferences({ read: async () => stored, write: async () => {} });
  await preferences.load();
  assert.equal(preferences.loadError, '');
  stored = { openCodexOnLaunch: false };
  assert.equal((await preferences.load()).openCodexOnLaunch, false);
  assert.equal(preferences.loadError, '');
  stored = { openCodexOnLaunch: 'not a boolean' };
  assert.deepEqual(await preferences.load(), { openCodexOnLaunch: true, closeWindowAction: 'tray' });
  assert.match(preferences.loadError, /默认设置/);
  await preferences.set({ openCodexOnLaunch: false });
  assert.equal(preferences.loadError, '');
});

test('first offline retry starts a stopped host even before the next task check', async () => {
  let online = false, starts = 0;
  const host = new HostConnection({
    start: async () => { starts++; online = true; },
    readStatus: async () => {
      if (!online) throw Error('offline');
      return { status: { state: 'ready', runtime: { state: 'ready' }, bridge: { state: 'ready' }, relay: { state: 'ready' } } };
    },
    taskState: async () => 'stopped', retry: () => assert.fail('already healthy'),
  });
  await host.poll();
  online = false;
  host.requestRetry();
  host.requestRetry();
  assert.equal((await host.poll()).state, 'ready');
  assert.equal(starts, 2);
  host.requestRetry();
  await host.poll();
  assert.equal(starts, 2);
});

test('the unresponsive deadline is independent of the scheduled task inspection interval', async () => {
  let now = 0;
  const host = new HostConnection({ now: () => now, start: async () => {}, taskState: async () => 'running',
    readStatus: async () => { throw Error('offline'); } });
  await host.poll();
  now = 89_000;
  assert.equal((await host.poll()).state, 'starting');
  now = 90_000;
  assert.equal((await host.poll()).state, 'error');
});

function pollingFixture(hostConnection) {
  const ctx = {
    hostConnection, path, dataDir: 'fixture', productRoot: 'fixture', updates: undefined,
    quitting: false, forceExitFailed: false, quitPromise: null, pollBusy: false, lastStatus: {},
    window: { webContents: { getURL: () => 'management' } }, bootstrapUrl: 'bootstrap',
    migration: { refresh: async () => null }, migrationActive: () => false,
    readJson: async () => ({ state: 'active', productRoot: 'fixture' }), samePath: () => true,
    launch: { update() {} }, publishStatus() {}, currentStatus: () => ctx.lastStatus,
  };
  vm.runInNewContext(source.slice(source.indexOf('function startupPaused()'), source.indexOf('function quitAll()')), ctx);
  return ctx;
}

test('a late poll cannot override a failed forced exit and an explicit retry restarts the host', async () => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  let starts = 0;
  const host = new HostConnection({ start: async () => { starts++; }, readStatus: async () => {
    started.resolve();
    return reply.promise;
  }, retry: async () => ({ state: 'ready' }) });
  const ctx = pollingFixture(host);
  const previous = ctx.poll();
  await started.promise;
  ctx.forceExitFailed = true;
  ctx.lastStatus = { state: 'error', reason: '退出未完成' };
  reply.resolve({ status: { state: 'ready' } });
  await previous;
  await ctx.poll();
  assert.equal(ctx.lastStatus.reason, '退出未完成');
  assert.equal(starts, 1);
  await ctx.retryConnection();
  assert.equal(ctx.lastStatus.state, 'ready');
  assert.equal(starts, 2);
});

test('an unreadable deployment during retry clears pending so retry remains available', async () => {
  const host = new HostConnection({});
  const ctx = pollingFixture(host);
  ctx.readJson = async () => { throw Error('invalid deployment'); };
  await ctx.retryConnection();
  assert.equal(ctx.lastStatus.state, 'error');
  assert.equal(host.retryPending, false);
});

test('shared desktop quit shows progress through shutdown and restores the previous status on cancel', async () => {
  for (const cancel of [true, false]) {
    const { context, statuses, calls } = quitFixture();
    context.lastStatus.desktop = { mode: 'shared' };
    context.control = async action => {
      calls.push(action);
      if (action === 'shutdown') throw Object.assign(Error('shared'), { code: 'SHARED_CODEX_RUNNING' });
    };
    context.dialog.showMessageBox = async () => ({ response: cancel ? 1 : 0 });
    const result = await context.performQuit();
    assert.equal(result.ok, !cancel);
    assert.deepEqual(calls, cancel ? ['shutdown'] : ['shutdown', 'shutdownAll', 'quit']);
    assert.equal(statuses[0].state, 'stopping');
    assert.equal(statuses[0].canWrite, false);
    assert.equal(statuses[0].reason, '正在准备退出…');
    if (!cancel) assert.equal(statuses.at(-1).reason, '正在关闭后台服务…');
    assert.equal(statuses.at(-1).state, cancel ? 'ready' : 'stopping');
    assert.equal(statuses.at(-1).canWrite, cancel);
  }
});
