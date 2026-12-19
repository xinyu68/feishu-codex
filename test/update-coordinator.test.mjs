import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UpdateCoordinator } from '../desktop/update-coordinator.mjs';

class FakeUpdater extends EventEmitter {
  async prepare(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-update-'));
    this.file = path.join(dir, 'fixture.exe');
    await fs.writeFile(this.file, '');
    t.after(async () => { await fs.unlink(this.file); await fs.rmdir(dir); });
  }
  installs = 0;
  async checkForUpdates() { this.emit('update-available', { version: '0.3.3' }); }
  async downloadUpdate() {
    this.emit('download-progress', { percent: 48.6 });
    this.emit('update-downloaded', { version: '0.3.3', downloadedFile: this.file });
  }
  spawn = (file, args, options) => {
    assert.equal(file, this.file);
    assert.equal(options.shell, false);
    assert.deepEqual(args, ['--updated', '--force-run']);
    this.installs++;
    const child = new EventEmitter();
    child.unref = () => { this.detached = true; };
    setImmediate(() => this.fail ? child.emit('error', Error('Windows refused launch')) : child.emit('spawn'));
    return child;
  };
}

test('downloads a new version but only installs after the safe-exit barrier', async t => {
  const updater = new FakeUpdater();
  await updater.prepare(t);
  let safeExit = false;
  const updates = new UpdateCoordinator({ updater, spawnInstaller: updater.spawn, beforeInstall: async () => { safeExit = true; return { ok: true }; } });
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowPrerelease, false);
  assert.equal((await updates.check()).phase, 'available');
  assert.deepEqual(await updates.download(), { phase: 'ready', version: '0.3.3', percent: 100 });
  assert.equal(updater.installs, 0);
  await updates.install();
  assert.equal(safeExit, true);
  assert.equal(updater.installs, 1);
  assert.equal(updater.detached, true);
});

test('cancelled or blocked shutdown never launches the installer', async t => {
  const updater = new FakeUpdater();
  await updater.prepare(t);
  let result = { cancelled: true };
  const updates = new UpdateCoordinator({ updater, spawnInstaller: updater.spawn, beforeInstall: async () => result });
  await updates.check();
  await updates.download();
  assert.deepEqual(await updates.install(), { cancelled: true });
  assert.equal(updates.getState().phase, 'ready');
  result = null;
  updates.beforeInstall = async () => { throw new Error('还有任务正在运行'); };
  await assert.rejects(updates.install(), /还有任务正在运行/);
  assert.equal(updater.installs, 0);
  assert.equal(updates.getState().phase, 'ready');
});

test('network check failures stay within the updater state', async () => {
  const updater = new FakeUpdater();
  updater.checkForUpdates = async () => { throw new Error('network offline'); };
  const updates = new UpdateCoordinator({ updater, beforeInstall: async () => ({ ok: true }) });
  assert.deepEqual(await updates.check(), { phase: 'error', error: 'network offline' });
  assert.equal(updater.installs, 0);
});

test('an older release without update metadata is current only at the same version', async () => {
  const updater = new FakeUpdater();
  updater.checkForUpdates = async () => { throw new Error('404 Cannot find latest.yml in GitHub release'); };
  const current = new UpdateCoordinator({ updater, currentVersion: '0.3.2', latestReleaseTag: async () => 'v0.3.2', beforeInstall: async () => ({ ok: true }) });
  assert.equal((await current.check()).phase, 'current');
  const missingNewer = new UpdateCoordinator({ updater, currentVersion: '0.3.2', latestReleaseTag: async () => 'v0.3.3', beforeInstall: async () => ({ ok: true }) });
  assert.equal((await missingNewer.check()).phase, 'error');
});

test('delayed installer launch failure resumes stopped services once and permits another attempt', async t => {
  const updater = new FakeUpdater();
  await updater.prepare(t);
  updater.fail = true;
  let resumed = 0;
  const updates = new UpdateCoordinator({ updater, spawnInstaller: updater.spawn,
    beforeInstall: async () => ({ ok: true }), onInstallFailure: () => { resumed++; } });
  await updates.check();
  await updates.download();
  const attempt = updates.install();
  await assert.rejects(updates.install(), /更新尚未下载完成/);
  await assert.rejects(attempt, /Windows refused launch/);
  assert.equal(resumed, 1);
  assert.equal(updates.getState().phase, 'ready');
  assert.equal(updater.detached, undefined);
  updater.fail = false;
  assert.deepEqual(await updates.install(), { ok: true });
  assert.equal(resumed, 1);
  assert.equal(updater.detached, true);
});
