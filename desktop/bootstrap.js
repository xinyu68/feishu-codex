const api = window.feishuCodex;
const element = id => document.getElementById(id);
let currentState = { state: 'starting' };
let retryInFlight = false;
let retryError = '';

function updateStatus(state) {
  currentState = state;
  if (state.actionError || state.retryPending || ['ready', 'starting', 'setup'].includes(state.state)) {
    retryError = state.actionError || '';
  }
  render(state);
}

function render(state) {
  const preparingRuntime = state.runtime?.state === 'preparing';
  const services = [state.runtime, state.bridge, state.relay].filter(Boolean);
  const startingServices = state.state === 'paused' && !state.codexUpdate && !retryError && !['independent', 'unknown'].includes(state.desktop?.mode)
    && state.launch?.state !== 'error' && services.some(service => ['starting', 'stopped'].includes(service.state))
    && services.every(service => ['ready', 'starting', 'stopped'].includes(service.state));
  const connecting = state.state === 'starting' || startingServices || state.retryPending || retryInFlight;
  const migration = state.migration;
  const active = ['starting', 'waiting_for_elevation', 'waiting_for_codex', 'running', 'migrating'].includes(migration?.status);
  const blocked = state.state === 'setup' && ['blocked', 'restore'].includes(state.setupMode);
  const fresh = state.state === 'setup' && state.setupMode === 'fresh';
  element('title').textContent = blocked ? '发现已有本机数据' : fresh ? '开始连接飞书' : state.state === 'setup' ? '正在准备本机服务' : connecting ? '正在连接工作空间' : state.state === 'error' ? '连接需要一点帮助' : '连接你的工作空间';
  element('description').textContent = (preparingRuntime && state.launch?.state === 'opening' && state.launch.message)
    || (connecting && (state.state === 'starting' && state.reason || '正在连接本机服务…'))
    || state.reason || '服务已经就绪，正在打开工作台…';
  element('fresh').hidden = !fresh;
  element('fresh').disabled = Boolean(state.setupInstalling || active);
  element('fresh').textContent = state.setupInstalling ? '正在设置…' : '开始设置';
  element('restore').hidden = !blocked;
  element('restore').disabled = Boolean(state.setupInstalling || active);
  element('restore').textContent = state.setupInstalling ? '正在恢复…' : '恢复连接';
  element('retry').hidden = connecting || preparingRuntime || !['error', 'paused'].includes(state.state);
  for (const name of ['runtime', 'bridge']) {
    const status = state[name]?.state;
    element(`${name}Dot`).className = `dot ${status === 'ready' ? 'ready' : status === 'blocked' || status === 'unhealthy' ? 'error' : ''}`;
    element(`${name}Label`).textContent = ({ ready: '已连接', preparing: '准备运行文件', starting: '启动中', unhealthy: '暂未就绪', blocked: '需要处理', backoff: '等待重试' })[status] || (state.state === 'setup' ? (blocked ? '等待处理' : '设置后连接') : '等待连接');
  }
  element('error').textContent = retryError || (migration?.status === 'failed' ? '详细原因已保存在本机日志。可点击“查看日志”。' : '');
  const switching = state.launch?.state === 'switching' || state.launch?.state === 'confirming';
  const independent = state.desktop?.mode === 'independent';
  const opening = state.launch?.state === 'opening';
  const launchError = state.launch?.state === 'error';
  const showLaunch = state.state !== 'setup' && !preparingRuntime && !connecting && (switching || independent || opening || launchError);
  const canOpenDesktop = state.desktop?.mode === 'shared' || (state.canWrite === true && state.runtime?.state === 'ready' && state.bridge?.state === 'ready');
  element('desktopGuidance').hidden = !showLaunch;
  element('desktopTitle').textContent = switching ? '正在连接飞书' : independent ? 'Codex 已打开，但尚未连接飞书' : opening ? '正在打开 Codex' : 'Codex 尚未打开';
  element('desktopDescription').textContent = switching ? state.launch.message : independent ? (launchError ? state.launch.message : '飞书发送已暂停。连接会重启 Codex；若有正在运行的任务，将会停止。') : state.launch?.message || '可以重试打开 Codex；如果飞书已连接，也可以先在飞书继续使用。';
  element('switch').hidden = !showLaunch || !independent || switching;
  element('openCodex').hidden = !showLaunch || !launchError || independent;
  element('openCodex').textContent = canOpenDesktop ? '重试打开 Codex' : '重试连接';
  element('openCodex').dataset.action = canOpenDesktop ? 'openCodex' : 'retry';
  if (!element('openCodex').hidden) element('retry').hidden = true;
}
for (const [id, action] of [['retry', 'retry'], ['logs', 'openLogs'], ['fresh', 'setupFresh'], ['restore', 'restoreExisting'], ['switch', 'switchToShared'], ['openCodex', 'openCodex']]) element(id).addEventListener('click', async () => {
  const button = element(id);
  const method = id === 'openCodex' ? button.dataset.action || action : action;
  if (button.hidden || button.disabled) return;
  button.disabled = true;
  if (method === 'retry') {
    retryInFlight = true;
    retryError = '';
    render(currentState);
  }
  element('error').textContent = '';
  try {
    const result = await api[method]();
    if (!result?.cancelled && (result?.error || result?.ok === false)) throw new Error(result.error || result.message || '操作未完成');
    updateStatus(await api.getStatus());
  } catch (error) {
    if (method === 'retry') retryError = error.message;
    element('error').textContent = error.message;
  } finally {
    button.disabled = false;
    if (method === 'retry') {
      retryInFlight = false;
      render(currentState);
    }
  }
});
api.onStatus(updateStatus);
api.getStatus().then(updateStatus).catch(error => updateStatus({ state: 'error', reason: error.message }));
