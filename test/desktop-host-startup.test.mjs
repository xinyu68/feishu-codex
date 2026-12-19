import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startHost } from '../desktop/host.mjs';

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-host-startup-'));
  const directory = path.join(dataDir, 'desktop'), root = path.join(dataDir, 'product');
  t.after(async () => {
    const target = await fs.realpath(dataDir);
    assert.equal(path.dirname(target), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('feishu-host-startup-'));
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'deployment.json'), JSON.stringify({ state: 'active', productRoot: root }));
  const options = { root, dataDir, codexHome: path.join(dataDir, 'codex'), port: 20101, bridgePort: 20102, wsUrl: 'ws://127.0.0.1:20103' };
  return { options, directory, log: () => fs.readFile(path.join(directory, 'host.log'), 'utf8') };
}

test('host records its failure stage without echoing invalid configuration', async t => {
  const fx = await fixture(t);
  await fs.writeFile(path.join(fx.options.dataDir, 'runtime.json'), 'credential-fixture-secret');
  await assert.rejects(startHost(fx.options), SyntaxError);
  const line = await fx.log();
  assert.match(line, /启动失败（JSON 格式错误）；阶段 configuration/);
  assert.doesNotMatch(line, /credential-fixture-secret/);
});

for (const acquisitionMs of [100, 900]) test(`host first poll after a ${acquisitionMs} ms Windows inspection`, async t => {
  const fx = await fixture(t);
  let clock = 0, inspections = 0, poll;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', callback => { poll = callback; });
  t.mock.method(http.Server.prototype, 'listen', function (_port, _address, ready) { queueMicrotask(ready); return this; });
  const own = { pid: process.pid, exe: process.execPath, startedAt: new Date().toISOString() };
  const host = await startHost({ ...fx.options,
    inspector: async () => {
      const first = ++inspections === 1;
      if (first) clock += acquisitionMs;
      // The second inspection must respect a foreign listener that appeared meanwhile.
      const connections = first ? [] : [{ pid: 90001, state: 'Listen', localPort: fx.options.bridgePort, localAddress: '127.0.0.1' }];
      return { processes: [own], connections, desktopRoots: [], unknownDesktop: false, nativeCodexPath: process.execPath };
    },
    prepareRuntime: async exe => ({ exe }),
    spawnProcess: () => { throw Error('simulated unavailable executable'); },
  });
  await host.whenIdle();
  const fresh = acquisitionMs === 100;
  assert.equal(inspections, fresh ? 1 : 2);
  const state = () => fs.readFile(path.join(fx.directory, 'host-state.json'), 'utf8').then(JSON.parse);
  assert.equal((await state()).bridge.state, fresh ? 'backoff' : 'blocked');
  poll();
  await host.whenIdle();
  assert.equal(inspections, fresh ? 2 : 3);
  assert.equal((await state()).bridge.state, 'blocked');
  const lines = (await fx.log()).split('\n').filter(line => line.includes('桌面后台启动计时'));
  assert.equal(lines.length, 1);
  const timings = JSON.parse(lines[0].split('分步(ms) ')[1]);
  assert.equal(timings.windowsInspection, acquisitionMs);
  for (const stage of ['configuration', 'bundledSkill', 'controlListener', fresh ? 'reusedInspection' : 'tickInspection',
    'relay', 'runtimePreparation', 'runtime', 'bridge']) assert.equal(typeof timings[stage], 'number', stage);
  const { token } = JSON.parse(await fs.readFile(path.join(fx.directory, 'host-control.json'), 'utf8'));
  assert.ok(!lines[0].includes(token));
});

test('startup replaces a pre-reboot runtime record when a protected service holds the old PID', async t => {
  const fx = await fixture(t);
  const record = path.join(fx.directory, 'runtime-identity.json');
  const executable = 'C:\\runtime\\codex.exe';
  const old = { pid: 4960, exe: executable, startedAt: '2026-11-29T10:00:18.0000000Z' };
  await fs.writeFile(record, JSON.stringify(old));
  const foreign = { pid: old.pid, name: 'wetype_service.exe', exe: '', commandLine: '', startedAt: '2026-12-02T01:24:15.0000000Z' };
  const own = { pid: process.pid, exe: process.execPath, startedAt: new Date().toISOString() };
  const processes = [own, foreign], connections = [];
  let clock = Date.now(), poll, launches = 0;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', callback => { poll = callback; });
  t.mock.method(http.Server.prototype, 'listen', function (_port, _address, ready) { queueMicrotask(ready); return this; });
  const host = await startHost({ ...fx.options,
    inspector: async () => ({ processes, connections, desktopRoots: [], unknownDesktop: false, nativeCodexPath: executable }),
    prepareRuntime: async exe => ({ exe }),
    runtimeProbe: async () => ({ ready: true }),
    spawnProcess: (exe, args) => {
      if (exe !== executable) throw Error('Other fixture services are offline');
      assert.equal(args[0], 'app-server');
      launches++;
      const processId = 85000;
      processes.push({ pid: processId, parentPid: process.pid, exe, startedAt: '2026-12-02T01:26:59.0000000Z' });
      connections.push({ pid: processId, localAddress: '127.0.0.1', localPort: 20103, state: 'Listen' });
      const child = Object.assign(new EventEmitter(), { pid: processId, exitCode: null, signalCode: null });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  await host.whenIdle();
  assert.equal(launches, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(record, 'utf8')), {
    pid: 85000, exe: executable, startedAt: '2026-12-02T01:26:59.0000000Z',
  });
  for (let i = 0; i < 2; i++) { clock += 5000; poll(); await host.whenIdle(); }
  const state = JSON.parse(await fs.readFile(path.join(fx.directory, 'host-state.json'), 'utf8'));
  assert.equal(state.runtime.state, 'ready');
  assert.equal(launches, 1);
  assert.equal(JSON.parse(await fs.readFile(record, 'utf8')).pid, 85000);
});
