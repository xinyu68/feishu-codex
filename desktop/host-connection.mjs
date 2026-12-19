// The scheduled task runs for the lifetime of the host, including the interval
// before the new host can replace last run's control file and answer /status.
export class HostConnection {
  constructor({ start, readStatus, taskState, retry, now = Date.now }) {
    Object.assign(this, { start, readStatus, taskState, retry, now });
    this.reset();
  }

  reset() {
    this.requestedAt = null;
    this.lastContactAt = null;
    this.nextTaskCheck = 0;
    this.task = 'unknown';
    this.failure = '';
    this.retryPending = false;
  }

  requestRetry() {
    if (this.retryPending) return;
    if (this.failure) this.reset();
    this.retryPending = true;
  }

  // Called by the shell's serialized status poll. Even after a failed launch
  // we keep probing: Windows can restart the task without a user click.
  async poll() {
    if (this.requestedAt === null) {
      this.requestedAt = this.now();
      try { await this.start(); }
      catch (error) { this.failure = error.message; }
    }
    let connection;
    try { connection = await this.readStatus(); }
    catch {
      // A retry can arrive before the next scheduled-task check detects the outage.
      if (this.retryPending && this.lastContactAt !== null) {
        this.reset();
        this.retryPending = true;
        return this.poll();
      }
      return this.disconnected();
    }
    this.lastContactAt = this.now();
    this.nextTaskCheck = 0;
    this.task = 'running';
    this.failure = '';
    if (!this.retryPending) return connection.status;
    try {
      if (connection.status.state === 'ready'
        && ['runtime', 'relay', 'bridge'].every(name => connection.status[name]?.state === 'ready')) return connection.status;
      return await this.retry(connection);
    } catch (error) {
      return { ...connection.status, actionError: error.message };
    } finally { this.retryPending = false; }
  }

  async disconnected() {
    const now = this.now();
    const elapsed = now - (this.lastContactAt ?? this.requestedAt);
    if (!this.failure && elapsed >= 90_000) this.failure = '本机服务长时间未响应，可重试连接或查看日志。';
    if (!this.failure && elapsed >= 15_000 && now >= this.nextTaskCheck) {
      this.nextTaskCheck = now + 10_000;
      this.task = await this.taskState().catch(() => 'unknown');
      if (this.task === 'stopped') this.failure = '本机服务已停止，可点击“重试连接”。';
    }
    if (this.failure) {
      this.retryPending = false;
      return { state: 'error', canWrite: false, reason: this.failure };
    }
    return { state: 'starting', hostConnecting: true, canWrite: false, reason: '正在连接本机服务…' };
  }
}
