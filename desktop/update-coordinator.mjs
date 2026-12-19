import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import path from 'node:path';

export class UpdateCoordinator {
  constructor({ updater, onChange = () => {}, beforeInstall, onInstallFailure, spawnInstaller = spawn, currentVersion, latestReleaseTag }) {
    this.updater = updater;
    this.onChange = onChange;
    this.beforeInstall = beforeInstall;
    this.onInstallFailure = onInstallFailure;
    this.spawnInstaller = spawnInstaller;
    this.currentVersion = currentVersion;
    this.latestReleaseTag = latestReleaseTag;
    this.state = { phase: 'idle' };
    this.pending = null;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.allowPrerelease = false;
    updater.on('update-available', info => this.set({ phase: 'available', version: info.version }));
    updater.on('update-not-available', () => this.set({ phase: 'current' }));
    updater.on('download-progress', progress => this.set({ ...this.state, phase: 'downloading', percent: Math.max(0, Math.min(100, Math.round(progress.percent ?? 0))) }));
    updater.on('update-downloaded', info => {
      // Only the updater's verified local download can supply the installer path.
      this.installer = info.downloadedFile;
      this.set({ phase: 'ready', version: info.version, percent: 100 });
    });
    updater.on('error', error => this.set({ phase: 'error', error: error.message || '更新失败，请稍后重试。' }));
  }

  getState() { return { ...this.state }; }
  set(next) { this.state = next; this.onChange(); }

  async check() {
    if (this.pending || ['downloading', 'ready', 'installing'].includes(this.state.phase)) return this.getState();
    this.set({ phase: 'checking' });
    try {
      this.pending = Promise.resolve().then(() => this.updater.checkForUpdates());
      await this.pending;
      if (this.state.phase === 'checking') this.set({ phase: 'current' });
      return this.getState();
    } catch (error) {
      if (/latest\.yml/i.test(error.message || '') && this.latestReleaseTag) {
        try {
          const tag = await this.latestReleaseTag();
          if (tag.replace(/^v/i, '') === this.currentVersion) {
            this.set({ phase: 'current' });
            return this.getState();
          }
        } catch { /* Keep the original update error. */ }
      }
      this.set({ phase: 'error', error: error.message || '检查更新失败。' });
      return this.getState();
    } finally { this.pending = null; }
  }

  async download() {
    if (this.state.phase !== 'available' || this.pending) throw new Error('当前没有可下载的新版本。');
    const version = this.state.version;
    this.set({ phase: 'downloading', version, percent: 0 });
    try {
      this.pending = Promise.resolve().then(() => this.updater.downloadUpdate());
      await this.pending;
      if (this.state.phase === 'downloading') this.set({ phase: 'ready', version, percent: 100 });
      return this.getState();
    } catch (error) {
      this.set({ phase: 'error', error: error.message || '下载更新失败。' });
      throw error;
    } finally { this.pending = null; }
  }

  async install() {
    if (this.state.phase !== 'ready' || this.pending) throw new Error('更新尚未下载完成。');
    const { version } = this.state;
    const ready = { phase: 'ready', version, percent: 100 };
    const file = this.installer;
    this.set({ ...ready, phase: 'installing' });
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.exe'
      || !await stat(file).then(info => info.isFile(), () => false)) {
      const error = '更新安装包不存在，请重新检查并下载。';
      this.set({ phase: 'error', error });
      throw new Error(error);
    }
    let servicesStopped = false;
    try {
      const result = await this.beforeInstall();
      if (result?.cancelled) { this.set(ready); return result; }
      if (result?.ok !== true) throw new Error('尚未确认安全退出，更新已取消。');
      servicesStopped = true;
      // This distribution is a per-user, full NSIS installer. quitAndInstall()
      // queues app.quit() even if Windows later rejects the process launch.
      const child = this.spawnInstaller(file, ['--updated', '--force-run'], { detached: true, stdio: 'ignore', shell: false });
      await once(child, 'spawn');
      child.unref();
      return { ok: true };
    } catch (error) {
      try { if (servicesStopped) await this.onInstallFailure?.(); }
      finally { this.set({ ...ready, error: error.message || '安装更新失败。' }); }
      throw error;
    }
  }
}
