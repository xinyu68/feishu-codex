import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { DesktopPreferences, DesktopStatus } from '../../ui/src/types';

const ready: DesktopStatus = { state: 'ready', canWrite: true, runtime: { state: 'ready' }, bridge: { state: 'ready' }, desktop: { mode: 'closed' }, launch: { state: 'idle' } };
test.beforeEach(({ page }) => { page.on('pageerror', error => { throw error; }); });

test('Codex package update recovery replaces the independent-mode warning and exposes retry on expiry', async ({ page }) => {
  await fixture(page, { ...ready, canWrite: false, desktop: { mode: 'independent' }, codexUpdate: { state: 'recovering', message: '检测到 Codex 已更新，正在恢复飞书连接。' } });
  await expect(page.getByText('检测到 Codex 已更新，正在恢复飞书连接。', { exact: true })).toBeVisible();
  await expect(page.getByText('Codex 已打开，但尚未连接飞书', { exact: true })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative({ state: 'paused', canWrite: false, desktop: { mode: 'closed' }, codexUpdate: { state: 'expired', message: 'Codex 更新后的自动连接未完成，请点击“打开 Codex”重试。' } }));
  await page.getByRole('button', { name: '重试连接', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toContain('retry');
});

test('runtime preparation shows progress and restores the connection action when ready', async ({ page }) => {
  const independent: DesktopStatus = { ...ready, canWrite: false, desktop: { mode: 'independent' } };
  await fixture(page, {
    ...independent,
    state: 'paused',
    runtime: { state: 'preparing' },
    reason: '正在准备 Codex 运行文件，请稍候。',
  });
  await expect(page.getByRole('status').filter({ hasText: '正在准备 Codex 运行文件，请稍候。' })).toBeVisible();
  await expect(page.getByRole('button', { name: '连接飞书', exact: true })).toBeDisabled();
  await page.evaluate(value => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), independent);
  await expect(page.getByText('正在准备 Codex 运行文件，请稍候。')).toHaveCount(0);
  await expect(page.locator('.desktop-guidance').getByRole('button', { name: '连接飞书', exact: true })).toBeEnabled();
});

async function fixture(page: Page, status: DesktopStatus = ready, native = true, connection = 'connected') {
  await page.addInitScript(({ initial, native }) => {
    class QuietEventSource extends EventTarget { onmessage = null; onopen = null; close() {} }
    Object.defineProperty(window, 'EventSource', { value: QuietEventSource });
    if (!native) return;
    let status = initial;
    let preferences: DesktopPreferences = { openCodexOnLaunch: true, openAtLogin: false, closeWindowAction: 'tray' };
    let cancelNextSwitch = false;
    let selectedWorkspace: string | null = 'D:\\fixture\\selected';
    const calls: string[] = [];
    const listeners = new Set<(value: typeof status) => void>();
    const update = (value: typeof status) => { status = value; listeners.forEach(callback => callback(status)); };
    Object.assign(window, { nativeCalls: calls, updateNative: update, cancelNativeSwitch: () => { cancelNextSwitch = true; }, setSelectedWorkspace: (value: string | null) => { selectedWorkspace = value; } });
    window.feishuCodex = {
      getStatus: async () => status,
      onStatus: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
      getPreferences: async () => preferences,
      setPreferences: async value => { calls.push(`preferences:${value.openCodexOnLaunch}:${value.openAtLogin}:${value.closeWindowAction}`); preferences = value; return value; },
      chooseWorkspace: async () => { calls.push('chooseWorkspace'); return selectedWorkspace; },
      switchToShared: async () => { calls.push('switch'); if (cancelNextSwitch) { cancelNextSwitch = false; return { ok: false, cancelled: true }; } update({ ...status, launch: { state: 'switching', message: '正在重启 Codex 并连接飞书…' } }); return { ok: true }; },
      openCodex: async () => { calls.push('open'); return { ok: true }; },
      retry: async () => { calls.push('retry'); return { ok: true }; },
      checkForUpdates: async () => { calls.push('checkForUpdates'); update({ ...status, update: { phase: 'available', version: '0.3.3' } }); return { ok: true }; },
      downloadUpdate: async () => { calls.push('downloadUpdate'); update({ ...status, update: { phase: 'ready', version: '0.3.3', percent: 100 } }); return { ok: true }; },
      installUpdate: async () => { calls.push('installUpdate'); return { ok: true }; },
      quit: async () => { calls.push('quit'); return { ok: true }; },
      openLogs: async () => ({ ok: true }),
      restoreExisting: async () => { calls.push('restore'); update({ state: 'starting', canWrite: false, reason: '正在连接本机服务…' }); return { ok: true }; },
    };
  }, { initial: status, native });
  const state = {
    csrfToken: 'fixture-token', service: { name: 'Feishu Codex', version: 'fixture', uptimeSeconds: 1, startedAt: new Date().toISOString() },
    config: { appId: 'cli_fixture', hasSecret: true, enabled: true, allowedActors: ['ou_fixture'], defaultWorkspace: 'D:\\fixture', model: '', effort: '', progress: true },
    connection: { status: connection }, codex: { available: true, authenticated: true, mode: 'shared' }, runtime: status,
    conversations: [{ chatId: 'oc_fixture', actorId: 'ou_fixture', title: '启动体验测试', cwd: 'D:\\fixture', revision: 1, updatedAt: new Date().toISOString(), preview: '', busy: false }], pendingActors: [], pendingRequests: [], logs: [],
  };
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/config' && route.request().method() === 'PUT') {
      Object.assign(state.config, route.request().postDataJSON());
      await route.fulfill({ json: { config: state.config } });
      return;
    }
    const body = pathname === '/api/state' ? state : pathname === '/api/runtime-status' ? status : pathname === '/api/projects' ? { projects: [] } : pathname === '/api/sessions' ? { sessions: [] } : pathname === '/api/history' ? { messages: [] } : pathname === '/api/models' ? { models: [] } : {};
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '启动体验测试' })).toBeVisible();
}

test('native startup preference defaults on, persists on change, and fits the settings view', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page);
  await expect(page.locator('.capability-status')).toHaveText('飞书可用，Codex 桌面未打开');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  const toggle = page.getByRole('checkbox', { name: '启动应用时同时打开 Codex' });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await expect(page.locator('.toast')).toContainText('下次启动或重新双击应用图标时生效');
  await page.getByRole('button', { name: '对话', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  await expect(toggle).not.toBeChecked();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['preferences:false:false:tray']);
  expect(await page.evaluate(() => ({ outer: document.documentElement.scrollHeight > innerHeight, settings: document.querySelector('.application-settings')!.scrollHeight > document.querySelector('.application-settings')!.clientHeight }))).toEqual({ outer: false, settings: false });
  await page.screenshot({ path: 'artifacts/launch-preference-1024.png' });
});

test('desktop update is checked, downloaded and installed only after a user action', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page, { ...ready, shellVersion: '0.3.2', update: { phase: 'idle' } });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  await page.getByRole('button', { name: '检查更新' }).click();
  await expect(page.getByText('发现新版本 0.3.3')).toBeVisible();
  await page.getByRole('button', { name: '下载更新' }).click();
  await expect(page.getByText('新版本 0.3.3 已下载，等待安装')).toBeVisible();
  await expect(page.getByRole('button', { name: '检查更新' })).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['checkForUpdates', 'downloadUpdate']);
  await page.getByRole('button', { name: '安装并重启' }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['checkForUpdates', 'downloadUpdate', 'installUpdate']);
  expect(await page.evaluate(() => document.querySelector('.application-settings')!.scrollHeight > document.querySelector('.application-settings')!.clientHeight)).toBe(false);
});

test('old desktop without update IPC keeps a visible download-page entry', async ({ page }) => {
  await fixture(page);
  await page.addInitScript(() => { Reflect.deleteProperty(window.feishuCodex!, 'checkForUpdates'); });
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  const entry = page.getByRole('link', { name: '检查更新' });
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('href', 'https://github.com/xinyu68/feishu-codex/releases/latest');
  await expect(page.getByText('点击检查更新，前往下载页更新。')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual([]);
});

test('unavailable updater retains its fallback; checking stays visible and prevents duplicate checks', async ({ page }) => {
  await fixture(page, { ...ready, update: { phase: 'unavailable' } });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  await expect(page.getByRole('link', { name: '检查更新' })).toBeVisible();
  await page.evaluate(status => (window as unknown as { updateNative: (status: DesktopStatus) => void }).updateNative(status), { ...ready, update: { phase: 'checking' } });
  await expect(page.getByRole('button', { name: '检查中…' })).toBeDisabled();
  await expect(page.getByText('正在检查更新…')).toBeVisible();
  await page.evaluate(status => (window as unknown as { updateNative: (status: DesktopStatus) => void }).updateNative(status), { ...ready, update: { phase: 'current' } });
  await expect(page.getByRole('button', { name: '检查更新' })).toBeEnabled();
  await expect(page.getByText('已是最新版本')).toBeVisible();
  await page.getByRole('button', { name: '检查更新' }).click();
  await expect(page.getByRole('button', { name: '下载更新' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['checkForUpdates']);
});

test('retained data offers recovery and never hides all actions behind an old migration result', async ({ page }) => {
  await fixture(page, { state: 'setup', setupMode: 'restore', canWrite: false,
    reason: '原有飞书配置和偏好已保留，恢复连接后即可继续使用。', migration: { status: 'succeeded', message: '接管完成' } });
  await openBootstrap(page);
  await expect(page.getByRole('button', { name: '恢复连接', exact: true })).toBeEnabled();
  await expect(page.locator('#description')).not.toContainText('接管完成');
  await page.getByRole('button', { name: '恢复连接', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['restore']);
  await expect(page.locator('#description')).toHaveText('正在连接本机服务…');
  await expect(page.locator('#retry')).toBeHidden();
});

async function openBootstrap(page: Page) {
  for (const [name, contentType] of [['html', 'text/html'], ['js', 'text/javascript'], ['css', 'text/css']]) {
    const body = await readFile(new URL(`../../desktop/bootstrap.${name}`, import.meta.url));
    await page.route(`**/bootstrap.${name}`, route => route.fulfill({ body, contentType }));
  }
  await page.goto('/bootstrap.html');
}

test('login startup and close behavior are editable; old Codex icon row is removed', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  const startup = page.getByRole('checkbox', { name: '开机自动启动' });
  await expect(startup).not.toBeChecked();
  await startup.check();
  await expect(startup).toBeChecked();
  await page.getByRole('combobox', { name: '点击窗口关闭按钮' }).selectOption('quit');
  await expect(page.getByText('退出前会检查运行中的任务。')).toBeVisible();
  await expect(page.getByText('原来的 Codex 图标')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual([
    'preferences:true:true:tray', 'preferences:true:true:quit',
  ]);
  expect(await page.evaluate(() => ({ outer: document.documentElement.scrollHeight > innerHeight, settings: document.querySelector('.application-settings')!.scrollHeight > document.querySelector('.application-settings')!.clientHeight }))).toEqual({ outer: false, settings: false });
});

test('bot connection link and help describe the current behavior', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page);
  await page.getByRole('button', { name: '机器人', exact: true }).click();
  await page.getByRole('tab', { name: '连接设置', exact: true }).click();
  const link = page.getByRole('link', { name: /飞书开发者后台/ });
  await expect(link).toHaveAttribute('href', 'https://open.feishu.cn/app');
  expect(await page.evaluate(() => ({ x: document.documentElement.scrollWidth > innerWidth, y: document.documentElement.scrollHeight > innerHeight }))).toEqual({ x: false, y: false });
  await page.getByRole('button', { name: '使用帮助' }).click();
  const help = page.getByRole('dialog', { name: '如何使用' });
  await expect(help).toContainText('/usage 套餐余量');
  await expect(help).toContainText('开机自启和关闭窗口方式');
});

test('browser workbench does not offer a native startup setting', async ({ page }) => {
  await fixture(page, ready, false);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '应用与运行', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '启动应用时同时打开 Codex' })).toHaveCount(0);
});

test('desktop folder picker saves the selected workspace and ignores cancellation', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '对话与通知', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '本机项目目录' })).toHaveCount(0);
  await page.getByRole('button', { name: '选择文件夹' }).click();
  await expect(page.locator('.workspace-folder-path')).toHaveText('D:\\fixture\\selected');
  await expect(page.locator('.settings-save-status')).toHaveText('已保存');
  await page.evaluate(() => (window as unknown as { setSelectedWorkspace: (value: string | null) => void }).setSelectedWorkspace(null));
  await page.getByRole('button', { name: '选择文件夹' }).click();
  await expect(page.locator('.workspace-folder-path')).toHaveText('D:\\fixture\\selected');
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['chooseWorkspace', 'chooseWorkspace']);
});

test('failed startup retries the host before offering to reopen Codex', async ({ page }) => {
  await fixture(page, { ...ready, state: 'error', canWrite: false, runtime: { state: 'backoff' }, launch: { state: 'error', message: '后台尚未就绪' } });
  await page.locator('.desktop-guidance').getByRole('button', { name: '重试连接', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['retry']);
  await page.evaluate(value => (window as unknown as { updateNative: (value: DesktopStatus) => void }).updateNative(value), { ...ready, launch: { state: 'error', message: '上次打开失败，请重试' } });
  await page.locator('.desktop-guidance').getByRole('button', { name: '重试打开', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['retry', 'open']);
});

test('independent desktop offers one connect action; cancelled native confirmation stays quiet', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  await fixture(page, { ...ready, state: 'paused', canWrite: false, desktop: { mode: 'independent' } });
  await expect(page.getByText('Codex 已打开，但尚未连接飞书', { exact: true })).toBeVisible();
  await expect(page.locator('.capability-status')).toHaveText('Codex 未接入飞书，飞书发送已暂停');
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as unknown as { cancelNativeSwitch: () => void }).cancelNativeSwitch());
  await page.locator('.desktop-guidance').getByRole('button', { name: '连接飞书', exact: true }).click();
  await expect(page.getByText('Codex 已打开，但尚未连接飞书', { exact: true })).toBeVisible();
  await expect(page.getByText('操作未完成', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['switch']);
  await page.locator('.desktop-guidance').getByRole('button', { name: '连接飞书', exact: true }).click();
  await expect(page.locator('.desktop-guidance')).toContainText('正在重启 Codex 并连接飞书');
  await expect(page.getByText('等待你退出官方 Codex', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '正在连接', exact: true })).toHaveCount(0);
  await page.evaluate(value => (window as unknown as { updateNative: (value: DesktopStatus) => void }).updateNative(value), { ...ready, desktop: { mode: 'shared' } });
  await expect(page.locator('.desktop-guidance')).toHaveCount(0);
  await expect(page.locator('.capability-status')).toHaveText('飞书与桌面可共同操作');
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => ({ x: document.documentElement.scrollWidth > innerWidth, y: document.documentElement.scrollHeight > innerHeight }))).toEqual({ x: false, y: false });
});

for (const [name, status, connection] of [
  ['runtime failure', { ...ready, runtime: { state: 'backoff' }, desktop: { mode: 'shared' } }, 'connected'],
  ['bridge failure', { ...ready, bridge: { state: 'unhealthy' }, desktop: { mode: 'shared' } }, 'connected'],
  ['connection failure', { ...ready, desktop: { mode: 'shared' } }, 'error'],
  ['unknown desktop', { ...ready, canWrite: false, desktop: { mode: 'unknown' } }, 'connected'],
] as const) test(`${name} never claims Feishu is ready`, async ({ page }) => {
  await fixture(page, status, true, connection);
  await expect(page.locator('.capability-status')).not.toContainText('飞书可用');
  await expect(page.locator('.capability-status')).not.toContainText('可共同操作');
  await expect(page.locator('.status-bar .status-dot').first()).not.toHaveClass(/good/);
});

test('bootstrap exposes the same confirm-and-connect flow before the workbench is ready', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  const independent: DesktopStatus = { ...ready, state: 'paused', canWrite: false, desktop: { mode: 'independent' } };
  await fixture(page, independent);
  await openBootstrap(page);
  await page.evaluate(value => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), {
    ...independent,
    runtime: { state: 'preparing' },
    reason: '正在准备 Codex 运行文件，请稍候。',
  });
  await expect(page.locator('#runtimeLabel')).toHaveText('准备运行文件');
  await expect(page.locator('#description')).toHaveText('正在准备 Codex 运行文件，请稍候。');
  await expect(page.getByRole('button', { name: '重试连接', exact: true })).toHaveCount(0);
  await page.evaluate(value => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), independent);
  await expect(page.getByText('Codex 已打开，但尚未连接飞书', { exact: true })).toBeVisible();
  await page.evaluate(() => (window as unknown as { cancelNativeSwitch: () => void }).cancelNativeSwitch());
  await page.getByRole('button', { name: '连接飞书', exact: true }).click();
  await expect(page.getByRole('button', { name: '连接飞书', exact: true })).toBeVisible();
  await expect(page.locator('#error')).toBeEmpty();
  await page.getByRole('button', { name: '连接飞书', exact: true }).click();
  await expect(page.getByText('正在连接飞书', { exact: true })).toBeVisible();
  await expect(page.locator('#desktopDescription')).toContainText('正在重启 Codex 并连接飞书');
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['switch', 'switch']);
  expect(await page.evaluate(() => document.documentElement.scrollHeight > innerHeight)).toBe(false);
  await page.evaluate(value => (window as unknown as { updateNative: (value: DesktopStatus) => void }).updateNative(value), { ...ready, state: 'error', canWrite: false, runtime: { state: 'backoff' }, launch: { state: 'error' } });
  await page.getByRole('button', { name: '重试连接', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['switch', 'switch', 'retry']);
});

test('bootstrap waits through cold startup, submits one retry and keeps its failure visible', async ({ page }) => {
  await fixture(page, { state: 'starting', launch: { state: 'opening' } });
  await openBootstrap(page);
  const publish = (status: DesktopStatus) => page.evaluate(value => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), status);
  const retry = page.getByRole('button', { name: '重试连接', exact: true });
  const waiting = page.getByRole('status');
  await expect(waiting).toHaveText('正在连接本机服务…');
  await expect(retry).toHaveCount(0);
  await publish({ state: 'paused', runtime: { state: 'starting' }, bridge: { state: 'stopped' } });
  await expect(waiting).toHaveText('正在连接本机服务…');
  await expect(retry).toHaveCount(0);
  const blocked: DesktopStatus = { state: 'error', runtime: { state: 'blocked' }, reason: '后台启动失败' };
  await publish(blocked);
  await expect(retry).toBeEnabled();
  await page.evaluate(() => {
    const controls = window as unknown as { nativeCalls: string[]; failRetry(): void };
    window.feishuCodex!.retry = () => {
      controls.nativeCalls.push('retry');
      return new Promise((_resolve, reject) => { controls.failRetry = () => reject(new Error('启动服务失败')); });
    };
    const button = document.querySelector<HTMLButtonElement>('#retry')!;
    button.click();
    button.click();
  });
  await publish({ ...blocked, launch: { state: 'error' } });
  await expect(waiting).toHaveText('正在连接本机服务…');
  await expect(retry).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['retry']);
  await page.evaluate(() => (window as unknown as { failRetry(): void }).failRetry());
  await expect(page.getByRole('alert')).toHaveText('启动服务失败');
  await expect(retry).toBeEnabled();
  await publish(blocked);
  await expect(page.getByRole('alert')).toHaveText('启动服务失败');
  await publish({ state: 'starting', retryPending: true, launch: { state: 'error' } });
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(retry).toHaveCount(0);
  await expect(page.locator('#desktopGuidance')).toBeHidden();
  await publish({ ...blocked, actionError: '后台拒绝了重试请求' });
  await publish(blocked);
  await expect(page.getByRole('alert')).toHaveText('后台拒绝了重试请求');
  await expect(retry).toBeEnabled();
  await publish(ready);
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(waiting).toContainText('服务已经就绪');
  await expect(retry).toHaveCount(0);
});
