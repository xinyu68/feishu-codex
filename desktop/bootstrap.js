const api = window.feishuCodex;
const element = id => document.getElementById(id);
const actions = { fresh: 'setupFresh', restore: 'restoreExisting', retry: 'retry', switch: 'switchToShared', openCodex: 'openCodex' };
const labels = {
  ready: '已就绪', preparing: '准备运行文件', starting: '启动中', stopped: '尚未启动',
  unhealthy: '暂未就绪', blocked: '需要处理', backoff: '等待重试',
};
const migrationSteps = ['starting', 'waiting_for_elevation', 'waiting_for_codex', 'running', 'migrating'];

let current = { state: 'starting' };
let pending = '';
let actionError = '';
let logError = '';
let revision = 0;

// Draw the curves once. Only the highlights move while a connection is pending.
function drawSignal() {
  const strands = element('strands');
  for (let i = 0; i <= 28; i++) {
    const t = i / 28;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const bend = 30 * Math.sin(Math.PI * t);
    line.setAttribute('d', `M-10 ${48 + 182*t}
      C172 ${42 + 56*t + bend} 244 ${326 - 172*t} 430 ${237 - 120*t}
      C562 ${174 - 83*t} 604 180 720 180
      C860 180 896 ${264 - 146*t} 1032 ${218 - 106*t}
      S1264 ${56 + 246*t - bend} 1450 ${130 + 166*t}`);
    strands.append(line);
    if (i === 7 || i === 20) {
      const pulse = line.cloneNode();
      pulse.classList.add('pulse');
      pulse.setAttribute('pathLength', '1000');
      strands.append(pulse);
    }
  }
}

function startupView(state) {
  const { reason, migration, runtime, bridge, desktop, launch, codexUpdate } = state;
  if (state.state === 'setup') {
    if (migrationSteps.includes(migration?.status)) return { message: migration.message || reason, busy: true };
    const fresh = state.setupMode === 'fresh';
    const restore = ['restore', 'blocked'].includes(state.setupMode);
    if (pending === 'fresh' || pending === 'restore' || (state.setupInstalling && !actionError) || (!fresh && !restore)) {
      return { message: restore ? '正在恢复本机连接…' : '正在准备本机服务…', busy: true };
    }
    if (actionError) return { title: fresh ? '首次设置未完成' : '未能恢复本机连接', action: fresh ? 'fresh' : 'restore' };
    return fresh
      ? { title: '欢迎使用 Feishu Codex', message: reason || '先启动本机服务，下一步填写飞书应用凭证。', action: 'fresh' }
      : { title: '恢复本机连接', message: reason || '已找到之前的配置，恢复后即可继续使用。', action: 'restore' };
  }
  if (state.state === 'stopping') return { message: reason || '正在关闭后台服务…', busy: true };
  if (pending === 'retry' || (state.retryPending && state.state !== 'error')) return { message: '正在重新连接本机服务…', busy: true };
  if (state.state === 'error') return { title: state.exitFailed ? '退出未完成' : '启动遇到问题', message: reason || '本机服务暂时无法连接。', action: 'retry' };
  if (runtime?.state === 'preparing') {
    const autoOpen = desktop?.mode === 'closed' && launch?.state === 'opening';
    return { message: (autoOpen && launch.message) || reason || '正在准备 Codex 运行文件…', busy: true };
  }
  if (codexUpdate) {
    return codexUpdate.state === 'expired'
      ? { title: '更新后未能恢复连接', message: codexUpdate.message, action: 'retry' }
      : { message: codexUpdate.message, busy: true };
  }
  if (['confirming', 'switching'].includes(launch?.state)) {
    return { title: '正在连接飞书', message: launch.message, desktop: true, busy: true };
  }
  if (pending === 'switch') return { message: '正在检查 Codex 连接…', busy: true };
  if (pending === 'openCodex') return { message: '正在打开 Codex…', busy: true };
  if (state.state === 'starting') return { message: reason || '正在连接本机服务…', busy: true };
  if (desktop?.mode === 'independent') {
    return {
      title: 'Codex 已打开，但尚未连接飞书', desktop: true, action: 'switch',
      message: '连接后会重新打开 Codex，正在运行的任务将中断。请先保存工作。',
    };
  }
  if (launch?.state === 'error') {
    const canOpen = desktop?.mode === 'closed' || desktop?.mode === 'shared' || (state.canWrite && runtime?.state === 'ready' && bridge?.state === 'ready');
    return canOpen
      ? { title: '未能打开 Codex', message: launch.message, action: 'openCodex', desktop: true }
      : { title: '暂时无法连接', message: reason || launch.message, action: 'retry' };
  }
  if (state.state === 'paused') {
    const services = [runtime, bridge, state.relay].filter(Boolean);
    const starting = desktop?.mode !== 'unknown' && !actionError
      && services.some(s => ['starting', 'stopped'].includes(s.state))
      && services.every(s => ['ready', 'starting', 'stopped'].includes(s.state));
    if (!starting) return { title: '连接已暂停', message: reason || '请检查本机服务后重试。', action: 'retry' };
    return { message: runtime?.state === 'ready' ? '正在启动本机消息服务…' : '正在启动 Codex 服务…', busy: true };
  }
  return { message: '正在打开管理页面…', busy: true };
}

function showText(id, text = '') {
  const node = element(id);
  if (node.textContent !== text) node.textContent = text;
}

function render() {
  const view = startupView(current);
  const title = view.title || 'Feishu Codex';
  showText('title', title);
  element('title').classList.toggle('brand', !view.title);
  for (const id of ['description', 'desktopDescription']) {
    const visible = (id === 'desktopDescription') === Boolean(view.desktop);
    element(id).hidden = !visible;
    showText(id, visible ? view.message : '');
  }
  element('progress').hidden = !view.busy;
  const setupFailed = current.state === 'setup' && current.migration?.status === 'failed' && !view.busy;
  const error = actionError || (setupFailed && (current.migration.message || '上次设置未完成，请查看日志后重试。'));
  showText('error', [error !== view.message && error, logError].filter(Boolean).join('\n'));
  showText('freshLabel', actionError ? '重试设置' : '开始设置');
  showText('warning', current.preferencesWarning);
  for (const id of Object.keys(actions)) {
    element(id).hidden = id !== view.action;
    element(id).disabled = Boolean(pending);
  }
  showText('version', current.shellVersion ? 'v' + current.shellVersion : '');
  const names = ['runtime', 'bridge', 'relay'];
  element('details').hidden = !names.some(name => current[name]);
  if (element('details').hidden && element('services').matches(':popover-open')) element('services').hidePopover();
  for (const name of names) {
    const status = current[name]?.state;
    element(name + 'Label').parentElement.hidden = !current[name];
    element(name + 'Label').dataset.state = status || '';
    showText(name + 'Label', labels[status] || '等待连接');
  }
}

function updateStatus(state) {
  if (state.state !== current.state || state.setupMode !== current.setupMode) {
    actionError = '';
    logError = '';
  }
  if (state.actionError) actionError = state.actionError;
  current = state;
  render();
}

function errorText(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

async function readStatus() {
  const requested = ++revision;
  try {
    const state = await api.getStatus();
    if (requested === revision) updateStatus(state);
  } catch (error) {
    if (requested === revision) updateStatus({ state: 'error', reason: errorText(error) });
  }
}

for (const [id, method] of Object.entries(actions)) {
  const button = element(id);
  button.addEventListener('click', async () => {
    if (pending || button.hidden || button.disabled) return;
    pending = id;
    actionError = '';
    logError = '';
    render();
    try {
      const result = await api[method]();
      if (!result?.cancelled && (result?.error || result?.ok === false)) throw new Error(result.error || result.message || '操作未完成');
      await readStatus();
    } catch (error) {
      actionError = errorText(error);
    } finally {
      pending = '';
      render();
    }
  });
}

element('logs').addEventListener('click', async () => {
  try {
    await api.openLogs();
    logError = '';
  } catch (error) {
    logError = '无法打开日志目录。' + errorText(error);
  }
  render();
});

drawSignal();
api.onStatus(state => { revision++; updateStatus(state); });
void readStatus();
