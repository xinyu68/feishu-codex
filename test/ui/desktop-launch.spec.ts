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
  const instructionDefaults = { commonInstructions: '回复自动转发', privateRoleInstructions: '', roleInstructions: '普通成员仅查询和分析' };
  const state = {
    csrfToken: 'fixture-token', service: { name: 'Feishu Codex', version: 'fixture', uptimeSeconds: 1, startedAt: new Date().toISOString() },
    config: { appId: 'cli_fixture', hasSecret: true, enabled: true, allowedActors: ['ou_fixture'], defaultWorkspace: 'D:\\fixture', model: '', effort: '', progress: true,
      instructionDefaults, ...instructionDefaults },
    connection: { status: connection }, codex: { available: true, authenticated: true, mode: 'shared' }, runtime: status,
    conversations: [{ chatId: 'oc_fixture', actorId: 'ou_fixture', title: '启动体验测试', cwd: 'D:\\fixture', revision: 1, updatedAt: new Date().toISOString(), preview: '', busy: false }], pendingActors: [], pendingRequests: [], logs: [],
  };
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/config' && route.request().method() === 'PUT') {
      Object.assign(state.config, route.request().postDataJSON());
      for (const key of Object.keys(instructionDefaults) as (keyof typeof instructionDefaults)[]) {
        state.config[key] ||= instructionDefaults[key];
      }
      await route.fulfill({ json: { config: state.config } });
      return;
    }
    const body = pathname === '/api/state' ? state : pathname === '/api/runtime-status' ? status : pathname === '/api/projects' ? { projects: [] } : pathname === '/api/sessions' ? { sessions: [] } : pathname === '/api/history' ? { messages: [] } : pathname === '/api/models' ? { models: [] } : {};
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '运行记录', exact: true })).toBeVisible();
}

test('native startup preference defaults on, persists on change, and fits the settings view', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page);
  const status = page.locator('.capability-status');
  await expect(status).toHaveClass(/\bok\b/);
  await expect(status).toContainText('飞书已连接');
  await expect(status).toContainText(/Codex\s*(可用|已连接)/);
  await expect(page.getByTitle(/Codex 桌面未打开/)).toBeVisible();
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  const toggle = page.getByRole('checkbox', { name: '启动应用时同时打开 Codex' });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await expect(page.locator('.toast')).toContainText('下次启动或重新双击应用图标时生效');
  await page.getByRole('button', { name: '运行记录', exact: true }).click();
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  await expect(toggle).not.toBeChecked();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['preferences:false:false:tray']);
  expect(await page.evaluate(() => ({ outer: document.documentElement.scrollHeight > innerHeight, settings: document.querySelector('.application-settings')!.scrollHeight > document.querySelector('.application-settings')!.clientHeight }))).toEqual({ outer: false, settings: false });
  await page.screenshot({ path: 'artifacts/launch-preference-1024.png' });
});

test('desktop update is checked, downloaded and installed only after a user action', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page, { ...ready, shellVersion: '0.3.2', update: { phase: 'idle' } });
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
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
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  const entry = page.getByRole('link', { name: '检查更新' });
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('href', 'https://github.com/xinyu68/feishu-codex/releases/latest');
  await expect(page.getByText('点击检查更新，前往下载页更新。')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual([]);
});

test('unavailable updater retains its fallback; checking stays visible and prevents duplicate checks', async ({ page }) => {
  await fixture(page, { ...ready, update: { phase: 'unavailable' } });
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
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
  for (const [name, contentType] of [['html', 'text/html'], ['js', 'text/javascript'], ['css', 'text/css']]) {
    const body = await readFile(new URL(`../../desktop/bootstrap.${name}`, import.meta.url));
    await page.route(`**/bootstrap.${name}`, route => route.fulfill({ body, contentType }));
  }
  await page.goto('/bootstrap.html');
  await expect(page.getByRole('button', { name: '恢复连接', exact: true })).toBeEnabled();
  await expect(page.locator('#description')).not.toContainText('接管完成');
  await page.getByRole('button', { name: '恢复连接', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['restore']);
  await expect(page.locator('#description')).toHaveText('正在连接本机服务…');
});

test('login startup and close behavior are editable; old Codex icon row is removed', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  await fixture(page);
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  const startup = page.getByRole('checkbox', { name: '开机自动启动' });
  await expect(startup).not.toBeChecked();
  await startup.check();
  await expect(startup).toBeChecked();
  const closeAction = page.getByRole('combobox', { name: '点击窗口关闭按钮' });
  await closeAction.click();
  await expect(closeAction).toHaveCSS('appearance', 'base-select');
  await expect(closeAction.locator('option:checked')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(closeAction).toHaveValue('tray');
  await closeAction.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(closeAction).toHaveValue('quit');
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
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  await expect(page.getByLabel('App Secret')).not.toBeVisible();
  await page.getByRole('button', { name: '修改凭证', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('App Secret')).toHaveValue('');
  const link = dialog.getByRole('link', { name: /飞书开发者后台/ });
  await expect(link).toHaveAttribute('href', 'https://open.feishu.cn/app');
  expect(await page.evaluate(() => ({ x: document.documentElement.scrollWidth > innerWidth, y: document.documentElement.scrollHeight > innerHeight }))).toEqual({ x: false, y: false });
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await page.getByText('帮助与诊断', { exact: true }).click();
  await expect(page.getByText(/\/usage/)).toBeVisible();
  await page.getByRole('button', { name: '查看飞书命令' }).click();
  await expect(page.getByRole('dialog', { name: '飞书命令' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: '应用设置' })).toBeVisible();
});

test('browser workbench does not offer a native startup setting', async ({ page }) => {
  await fixture(page, ready, false);
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '启动应用时同时打开 Codex' })).toHaveCount(0);
});

test('desktop folder picker saves the selected workspace and ignores cancellation', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '对话与通知', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '本机项目目录' })).toHaveCount(0);
  await page.getByRole('button', { name: '选择私聊文件夹' }).click();
  await expect(page.locator('.workspace-folder-path').first()).toHaveText('D:\\fixture\\selected');
  await expect(page.locator('.settings-save-status')).toHaveText('已保存');
  await page.evaluate(() => (window as unknown as { setSelectedWorkspace: (value: string | null) => void }).setSelectedWorkspace(null));
  await page.getByRole('button', { name: '选择私聊文件夹' }).click();
  await expect(page.locator('.workspace-folder-path').first()).toHaveText('D:\\fixture\\selected');
  await page.evaluate(() => (window as unknown as {setSelectedWorkspace(v:string):void}).setSelectedWorkspace('D:\\groups'));
  await page.getByRole('button',{name:'选择群聊文件夹'}).click();
  await expect(page.locator('.workspace-folder-path')).toHaveText(['D:\\fixture\\selected','D:\\groups']);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['chooseWorkspace', 'chooseWorkspace', 'chooseWorkspace']);
});

test('group session controls protect busy chats and confirm a directory reset with the displayed sessions', async ({page}) => {
  await fixture(page);
  const requests:unknown[]=[];
  let busy=true;
  await page.route('**/api/state', async route=>{
    await route.fulfill({json:{
      csrfToken:'fixture-token',service:{name:'Feishu Codex',version:'fixture'}, runtime:ready,
      config:{appId:'cli_fixture',hasSecret:true,enabled:true,allowedActors:[],allowedGroups:['oc_team'],
        groups:{oc_team:{name:'后端研发群',mode:'all'}},defaultWorkspace:'D:\\private',groupWorkspace:'D:\\shared'},
      connection:{status:'connected'},codex:{available:true,authenticated:true,mode:'shared'},
      groupSessions:{oc_team:{threadId:'current-thread',cwd:'D:\\shared',busy}},
      pendingActors:[],pendingRequests:[],logs:[],conversations:[],
    }});
  });
  await page.route('**/api/groups/reset',async route=>{
    requests.push(route.request().postDataJSON());
    await route.fulfill({json:{ok:true}});
  });
  const openAccess=async()=>{
    await page.reload();
    await page.getByRole('button',{name:'访问管理',exact:true}).click();
    await page.getByText('[群聊] 后端研发群',{exact:true}).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  };
  await openAccess();
  const reset=page.getByRole('button',{name:'重置会话',exact:true});
  await expect(reset).toBeDisabled();
  busy=false;
  await openAccess();
  const confirmReset = page.getByRole('button', { name: '确认重置', exact: true });
  await reset.click();
  await expect(confirmReset).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirmReset).not.toBeVisible();
  expect(requests).toEqual([]);
  await reset.click();
  await confirmReset.click();
  const sessions={oc_team:'current-thread'};
  await expect.poll(()=>requests).toEqual([{sessions}]);
  await expect(reset).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page.getByRole('button',{name:'对话与通知',exact:true}).click();
  await page.getByRole('button',{name:'选择群聊文件夹'}).click();
  await expect(page.getByRole('button',{name:'仅更改默认目录',exact:true})).toBeVisible();
  await page.getByText('更改并重置群会话').click();
  await confirmReset.click();
  await expect.poll(()=>requests).toEqual([{sessions},{sessions,groupWorkspace:'D:\\fixture\\selected'}]);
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
  const status = page.locator('.capability-status');
  await expect(status).not.toHaveClass(/\bok\b/);
  await expect(status).toContainText(/Codex\s*未连接/);
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息', exact: true })).toHaveCount(0);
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
  await expect(status).toHaveClass(/\bok\b/);
  await expect(status).toContainText('飞书已连接');
  await expect(status).toContainText(/Codex\s*(可用|已连接)/);
  await expect(page.getByRole('textbox', { name: '发送给 Codex 的消息', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => ({ x: document.documentElement.scrollWidth > innerWidth, y: document.documentElement.scrollHeight > innerHeight }))).toEqual({ x: false, y: false });
});

for (const [name, status, connection] of [
  ['runtime failure', { ...ready, runtime: { state: 'backoff' }, desktop: { mode: 'shared' } }, 'connected'],
  ['bridge failure', { ...ready, bridge: { state: 'unhealthy' }, desktop: { mode: 'shared' } }, 'connected'],
  ['connection failure', { ...ready, desktop: { mode: 'shared' } }, 'error'],
  ['unknown desktop', { ...ready, canWrite: false, desktop: { mode: 'unknown' } }, 'connected'],
] as const) test(`${name} never claims Feishu is ready`, async ({ page }) => {
  await fixture(page, status, true, connection);
  const capability = page.locator('.capability-status');
  await expect(capability).toBeVisible();
  await expect(capability).not.toHaveClass(/\bok\b/);
  if (connection === 'error') await expect(capability).not.toContainText('飞书已连接');
  else await expect(capability).not.toContainText(/Codex\s*(可用|已连接)/);
});

test('bootstrap exposes the same confirm-and-connect flow before the workbench is ready', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 680 });
  const independent: DesktopStatus = { ...ready, state: 'paused', canWrite: false, desktop: { mode: 'independent' } };
  await fixture(page, independent);
  for (const [name, contentType] of [['html', 'text/html'], ['js', 'text/javascript'], ['css', 'text/css']]) {
    const body = await readFile(new URL(`../../desktop/bootstrap.${name}`, import.meta.url));
    await page.route(`**/bootstrap.${name}`, route => route.fulfill({ body, contentType }));
  }
  await page.goto('/bootstrap.html');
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

test('a slow autosave keeps focus and accepts the next change in order', async ({ page }) => {
  await fixture(page);
  const writes: object[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/config', async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await waiting;
    await route.fallback();
  });
  await page.getByRole('button', { name: '对话与通知', exact: true }).click();
  await page.getByText('对话指令', { exact: true }).click();
  const personal = page.locator('textarea[name="privateRoleInstructions"]');
  const group = page.locator('textarea[name="roleInstructions"]');
  await personal.fill('个人指令');
  await group.click();
  await expect(group).toBeFocused();
  await group.fill('群聊指令');
  const progress = page.getByRole('checkbox', { name: '私聊显示任务进度' });
  await progress.click();
  await expect.poll(() => writes).toEqual([{ privateRoleInstructions: '个人指令' }]);
  release();
  await expect(progress).not.toBeChecked();
  await expect.poll(() => writes).toEqual([
    { privateRoleInstructions: '个人指令' }, { roleInstructions: '群聊指令' }, { progress: false }
  ]);
  await page.getByRole('button', { name: '运行记录', exact: true }).click();
  await page.getByRole('button', { name: '对话与通知', exact: true }).click();
  await page.getByText('对话指令', { exact: true }).click();
  await expect(personal).toHaveValue('个人指令');
  await expect(group).toHaveValue('群聊指令');
});

test('conversation instructions restore individual defaults without saving a discarded draft', async ({ page }) => {
  await fixture(page);
  const writes: object[] = [];
  await page.route('**/api/config', async route => {
    writes.push(route.request().postDataJSON());
    await route.fallback();
  });
  await page.getByRole('button', { name: '对话与通知' }).click();
  await page.getByText('对话指令', { exact: true }).click();
  await expect(page.getByText(/下一条飞书消息/)).toBeVisible();
  await expect(page.getByText(/未隔离本机权限/)).toBeVisible();
  await expect(page.locator('.instructions textarea')).toHaveCount(3);
  const common = page.getByRole('textbox', { name: '通用指令' });
  const group = page.getByRole('textbox', { name: '群聊指令' });
  const reset = page.getByRole('button', { name: '群聊指令恢复默认' });
  await expect(common).toHaveValue('回复自动转发');
  await expect(group).toHaveValue('普通成员仅查询和分析');
  await expect(reset).toBeDisabled();
  await common.fill('回答简洁');
  await group.fill('只提供建议');
  await group.blur();
  await expect.poll(() => writes.length).toBe(2);
  await group.fill('这段草稿不应生效');
  await reset.click();
  await expect(group).toHaveValue('普通成员仅查询和分析');
  await expect(common).toHaveValue('回答简洁');
  await common.clear();
  await common.blur();
  await expect(common).toHaveValue('回复自动转发');
  await expect.poll(() => writes).toEqual([
    { commonInstructions: '回答简洁' }, { roleInstructions: '只提供建议' }, { roleInstructions: '' }, { commonInstructions: '' }
  ]);
});

test('offline retry calls the native recovery action', async ({ page }) => {
  await page.clock.install();
  await fixture(page);
  await page.route('**/api/state', route => route.abort('connectionrefused'));
  await page.clock.fastForward(12_100);
  await expect(page.getByText('本机服务已断开，正在尝试恢复。')).toBeVisible();
  await page.getByRole('button', {name:'重试', exact:true}).click();
  expect(await page.evaluate(() => (window as unknown as {nativeCalls:string[]}).nativeCalls)).toContain('retry');
});

test('first setup errors survive polling and bootstrap fits compact windows', async ({ page }) => {
  await page.setViewportSize({width:900,height:580});
  const fresh: DesktopStatus = {state:'setup',setupMode:'fresh'};
  await fixture(page, fresh);
  for (const [name,contentType] of [['html','text/html'],['js','text/javascript'],['css','text/css']]) {
    const body = await readFile(new URL(`../../desktop/bootstrap.${name}`,import.meta.url));
    await page.route(`**/bootstrap.${name}`,r=>r.fulfill({body,contentType}));
  }
  await page.route('**/assets/icon.png', async route => route.fulfill({
    body: await readFile(new URL('../../desktop/assets/icon.png', import.meta.url)), contentType: 'image/png'
  }));
  await page.goto('/bootstrap.html');
  await page.evaluate(() => {
    window.feishuCodex!.setupFresh = async () => { throw Error("Error invoking remote method 'desktop:setupFresh': Error: 模拟设置失败"); };
  });
  await page.screenshot({path:'artifacts/startup-page.png'});
  await page.getByRole('button',{name:'开始设置',exact:true}).click();
  await expect(page.locator('#error')).toHaveText('模拟设置失败');
  await page.evaluate(s => (window as unknown as {updateNative:(s:DesktopStatus)=>void}).updateNative(s),fresh);
  await page.getByRole('button', { name: '查看日志' }).click();
  await expect(page.locator('#error')).toHaveText('模拟设置失败');
  await expect(page.locator('#description')).not.toContainText('模拟设置失败');
  await expect(page.getByRole('button', { name: '重试设置' })).toBeEnabled();
  await expect(page.locator('#progress')).toBeHidden();
  expect(await page.evaluate(()=>document.documentElement.scrollHeight>innerHeight)).toBe(false);
});
test('slow state polling does not overlap or hide the failed request', async ({ page }) => {
  await page.clock.install();
  await fixture(page);
  let requests = 0;
  let fail: () => Promise<void> = async () => {};
  await page.route('**/api/state', async route => {
    requests++;
    fail = () => route.abort('timedout');
  });
  await page.clock.fastForward(12_100);
  await expect.poll(() => requests).toBe(1);
  await page.clock.fastForward(12_100);
  expect(requests).toBe(1);
  await fail();
  await expect(page.getByRole('button', {name:'重试',exact:true})).toBeVisible();
});

test('command guide separates group permissions and copies only the selected command', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 580 });
  await fixture(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (value: string) => { document.body.dataset.copied = value; } }
  }));
  const open = page.getByRole('button', { name: '飞书命令', exact: true });
  await open.click();
  const guide = page.getByRole('dialog', { name: '飞书命令' });
  await expect(guide.getByText('/new', { exact: true })).toBeVisible();
  await expect(guide.getByText('/enable', { exact: true })).toHaveCount(0);
  await guide.getByRole('button', { name: '群聊' }).click();
  await expect(guide.getByText('/new', { exact: true })).toHaveCount(0);
  await expect(guide.getByText('仅机器人管理员')).toBeVisible();
  await expect(guide.getByText(/停止自己的任务/)).toBeVisible();
  await guide.getByRole('button', { name: '复制 /tasks' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-copied', '/tasks');
  await page.keyboard.press('Escape');
  await expect(guide).not.toBeVisible();
  await page.setViewportSize({ width: 375, height: 680 });
  await open.click();
  await expect(guide).toBeVisible();
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual([]);
});

test('bootstrap keeps the latest error over a late read and submits one retry', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 580 });
  await page.addInitScript(() => {
    const error = { state: 'error', reason: '本机服务未响应', launch: { state: 'opening', message: '正在打开 Codex' } };
    let publish: (status: unknown) => void;
    let retries = 0;
    Object.assign(window, { feishuCodex: {
      onStatus: (callback: typeof publish) => { publish = callback; },
      getStatus: async () => {
        if (retries) return error;
        publish(error);
        return { state: 'starting' };
      },
      retry: () => new Promise(resolve => {
        document.body.dataset.retries = String(++retries);
        window.addEventListener('finish-retry', () => resolve({ ok: true }), { once: true });
      }),
    } });
  });
  await page.goto(new URL('../../desktop/bootstrap.html', import.meta.url).href);
  await expect(page.locator('#description')).toHaveText('本机服务未响应');
  await expect(page.locator('#progress')).toBeHidden();
  await expect(page.locator('.actions button:visible')).toHaveCount(1);
  await page.locator('#retry').evaluate(button => { button.click(); button.click(); });
  await expect(page.locator('body')).toHaveAttribute('data-retries', '1');
  await expect(page.locator('#progress')).toBeVisible();
  await expect(page.locator('#retry')).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new Event('finish-retry')));
  await expect(page.locator('#retry')).toBeEnabled();
  await expect(page.locator('#description')).toHaveText('本机服务未响应');
});

test('bootstrap shows live service details and a single action after update recovery expires', async ({ page }) => {
  const paused = { ...ready, state: 'paused', canWrite: false, desktop: { mode: 'independent' }, bridge: { state: 'starting' } };
  await fixture(page, { ...paused, codexUpdate: { state: 'recovering', message: '正在恢复飞书连接。' } });
  await page.goto(new URL('../../desktop/bootstrap.html', import.meta.url).href);
  await expect(page.locator('#description')).toHaveText('正在恢复飞书连接。');
  await expect(page.locator('.actions button:visible')).toHaveCount(0);
  await page.getByRole('button', { name: '启动详情' }).click();
  await expect(page.locator('#bridgeLabel')).toHaveText('启动中');
  await expect(page.locator('#runtimeLabel')).toHaveText('已就绪');
  await page.evaluate(value => (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), {
    ...paused, bridge: { state: 'blocked' }, codexUpdate: { state: 'expired', message: '恢复连接超时。' }
  });
  await expect(page.locator('#bridgeLabel')).toHaveText('需要处理');
  await page.keyboard.press('Escape');
  await expect(page.locator('#services')).toBeHidden();
  await expect(page.locator('#progress')).toBeHidden();
  await expect(page.locator('.actions button:visible')).toHaveText('重试连接');
});

test('host failure takes priority over stale launch details and prevents another pending retry', async ({ page }) => {
  const failed: DesktopStatus = {
    ...ready, state: 'error', canWrite: false, reason: '退出未完成，自动启动已暂停。', actionError: '部分后台服务未能退出。',
    desktop: { mode: 'independent' }, runtime: { state: 'preparing' }, launch: { state: 'opening', message: '正在打开 Codex' }
  };
  await fixture(page, failed);
  const retry = page.getByRole('button', { name: '重试连接', exact: true });
  await expect(page.getByText(failed.reason!)).toBeVisible();
  await expect(page.getByText(failed.actionError!)).toBeVisible();
  await expect(page.getByRole('button', { name: '连接飞书' })).toHaveCount(0);
  await expect(page.getByText('正在打开 Codex')).toHaveCount(0);
  await page.evaluate(() => {
    window.feishuCodex!.retry = async () => ({ actionError: '重试失败，无法连接后台。' });
  });
  await retry.click();
  await expect(page.getByRole('alert')).toContainText('重试失败，无法连接后台。');
  await page.evaluate(value => (window as unknown as {updateNative(s: DesktopStatus): void}).updateNative(value), { ...failed, retryPending: true });
  await expect(retry).toBeDisabled();
  await expect(page.getByText('正在重新连接本机服务…')).toBeVisible();
  await page.evaluate(value => (window as unknown as {updateNative(s: DesktopStatus): void}).updateNative(value), ready);
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开 Codex' })).toBeEnabled();
});

test('offline first load and onboarding each have a single retry for a failed host', async ({ page }) => {
  const reason = '本机服务长时间未响应。';
  await fixture(page, { state: 'error', canWrite: false, reason, launch: { state: 'opening' } });
  await page.route('**/api/state', route => route.abort('connectionrefused'));
  await Promise.all([page.waitForEvent('requestfailed', request => request.url().endsWith('/api/state')), page.reload()]);
  await expect(page.getByText(reason)).toBeVisible();
  const retry = page.getByRole('button', { name: /重试/ });
  await expect(retry).toHaveCount(1);
  await page.route('**/api/state', route => route.fulfill({ json: {
    config: { appId: '', hasSecret: false }, pendingActors: [], connection: { status: 'stopped' },
    codex: { available: false }, service: { version: 'fixture' }
  } }));
  await retry.click();
  await expect(page.getByRole('heading', { name: '连接飞书机器人' })).toBeVisible();
  await expect(page.getByText(reason)).toBeVisible();
  await expect(retry).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual(['retry']);
});

async function publishStatus(page: Page, status: DesktopStatus) {
  await page.evaluate(value => (window as unknown as { updateNative(s: DesktopStatus): void }).updateNative(value), status);
}

test('quitting takes priority over reconnecting and preserves an open credentials form on cancellation', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
  await page.getByRole('button', { name: '修改凭证' }).click();
  const appId = page.getByLabel('App ID');
  await appId.fill('cli_0123456789abcdef');
  await publishStatus(page, {
    state: 'stopping', reason: '正在检查运行中的任务…', retryPending: true,
    canWrite: false, launch: { state: 'opening', message: '正在打开 Codex' }
  });
  const dialog = page.getByRole('dialog', { name: '正在退出 Feishu Codex' });
  await expect(dialog.getByRole('status')).toHaveText('正在检查运行中的任务…');
  await expect(dialog.getByRole('button')).toHaveCount(0);
  await expect(page.locator('.desktop-guidance')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await publishStatus(page, ready);
  await expect(dialog).toHaveCount(0);
  await expect(appId).toHaveValue('cli_0123456789abcdef');
  await expect(appId).toBeEditable();
});

test('shutdown replaces offline and onboarding guidance until the desktop reports failure', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/state', route => route.abort('connectionrefused'));
  await page.reload();
  const retry = page.getByRole('button', { name: /重试/ });
  await expect(retry).toBeVisible();
  await publishStatus(page, { state: 'stopping' });
  const progress = page.getByRole('dialog', { name: '正在退出 Feishu Codex' }).getByRole('status');
  await expect(progress).toHaveText('正在关闭后台服务…');
  await expect(retry).toHaveCount(0);
  await publishStatus(page, ready);
  await page.route('**/api/state', route => route.fulfill({ json: {
    config: { appId: '', hasSecret: false }, pendingActors: [], connection: { status: 'stopped' },
    codex: { available: false }, service: { version: 'fixture' }
  } }));
  await retry.click();
  await page.getByLabel('App ID').fill('cli_draft');
  await publishStatus(page, { state: 'stopping', reason: '正在检查运行中的任务…' });
  await expect(progress).toHaveText('正在检查运行中的任务…');
  await publishStatus(page, { state: 'stopping', reason: '正在关闭后台服务…' });
  await expect(progress).toHaveText('正在关闭后台服务…');
  await publishStatus(page, { state: 'error', reason: '退出未完成，自动启动已暂停。' });
  await expect(progress).toHaveCount(0);
  await expect(page.getByText('退出未完成，自动启动已暂停。')).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(page.getByLabel('App ID')).toHaveValue('cli_draft');
});

test('bootstrap gives shutdown priority over retries and resumes on cancellation', async ({ page }) => {
  const failed = { state: 'error', canWrite: false, reason: '本机服务暂时无法连接。' };
  await fixture(page, failed);
  await page.goto(new URL('../../desktop/bootstrap.html', import.meta.url).href);
  const retry = page.getByRole('button', { name: '重试连接' });
  await expect(retry).toBeVisible();
  await publishStatus(page, { state: 'stopping', retryPending: true, reason: '正在关闭后台服务…' });
  await expect(page.locator('#description')).toHaveText('正在关闭后台服务…');
  await expect(page.locator('#progress')).toBeVisible();
  await expect(retry).toBeHidden();
  await publishStatus(page, failed);
  await expect(retry).toBeEnabled();
});

test('manual group sync reports changes and preserves the last successful time on failure', async ({ page }) => {
  await fixture(page);
  const updated = new Date().toISOString();
  const sync = page.getByRole('button', { name: '同步群聊' });
  const access = page.getByRole('button', { name: '访问管理', exact: true });
  let count = 0;
  const release = Promise.withResolvers<void>();
  await page.route('**/api/groups/sync', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    expect(route.request().headers()['x-bridge-token']).toBe('fixture-token');
    count++;
    if (count === 1) await release.promise;
    if (count === 3) return route.fulfill({ status: 503, json: { error: '群聊列表不完整，请重试。' } });
    const added = count === 1 ? 1 : 0;
    await route.fulfill({ json: { ok: true, added, removed: 0, updated: 0, message: added ? '同步完成，新增 1 个群' : '群聊已是最新' } });
  });
  await access.click();
  await expect(page.getByText(/机器人进群后/)).toBeVisible();
  await sync.click();
  const busy = page.getByRole('button', { name: '同步中…' });
  await expect(busy).toBeDisabled();
  await expect(busy.locator('.spin')).toBeVisible();
  await page.route('**/api/state', route => route.fulfill({ json: {
    csrfToken: 'fixture-token', service: { version: 'fixture' }, connection: { status: 'connected' }, codex: { available: true },
    config: { appId: 'cli_fixture', hasSecret: true, enabled: true, allowedActors: [],
      groups: { oc_new: { name: '新群', mode: 'off' } }, departedGroupNames: { oc_old: '历史群名' } },
    pendingActors: [], groupsSyncedAt: updated,
    operations: [{ id: 'om_old', chatId: 'oc_old', actorId: 'ou_test', group: true, sender: '小陈',
      at: updated, updatedAt: updated, status: 'completed', summary: '历史任务' }],
  } }));
  release.resolve();
  await expect(page.locator('.toast')).toHaveText('同步完成，新增 1 个群');
  await expect(page.locator('.entry')).toHaveCount(1);
  await expect(page.locator('.entry .list-row')).toContainText('新群');
  await expect(page.locator('.entry .list-row')).toContainText('未启用');
  await expect(sync).toHaveAttribute('title', /上次成功同步 .*\d\d:\d\d/);
  const lastSync = await sync.getAttribute('title');
  await sync.click();
  await expect(page.locator('.toast')).toHaveText('群聊已是最新');
  await sync.click();
  await expect(page.getByRole('alert')).toContainText('群聊列表不完整，请重试。');
  await expect(sync).toHaveAttribute('title', lastSync!);
  await expect(sync).toBeEnabled();
  await expect(page.locator('.entry')).toHaveCount(1);
  await page.getByRole('button', { name: /私聊账号/ }).click();
  await expect(sync).toHaveCount(0);
  await page.getByRole('button', { name: '运行记录', exact: true }).click();
  await expect(page.getByText('历史群名 · 小陈')).toBeVisible();
});

test('group sync remains visible on narrow screens and is disabled when Feishu is disconnected', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 680 });
  await fixture(page, ready, true, 'stopped');
  await page.getByRole('button', { name: '访问管理', exact: true }).click();
  const sync = page.getByRole('button', { name: '同步群聊' });
  await expect(sync).toBeDisabled();
  await expect(sync).toHaveAttribute('title', /请先连接飞书/);
  await expect(sync).toBeInViewport();
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('permission checks distinguish missing, optional and unknown configuration and can be refreshed without reconnecting', async ({ page }) => {
  await fixture(page);
  const code = 'im:message.p2p_msg:readonly';
  const missing = { id: 'private', title: '接收私聊', required: true, status: 'missing',
    issues: [{ kind: 'scope', code, detail: '需要应用身份权限' }] };
  let check: object = { items: [missing] };
  let requests = 0;
  await page.route('**/api/state', route => route.fulfill({ json: {
    csrfToken: 'fixture-token', service: { version: 'fixture' }, connection: { status: 'connected' }, codex: { available: true },
    config: { appId: 'cli_0123456789abcdef', hasSecret: true, enabled: true, allowedActors: [] }, pendingActors: [], logs: [],
    permissionCheck: { checkedAt: new Date().toISOString(), checking: false, ...check },
  } }));
  await page.route('**/api/permissions/check', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-bridge-token']).toBe('fixture-token');
    requests++;
    check = { items: [{ ...missing, status: 'ok', issues: [] }] };
    await route.fulfill({ json: { ok: true } });
  });
  await page.reload();
  const banner = page.locator('.notice-bar').filter({ hasText: /配置/ });
  await banner.getByRole('button').click();
  await expect(page.getByRole('heading', { name: '应用设置' })).toBeVisible();
  await expect(page.getByText(code, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /飞书开发者后台/ })).toHaveAttribute('href', /^https:\/\/open\.feishu\.cn\/app\/cli_0123456789abcdef/);
  await page.setViewportSize({ width: 375, height: 680 });
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: '重新检测' }).click();
  await expect(page.getByText(code, { exact: true })).toHaveCount(0);
  await expect(page.getByText('配置正常', { exact: true })).toBeVisible();
  expect(requests).toBe(1);
  const selfScope = 'application:application:self_manage';
  for (const scenario of [
    { items: [{ ...missing, required: false }], status: '1 项可选功能配置不完整' },
    { items: [], note: '缺少自查权限，请为应用身份开通 ' + selfScope + '，发布后重新检测。', status: '待确认' },
  ]) {
    check = { items: scenario.items, note: scenario.note };
    await page.reload();
    await expect(page.getByRole('heading', { name: '运行记录', exact: true })).toBeVisible();
    await expect(banner).toHaveCount(0);
    await page.getByRole('button', { name: '应用设置', exact: true }).click();
    await expect(page.getByRole('button', { name: '重新检测' })).toBeEnabled();
    await expect(page.getByText(scenario.status, { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: '查看详情' }).click();
  await expect(page.getByRole('button', { name: '复制' + selfScope })).toBeVisible();
  await expect(page.locator('.permission-item')).toHaveCount(0);
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('first setup copies the selected application permissions without connecting or requesting user access', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/state', route => route.fulfill({ json: {
    csrfToken: 'fixture-token', service: { version: 'fixture' }, connection: { status: 'stopped' }, codex: { available: true },
    config: { appId: '', hasSecret: false, enabled: false, allowedActors: [] }, pendingActors: [],
  } }));
  await page.reload();
  const copies: string[] = [];
  await page.exposeFunction('captureCopy', (text: string) => copies.push(text));
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: (window as any).captureCopy } }));
  const copy = page.getByRole('button', { name: '复制权限配置' });
  await copy.click();
  await expect.poll(() => copies.length).toBe(1);
  const all = JSON.parse(copies[0]!).scopes;
  expect(all.tenant).toContain('im:message.group_msg');
  expect(all.user ?? []).toEqual([]);
  await page.getByLabel('权限配置范围').selectOption({ label: '基础私聊' });
  await copy.click();
  await expect.poll(() => copies.length).toBe(2);
  const basic = JSON.parse(copies[1]!).scopes;
  expect(basic.tenant).toContain('im:message:send_as_bot');
  expect(basic.tenant).not.toContain('im:message.group_msg');
  expect(basic.user ?? []).toEqual([]);
});

test('desktop compatibility errors link to settings and a new check replaces them', async ({page}) => {
  await fixture(page);
  let fixed = false;
  await page.route('**/api/state', route => route.fulfill({ json: {
    csrfToken: 'fixture-token', service: { version: 'fixture' }, connection: { status: 'connected' }, codex: { available: true },
    config: { appId: 'cli_0123456789abcdef', hasSecret: true, enabled: true, allowedActors: [] }, pendingActors: [], logs: [],
    compatibility: { checking: false, version: '26.1215.8310.0', checkedAt: new Date().toISOString(),
      items: ['桌面与后台','飞书接入','隐藏指令','浏览器工具','会话与续聊'].map(title =>
        title === '隐藏指令' && !fixed ? { title, status: 'error', detail: '无法验证隐藏指令，请重试。' }
          : { title, status: 'ok', detail: '已就绪。' }) },
  } }));
  await page.route('**/api/compatibility/check', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-bridge-token']).toBe('fixture-token');
    fixed = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.reload();
  const banner = page.locator('.notice-bar').filter({hasText:'兼容性自检'});
  await banner.getByRole('button').click();
  await expect(page.getByText('无法验证隐藏指令，请重试。')).toBeVisible();
  await expect(page.getByText(/Codex 26.1215.8310.0/)).toBeVisible();
  await page.setViewportSize({width:375,height:680});
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button',{name:'重新检测 Codex 兼容性'}).click();
  await expect(page.getByText('5 项通过')).toBeVisible();
  await expect(page.getByText('无法验证隐藏指令，请重试。')).toHaveCount(0);
});

for (const bootstrap of [false, true]) test(`${bootstrap ? 'bootstrap' : 'management'} waits through slow Codex startup and recovers after timeout`, async ({ page }) => {
  const starting: DesktopStatus = { ...ready, state: 'starting', canWrite: false, reason: '正在启动 Codex…',
    desktop: { mode: 'starting' }, runtime: { state: 'starting' } };
  await fixture(page, starting);
  if (bootstrap) await page.goto(new URL('../../desktop/bootstrap.html', import.meta.url).href);
  const update = (status: DesktopStatus) => page.evaluate(value =>
    (window as unknown as { updateNative(status: DesktopStatus): void }).updateNative(value), status);
  const message = page.locator(bootstrap ? '#description' : '.desktop-guidance');
  const retry = page.getByRole('button', { name: '重试连接', exact: true });
  await expect(message).toHaveText(starting.reason!);
  await expect(retry).toBeHidden();
  if (!bootstrap) {
    await expect(page.locator('.capability-status')).toContainText('Codex 启动中');
    await expect(page.getByRole('button', { name: '打开 Codex', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '应用设置', exact: true }).click();
    await expect(page.getByText('Codex 未连接', { exact: true })).toHaveCount(0);
  }
  const slow = 'Codex 启动时间较长，正在等待连接…';
  await update({ ...starting, reason: slow, launch: { state: 'opening', message: '正在打开 Codex' } });
  await expect(message).toHaveText(slow);
  await expect(retry).toBeHidden();
  await expect(page.getByRole('button', { name: '连接飞书', exact: true })).toBeHidden();
  const timeout = 'Codex 连接等待超时，仍在自动检测。';
  await update({ ...starting, state: 'paused', desktop: { mode: 'unknown' }, runtime: { state: 'stopped' }, reason: timeout });
  await expect(message).toContainText(timeout);
  await expect(retry).toBeVisible();
  await expect(retry).toBeEnabled();
  await update({ ...ready, desktop: { mode: 'shared' } });
  await expect(retry).toBeHidden();
  if (bootstrap) await expect(message).toHaveText('正在打开管理页面…');
  else await expect(page.locator('.capability-status')).toContainText('Codex 已连接');
  expect(await page.evaluate(() => (window as unknown as { nativeCalls: string[] }).nativeCalls)).toEqual([]);
});
