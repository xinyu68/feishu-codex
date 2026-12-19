import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { startHost } from '../desktop/host.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('confirmed exit does not consult failing inspections or let a cleanup helper failure keep the host open', { timeout: 15_000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-exit-recovery-'));
  const root = path.join(directory, 'product'), dataDir = path.join(directory, 'data');
  const port = await freePort(), bridgePort = await freePort(), runtimePort = await freePort();
  const startedAt = new Date().toISOString();
  const own = { pid: process.pid, exe: process.execPath, startedAt };
  const components = ['relay', 'runtime', 'bridge'].map((name, i) => ({ name, pid: 1_000_000 + i,
    exe: process.execPath, startedAt,
    commandLine: name === 'runtime' ? 'app-server' : `"${path.join(root, 'build/server', name === 'bridge' ? 'server.js' : 'desktop-tools-relay.js')}"` }));
  await fs.mkdir(path.join(dataDir, 'desktop'), { recursive: true });
  await fs.mkdir(root);
  await fs.writeFile(path.join(dataDir, 'desktop/deployment.json'), JSON.stringify({ state: 'active', productRoot: root }));
  for (const component of components) await fs.writeFile(path.join(dataDir, 'desktop', component.name + '-identity.json'), JSON.stringify(component));
  let inspections = 0, failNext = false, host, exits = 0;
  try {
    host = await startHost({ root, dataDir, codexHome: path.join(directory, 'codex'), port, bridgePort,
      prepareRuntime: async sourcePath => ({ exe: sourcePath, sourcePath }),
      wsUrl: `ws://127.0.0.1:${runtimePort}`, pollMs: 60_000,
      exit: () => { exits++; },
      inspector: async () => {
        inspections++;
        if (failNext) { failNext = false; throw Error('Windows inspection fixture timeout'); }
        return { processes: [own, ...components], connections: [], desktopRoots: [], unknownDesktop: false, nativeCodexPath: process.execPath };
      }, runtimeProbe: async () => ({ ready: false }) });
    const control = JSON.parse(await fs.readFile(path.join(dataDir, 'desktop/host-control.json'), 'utf8'));
    const request = action => fetch(`http://127.0.0.1:${port}/control`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': control.token }, body: JSON.stringify({ action, confirmed: true }) });
    // Wait until the initial tick has finished before introducing a failure.
    await delay(120);
    failNext = true;
    const count = inspections;
    assert.equal((await request('prepareQuit')).status, 200);
    const result = await request('shutdownConfirmed');
    assert.equal(result.status, 200);
    assert.equal((await result.json()).ok, true);
    await delay(250);
    assert.equal(inspections, count, 'confirmed exit must not depend on another topology check');
    assert.equal(exits, 1);
  } finally {
    if (host) { await new Promise(resolve => { host.server.close(resolve); host.server.closeAllConnections(); }); }
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('feishu-exit-recovery-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});

test('a cold start retires old process records immediately but backs off after a new child exits', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-cold-start-'));
  const dataDir = path.join(root, 'data'), directory = path.join(dataDir, 'desktop');
  const port = await freePort(), bridgePort = await freePort(), runtimePort = await freePort();
  const names = ['relay', 'runtime', 'bridge'];
  const startedAt = new Date().toISOString();
  const processes = [
    { pid: process.pid, exe: process.execPath, startedAt },
    { pid: 910000, exe: path.join(root, 'unrelated.exe'), startedAt },
  ];
  let host;
  t.after(async () => {
    if (host) {
      await new Promise(resolve => { host.server.close(resolve); host.server.closeAllConnections(); });
      await host.whenIdle();
    }
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('feishu-cold-start-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'deployment.json'), JSON.stringify({ state: 'active', productRoot: root }));
  for (const [i, name] of names.entries()) {
    await fs.writeFile(path.join(directory, name + '-identity.json'), JSON.stringify({
      pid: 910000 + i, exe: process.execPath, startedAt: '2020-01-01T00:00:00.000Z',
    }));
  }
  const children = [];
  host = await startHost({ root, dataDir, codexHome: path.join(root, 'codex'), port, bridgePort, pollMs: 60_000,
    wsUrl: 'ws://127.0.0.1:' + runtimePort,
    prepareRuntime: async () => ({ exe: process.execPath }),
    inspector: async () => ({ processes: [...processes], desktopRoots: [], connections: [], unknownDesktop: false }),
    spawnProcess(exe, args) {
      const pid = 920000 + children.length;
      const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
      children.push(child);
      processes.push({ pid, parentPid: process.pid, exe, startedAt, commandLine: '"' + args[0] + '"' });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  await host.whenIdle();
  const url = 'http://127.0.0.1:' + port;
  const first = await (await fetch(url + '/status')).json();
  assert.deepEqual(names.map(n => first[n].state), ['starting', 'starting', 'starting']);
  assert.deepEqual(names.map(n => first[n].failures), [0, 0, 0]);
  assert.equal(children.length, 3);

  // Drop only the newly created processes from the next Windows inspection.
  for (const child of children) child.exitCode = 1;
  processes.splice(2);
  const control = JSON.parse(await fs.readFile(path.join(directory, 'host-control.json'), 'utf8'));
  const retry = async () => (await fetch(url + '/control', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Token': control.token }, body: '{"action":"retry"}',
  })).json();
  const next = await retry();
  assert.deepEqual(names.map(n => next[n].state), ['backoff', 'backoff', 'backoff']);
  assert.deepEqual(names.map(n => next[n].failures), [1, 1, 1]);
  assert.equal(children.length, 3);
  const restarted = await retry();
  assert.deepEqual(names.map(n => restarted[n].state), ['starting', 'starting', 'starting']);
  assert.equal(children.length, 6);
});
