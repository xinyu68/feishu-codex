import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, BookOpen, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, CircleHelp, CirclePower, History,
  LoaderCircle, LogOut, MessagesSquare, Monitor, MonitorCog, PanelBottomClose, RefreshCw, Settings, SquareTerminal, UsersRound, X
} from 'lucide-react';
import { ConfirmProvider, CopyButton, Feedback, Panel, Row, Select, Switch, useConfirm, type Save } from './Controls';
import { commandSections } from '../../src/command-help';
import { Access } from './Management';
import { Conversation } from './Conversation';
import { Records } from './Records';
import { PermissionImport, RobotPermissions } from './RobotPermissions';
import { getState, request, errorMessage } from './api';
import type { AppState, DesktopStatus, DesktopAction, DesktopPreferences, Config } from './types';

const tabs = { '运行记录': History, '访问管理': UsersRound, '对话与通知': MessagesSquare, '应用设置': Settings };
const native = window.feishuCodex;
const time = (s: string) => new Date(s).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
const connectionLabel = { connected: '飞书已连接', connecting: '飞书连接中', stopped: '飞书未连接', error: '飞书连接异常' };
function Brand() {
  return <img className="brand-mark" src="/feishu-codex-icon.png" alt="" draggable={false}/>;
}

function CodexCompatibility({ check, pending, recheck }: {
  check: AppState['compatibility']; pending: boolean; recheck: () => void;
}) {
  const issues = check?.items.filter(item => item.status !== 'ok').length ?? 0;
  const [expanded, setExpanded] = useState(issues > 0);
  useEffect(() => { if (issues) setExpanded(true); }, [issues]);
  const checking = pending || check?.checking;
  const summary = !check ? '等待桌面连接' : checking ? '正在检测…'
    : issues ? issues + ' 项需关注' : check.items.length + ' 项通过';
  const detail = [check?.version && 'Codex ' + check.version, check?.checkedAt && '上次检测 ' + time(check.checkedAt)]
    .filter(Boolean).join(' · ') || '连接桌面或更新 Codex 后自动检测';
  return <>
    <Row icon={MonitorCog} title={<div className="permission-heading">Codex 兼容性自检
      <span role="status" className={!check || checking ? '' : issues ? 'warning-text' : 'complete'}>{summary}</span>
    </div>} detail={detail}>
      <div className="actions">
        {!!check?.items.length && <button type="button" className="ghost" aria-expanded={expanded} aria-controls="compatibility-details"
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起详情' : '查看详情'}<ChevronDown size={14}/></button>}
        <button type="button" disabled={!check || checking} onClick={recheck} aria-label="重新检测 Codex 兼容性">
          <RefreshCw size={14} className={checking ? 'spin' : ''}/>重新检测
        </button>
      </div>
    </Row>
    <div className="compatibility-details" id="compatibility-details" hidden={!expanded || !check?.items.length}>
      {check?.items.map(item => <div key={item.title} className={item.status}>
        {item.status === 'ok' ? <CheckCircle2 size={15} aria-label="通过"/> : <CircleAlert size={15} aria-label="需关注"/>}
        <strong>{item.title}</strong><span>{item.detail}</span>
      </div>)}
    </div>
  </>;
}

function Credentials({config, connect, pending}: {
  config: Config; connect: (data: Record<string, unknown>) => Promise<boolean>; pending: boolean;
}) {
  const ask = useConfirm();
  const [appId, setAppId] = useState(config.appId);
  const changed = !!config.appId && appId !== config.appId;
  const keepSecret = config.hasSecret && !changed;
  return <form className="credentials" onSubmit={async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    if (changed && !await ask({
      title: '更换飞书应用？', message: '原应用的授权和会话绑定将被清空，群聊和私聊账号需要重新授权。',
      confirm: '确认更换', danger: true
    })) return;
    if (await connect(data)) form.reset();
  }}>
    <label>App ID<input name="appId" value={appId} onChange={e => setAppId(e.target.value)} placeholder="cli_…"
      required pattern="cli_[a-fA-F0-9]{16}" title="cli_ 后跟 16 位十六进制字符"/></label>
    <label>App Secret<input type="password" name="appSecret" autoComplete="new-password" required={!keepSecret}
      placeholder={keepSecret ? '已保存，留空沿用原密钥' : '输入应用密钥'}/></label>
    <div className="actions">
      <a href="https://open.feishu.cn/app" target="_blank" rel="noreferrer">飞书开发者后台<ArrowUpRight size={14}/></a>
      <button className="primary" disabled={pending}>{pending ? <><LoaderCircle size={15} className="spin"/>正在验证…</> : '保存并连接'}</button>
    </div>
  </form>;
}

function Guide() {
  return <ol>
    <li>启用机器人并保存凭证。连接后，用长连接订阅接收消息、机器人进出群、群配置修改、解散群事件和卡片回调。发布后在「应用设置」重新检测。</li>
    <li>私聊机器人一次，在「访问管理 → 私聊账号」中授权自己的账号。首次设置可同时设为管理员并接收通知。</li>
    <li>在「访问管理 → 群聊」中启用可信群，并按需设置所有群共用的机器人管理员。管理员也可在群里发「@机器人 /enable」启用本群。</li>
  </ol>;
}

export function App() {
  return <ConfirmProvider><Desktop/></ConfirmProvider>;
}

function Desktop() {
  const ask = useConfirm();
  const [tab, navigate] = useState<keyof typeof tabs>('运行记录');
  const [editing, setEditing] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [state, setState] = useState<AppState>();
  const [desktop, setDesktop] = useState<DesktopStatus>();
  const [offline, setOffline] = useState(false);
  const [action, setAction] = useState('');
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const version = useRef(0);
  const refreshing = useRef(false);
  const pendingSave = useRef(Promise.resolve(true));
  const [saving, setSaving] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useEffect(()=>{content.current?.scrollTo(0,0);},[tab]);
  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    const current = ++version.current;
    try {
      const next = await getState();
      if (version.current !== current) return;
      setState(next); setOffline(false);
      if (!native) setDesktop(next.runtime);
    } catch { if (current === version.current) setOffline(true); }
    finally { refreshing.current = false; }
  }, []);
  const retryConnection = () => native ? void desktopAction('retry') : void refresh();
  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(refresh, 300); };
    const stream = new EventSource('/api/events');
    stream.addEventListener('state', schedule);
    const polling = setInterval(refresh, 12_000);
    let stale = false;
    void native?.getStatus().then(s => { if (!stale) setDesktop(s); }).catch(e => setError(errorMessage(e)));
    const unsubscribe = native?.onStatus?.(s => { stale = true; setDesktop(s); });
    return () => { stale = true; unsubscribe?.(); clearTimeout(timer); clearInterval(polling); stream.close(); };
  }, [refresh]);
  useEffect(() => {
    if (toast) { const id = setTimeout(() => setToast(''), 3500); return () => clearTimeout(id); }
  }, [toast]);
  async function perform(name: string, fn: () => Promise<unknown>, success = '') {
    if (action) return false;
    setAction(name); setError(''); setToast('');
    try {
      await pendingSave.current;
      await fn();
      if (success) setToast(success);
      return true;
    }
    catch (caught) { setError(errorMessage(caught)); return false; }
    finally { await refresh(); setAction(''); }
  }
  const post = (route:string, body:Record<string, unknown>) => perform(route, async () => {
    const result = await request<{ warning?:string; message?:string }>('/api/'+route, body);
    if (result.warning) setError(result.warning);
    else if (route === 'groups/sync') {
      if (!result.message) throw new Error('暂时无法确认群聊同步结果，请稍后重试。');
      setToast(result.message);
    }
    else setToast(route==='open-thread'?'已请求打开 Codex 会话':'已保存');
  });
  // A blur may trigger a save just before the next click. Keep the controls interactive
  // while serializing writes so an older response cannot replace a newer edit.
  const save: Save = patch => {
    if (!saving) { setError(''); setToast(''); }
    setSaving(true);
    const job = pendingSave.current.then(async () => {
      try {
        const result = await request<{config: Config}>('/api/config', patch, 'PUT');
        setState(current => current && current.config.appId === result.config.appId
          ? {...current, config: result.config} : current);
        if (pendingSave.current === job) setToast('已保存');
        return true;
      } catch (caught) {
        setError(errorMessage(caught));
        return false;
      } finally {
        if (pendingSave.current === job) { setSaving(false); void refresh(); }
      }
    });
    pendingSave.current = job;
    return job;
  };
  const connect = async (data: Record<string, unknown>) => {
    const ok = await perform('credentials', () => request('/api/credentials', data), '已连接飞书');
    if (ok) setEditing(false);
    return ok;
  };
  const desktopAction = (method:DesktopAction) => perform(method, async () => {
    if (!native) return;
    const result = await native[method]();
    if (result?.cancelled) { setDesktop(await native.getStatus()); return; }
    if (method === 'retry' && !result?.retryPending && typeof result?.actionError === 'string' && result.actionError) throw new Error(result.actionError);
    if (result && (result.error || result.ok === false)) throw new Error(result.error || result.message || '操作未完成');
    if (result?.message) setToast(result.message);
  });
  const [preferences, setPreferences] = useState<DesktopPreferences>();
  const [preferencesError, setPreferencesError] = useState('');
  useEffect(() => {
    let cancelled = false;
    if (window.feishuCodex?.getPreferences) void window.feishuCodex.getPreferences().then((value) => { if (!cancelled) setPreferences(value); }).catch((caught) => { if (!cancelled) setPreferencesError(errorMessage(caught)); });
    return () => { cancelled = true; };
  }, []);
  const saveDesktopPreferences = (patch: Partial<DesktopPreferences>, success: string) => perform('preferences', async () => {
    if (!preferences) return;
    const value = await window.feishuCodex!.setPreferences({ ...preferences, ...patch });
    setPreferences(value); setPreferencesError('');
  }, success);
  const busy = Boolean(action);
  const update = desktop?.update;
  const nativeUpdates = typeof window.feishuCodex?.checkForUpdates === 'function' && update?.phase !== 'unavailable';
  const updateBusy = nativeUpdates && ['checking', 'downloading', 'ready', 'installing'].includes(update?.phase || '');
  const updateText = !nativeUpdates ? '点击检查更新，前往下载页更新。'
    : update?.error ? `更新失败：${update.error}`
    : update?.phase === 'checking' ? '正在检查更新…'
    : update?.phase === 'available' ? `发现新版本 ${update.version}`
    : update?.phase === 'downloading' ? `正在下载 ${update.version} · ${update.percent ?? 0}%`
    : update?.phase === 'ready' ? `新版本 ${update.version} 已下载，等待安装`
    : update?.phase === 'installing' ? '正在安全退出并安装更新…'
    : update?.phase === 'current' ? '已是最新版本'
    : update?.phase === 'error' ? '检查或下载失败，请重试' : '';

  const stopping = !!native && desktop?.state === 'stopping';
  const hostFailed = desktop?.state === 'error';
  const retrying = desktop?.retryPending === true || action === 'retry';
  const recovery = retrying || hostFailed || offline;
  const starting = desktop?.state === 'starting' && !recovery;
  const recoveryMessage = retrying ? '正在重新连接本机服务…'
    : hostFailed ? desktop.reason || desktop.error || '本机服务暂时无法连接。' : '本机服务已断开，正在尝试恢复。';
  const preparingRuntime = desktop?.runtime?.state === 'preparing';
  const independentDesktop = desktop?.desktop?.mode === 'independent';
  const openingDesktop = desktop?.launch?.state === 'opening';
  const switchingDesktop = ['confirming','switching'].includes(desktop?.launch?.state || '');
  const canOpenDesktop = desktop?.desktop?.mode === 'closed' || desktop?.desktop?.mode === 'shared';
  const codexReady = !offline && state?.codex.available && state.codex.authenticated !== false &&
    !independentDesktop && desktop?.canWrite !== false &&
    ![desktop?.runtime?.state, desktop?.bridge?.state].some(s => s && s !== 'ready');
  const connected = !offline && state?.connection.status === 'connected';
  const config = state?.config;
  const pending = state?.pendingActors.length || 0;
  const release = desktop?.shellVersion || state?.service.version;
  const configured = config?.appId && config.hasSecret && !state?.migration?.length;
  const readyStatus = connected && codexReady;
  const showGuidance = stopping || recovery || starting || preparingRuntime || desktop?.codexUpdate || switchingDesktop || independentDesktop ||
    openingDesktop || desktop?.launch?.state === 'error' || desktop?.canWrite === false;
  const codexText = codexReady ? desktop?.desktop?.mode === 'closed' ? 'Codex 可用' : 'Codex 已连接'
    : starting ? desktop.desktop?.mode === 'starting' ? 'Codex 启动中' : 'Codex 连接中'
    : state?.codex.authenticated === false ? 'Codex 未登录' : 'Codex 未连接';
  const feishuText = state && !offline ? connectionLabel[state.connection.status] : '飞书未连接';
  const feedback = error ? <div role="alert" className="feedback">
    <CircleAlert size={17}/><span>{error}</span>
    <button className="icon ghost" aria-label="关闭错误" onClick={() => setError('')}><X size={16}/></button>
  </div> : toast && <div className="toast settings-save-status feedback" role="status"><CheckCircle2 size={16}/>{toast}</div>;

  const guidance = stopping ? <ShutdownStatus reason={desktop.reason}/> : recovery ? <div className="notice-bar warning desktop-guidance" role="status">
    <span>{recoveryMessage}
      {!retrying && desktop?.actionError && desktop.actionError !== recoveryMessage && desktop.actionError !== error && <small>{desktop.actionError}</small>}
    </span>
    <button disabled={busy || retrying} onClick={retryConnection}>
      <RefreshCw size={15} className={retrying ? 'spin' : ''}/>{hostFailed ? '重试连接' : '重试'}
    </button>
  </div> : <>
      {preparingRuntime ? <div className="notice-bar desktop-guidance opening" role="status"><LoaderCircle size={15} className="spin" /><span>{(openingDesktop && desktop?.launch?.message) || desktop?.reason || '正在准备 Codex 运行文件，请稍候。'}</span></div>
        : desktop?.codexUpdate ? <div className="notice-bar desktop-guidance opening" role="status">{desktop.codexUpdate.state === 'recovering' && <LoaderCircle size={15} className="spin" />}<span>{desktop.codexUpdate.message}</span>{desktop.codexUpdate.state === 'expired' && <button disabled={Boolean(action)} onClick={() => void desktopAction('retry')}>重试连接<ChevronRight size={14} /></button>}</div>
        : switchingDesktop ? <div className="notice-bar desktop-guidance opening" role="status"><LoaderCircle size={15} className="spin" /><span>{desktop?.launch?.state === 'confirming' ? '请在弹窗中确认是否重启 Codex。' : '正在重启 Codex 并连接飞书…'}</span></div>
        : independentDesktop ? <div className="notice-bar warning desktop-guidance"><span><strong>Codex 已打开，但尚未连接飞书</strong><small>{desktop?.launch?.state === 'error' ? desktop.launch.message : '飞书发送已暂停。连接会重启 Codex 并停止正在运行的任务。'}{!window.feishuCodex && '请在 Feishu Codex 桌面应用中连接。'}</small></span>{window.feishuCodex && <button disabled={Boolean(action)} onClick={() => void desktopAction('switchToShared')}>连接飞书<ChevronRight size={14} /></button>}</div>
        : starting || openingDesktop ? <div className="notice-bar desktop-guidance opening" role="status"><LoaderCircle size={15} className="spin" /><span>{starting ? desktop.reason || '正在连接本机服务…' : desktop?.launch?.message || '正在打开 Codex，连接后可与飞书共同操作。'}</span></div>
        : desktop?.launch?.state === 'error' ? <div className="notice-bar warning desktop-guidance"><span>{desktop.launch.message || 'Codex 尚未打开，可以重试。'}</span><button disabled={Boolean(action)} onClick={() => void desktopAction(canOpenDesktop ? 'openCodex' : 'retry')}>{canOpenDesktop ? '重试打开' : '重试连接'}</button></div>
        : desktop?.canWrite === false && <div className="notice-bar desktop-guidance">{desktop.reason || desktop.error || 'Codex 还未就绪'}{native && <button disabled={busy} onClick={()=>desktopAction('retry')}>重试连接</button>}</div>}
  </>;
  const form = config && <Credentials key={config.appId} config={config} connect={connect} pending={action === 'credentials'}/>;
  if (!state || !config) return stopping ? guidance : <div className="welcome">
    <Brand/><h2>{recovery ? 'Feishu Codex' : '正在连接本机服务…'}</h2>
    {guidance}
    {!showGuidance && <LoaderCircle className="spin" size={20}/>}
    {feedback}
  </div>;
  if (!configured) return <div className="welcome">
    <fieldset disabled={busy || offline} className="onboarding">
      <div className="brand"><Brand/>Feishu Codex</div>
      {state.migration?.length ? <>
        <h1>选择要保留的 Codex 机器人</h1>
        <p>只会连接选中的应用。原配置和聊天记录已备份到数据目录的 single-bot-backup 中。</p>
        {state.migration.map(item => <Row key={item.id} title={item.name} detail={item.appId}>
          <button onClick={async () => {
            if (await ask({title: '保留「' + item.name + '」？', message: '将迁移 ' + item.appId + ' 的配置。', confirm: '保留此应用'}))
              void post('migration', {id: item.id});
          }}>保留此应用</button>
        </Row>)}
      </> : <>
        <h1>连接飞书机器人</h1>
        <p>在飞书开发者后台打开「凭证与基础信息」，复制应用凭证。</p>
        {form}
        <PermissionImport/>
        <details><summary>首次使用指南</summary><Guide/></details>
      </>}
    </fieldset>
    {guidance}
    {feedback}
  </div>;
  const props = {state, post, save};
  const missing = state.permissionCheck?.items.filter(item => item.required && item.status === 'missing') ?? [];
  const incompatibilities = state.compatibility?.items.filter(item => item.status !== 'ok') ?? [];
  const feishuId = config.appId.length > 12 ? config.appId.slice(0, 8) + '••••' + config.appId.slice(-4) : 'cli_••••';
  return <Feedback.Provider value={feedback}>
    <div className="shell">
      <aside>
        <div className="brand"><Brand/>Feishu Codex</div>
        <nav>{(Object.keys(tabs) as (keyof typeof tabs)[]).map(key => {
          const Icon = tabs[key];
          return <button key={key} aria-label={key} aria-current={tab === key ? 'page' : undefined} onClick={() => navigate(key)}>
            <Icon size={18}/>{key}
            {key === '访问管理' && pending > 0 && <b title={pending + ' 个待授权账号'}>{pending}</b>}
          </button>;
        })}</nav>
        <footer>
          <button className={'capability-status' + (readyStatus ? ' ok' : '')} onClick={() => navigate('应用设置')}>
            <span className={connected ? 'online' : ''} title={state.connection.detail}>{feishuText}</span>
            <span className={codexReady ? 'online' : ''}
              title={starting ? desktop.reason : codexReady && desktop?.desktop?.mode === 'closed' ? 'Codex 桌面未打开，飞书仍可使用' : state.codex.error}>{codexText}</span>
            <ChevronRight size={15}/>
          </button>
          <div className="version"><Monitor size={14}/>本机运行<span>v{release}</span></div>
        </footer>
      </aside>
      <main>
        <div className="page">
          <header>
            <h1>{tab}</h1>
            {tab === '运行记录' && <span className="retention" title="自任务最后更新起保留 30 天，清理记录不会删除 Codex 会话。">保留 30 天</span>}
            <div className="actions">
              {saving && <small role="status">保存中…</small>}
              <button className="ghost command-help" aria-label="飞书命令" title="飞书命令" aria-haspopup="dialog"
                onClick={() => setShowCommands(true)}><SquareTerminal size={16}/><span>飞书命令</span></button>
              {native && (!independentDesktop || (preparingRuntime && !recovery)) && <button className="open-codex"
                disabled={busy || recovery || starting || preparingRuntime || openingDesktop || switchingDesktop}
                onClick={() => desktopAction(independentDesktop ? 'switchToShared' : 'openCodex')}>
                {independentDesktop ? '连接飞书' : '打开 Codex'}<ArrowUpRight size={16}/>
              </button>}
            </div>
          </header>
          {showCommands && <CommandHelp close={() => setShowCommands(false)}/>}
          {desktop?.preferencesWarning && <div className="notice-bar warning">{desktop.preferencesWarning}</div>}
          {guidance}
          {!offline && !showGuidance && tab !== '应用设置' && !readyStatus &&
            <div className="notice-bar warning">
              <span>{!connected ? feishuText : codexText}</span><button onClick={() => navigate('应用设置')}>查看设置<ChevronRight size={14}/></button>
            </div>}
          {readyStatus && !showGuidance && tab !== '应用设置' && missing.length > 0 &&
            <div className="notice-bar warning" role="status">
              <span>飞书配置不完整，{missing.map(item => item.title).join('、')}可能无法使用。</span>
              <button onClick={() => navigate('应用设置')}>查看详情<ChevronRight size={14}/></button>
            </div>}
          {!offline && !showGuidance && tab !== '应用设置' && incompatibilities.length > 0 &&
            <div className="notice-bar warning" role="status">
              <span>Codex 兼容性自检发现异常，{incompatibilities.map(item => item.title).join('、')}需关注。</span>
              <button onClick={() => navigate('应用设置')}>查看详情<ChevronRight size={14}/></button>
            </div>}
          <div className="content" ref={content}>
            <fieldset disabled={busy || offline} key={config.appId}>
              {tab === '运行记录' && <Records {...props} manage={() => navigate('访问管理')}/>}
              {tab === '访问管理' && <Access {...props} connected={connected} syncing={action === 'groups/sync'}/>}
              {tab === '对话与通知' && <Conversation {...props}/>}
              {tab === '应用设置' && <div className="settings application-settings">
                <h2>飞书连接</h2>
                <section className="settings-group">
                  <div className="connection-card">
                    <Brand/>
                    <div className="grow">
                      <div className="bot-heading">Codex<span className={connected ? 'online' : ''}>{feishuText}</span></div>
                      <small className="app-id">{feishuId}</small>
                    </div>
                    <div className="actions">
                      <button onClick={() => setEditing(true)}>修改凭证</button>
                      <button className={config.enabled ? 'destructive' : 'primary'} onClick={async () => {
                        if (config.enabled && !await ask({
                          title: '断开飞书连接？', message: '机器人将暂停收发飞书消息。应用凭证和授权会保留，随时可以重新连接。',
                          confirm: '断开连接', danger: true
                        })) return;
                        void post('connection', {enabled: !config.enabled});
                      }}>{config.enabled ? '断开连接' : '启动连接'}</button>
                    </div>
                  </div>
                  {!connected && state.connection.detail && <p className="warning-text">{state.connection.detail}</p>}
                  {!codexReady && !starting && <p className="warning-text">{state.codex.authenticated === false ? '请在 Codex 桌面登录。' : state.codex.error || codexText}</p>}
                  <RobotPermissions appId={config.appId} check={state.permissionCheck} connected={connected}
                    initiallyOpen={missing.length > 0} pending={action === 'permissions/check'}
                    recheck={() => perform('permissions/check', () => request('/api/permissions/check', {}))}/>
                  {state.compatibility !== undefined && <CodexCompatibility check={state.compatibility}
                    pending={action === 'compatibility/check'} recheck={() => post('compatibility/check', {})}/>}
                  {editing && <Panel title="修改飞书凭证" kind="modal" close={() => setEditing(false)}>{form}</Panel>}
                </section>
                <h2>启动与关闭</h2>
                <section className="settings-group">
                  {native?.getPreferences ? <>
                    <Row icon={MonitorCog} title="启动应用时同时打开 Codex" detail="关闭此选项后，请自行打开 Codex，飞书会自动连接。">
                      <Switch label="启动应用时同时打开 Codex" value={preferences?.openCodexOnLaunch ?? true} disabled={!preferences}
                        change={openCodexOnLaunch => saveDesktopPreferences({openCodexOnLaunch}, '启动偏好已保存，下次启动或重新双击应用图标时生效')}/>
                    </Row>
                    <Row icon={CirclePower} title="开机自动启动" detail="登录 Windows 后启动 Feishu Codex。">
                      <Switch label="开机自动启动" value={preferences?.openAtLogin ?? false} disabled={!preferences}
                        change={openAtLogin => saveDesktopPreferences({openAtLogin}, '开机自启设置已保存')}/>
                    </Row>
                    <Row icon={PanelBottomClose} title="点击窗口关闭按钮"
                      detail={preferences?.closeWindowAction === 'quit' ? '退出前会检查运行中的任务。' : '收起到托盘，任务和飞书连接继续运行。'}>
                      <Select label="点击窗口关闭按钮" value={preferences?.closeWindowAction || 'tray'} disabled={!preferences}
                        change={v => saveDesktopPreferences({closeWindowAction: v as 'tray' | 'quit'}, '关闭窗口方式已保存')}>
                        <option value="tray">收起到托盘</option><option value="quit">退出 Feishu Codex</option>
                      </Select>
                    </Row>
                    {preferencesError && <p role="alert">无法读取桌面设置，{preferencesError}</p>}
                  </> : <p>启动与关闭设置仅在桌面应用中可用。</p>}
                </section>
                <h2>关于应用</h2>
                <section className="settings-group">
                  <Row icon={BookOpen} title={'Feishu Codex  ·  v' + release}
                    detail={updateText && <span role="status" title={updateText}>{updateText}</span>}>
                    <div className="actions">
                      {nativeUpdates ? <button disabled={updateBusy} onClick={() => desktopAction('checkForUpdates')}>
                        {update?.phase === 'checking' ? <><LoaderCircle size={14} className="spin"/>检查中…</> : '检查更新'}
                      </button> : <a className="button" href="https://github.com/xinyu68/feishu-codex/releases/latest" target="_blank" rel="noopener noreferrer">检查更新</a>}
                      {nativeUpdates && update?.phase === 'available' && <button onClick={() => desktopAction('downloadUpdate')}>下载更新</button>}
                      {nativeUpdates && update?.phase === 'ready' && <button className="primary" onClick={() => desktopAction('installUpdate')}>安装并重启</button>}
                    </div>
                  </Row>
                  <details className="diagnostics">
                    <summary><CircleHelp size={17}/>帮助与诊断</summary>
                    <Guide/>
                    <p>在飞书私聊发送 /help 查看命令，发送 /usage 查看套餐余量。在群里请先 @机器人。</p>
                    <div className="actions">
                      <button onClick={() => setShowCommands(true)}>查看飞书命令<ChevronRight size={14}/></button>
                      <button onClick={() => navigate('访问管理')}>管理访问权限<ChevronRight size={14}/></button>
                    </div>
                    <details className="technical"><summary>本机技术日志</summary>
                      {native && <button onClick={() => desktopAction('openLogs')}>打开日志目录</button>}
                      {state.logs.length ? state.logs.map(entry => <div className="log" key={entry.id}>
                        <small>{time(entry.at)} · {entry.level}</small><span>{entry.text}</span>
                      </div>) : <p>暂无日志</p>}
                    </details>
                  </details>
                </section>
                {native && <button className="ghost quit" disabled={update?.phase === 'installing'} onClick={() => desktopAction('quit')}>
                  <LogOut size={15}/>退出应用
                </button>}
              </div>}
            </fieldset>
          </div>
          {feedback}
        </div>
      </main>
    </div>
  </Feedback.Provider>;
}

function CommandHelp({ close }: { close: () => void }) {
  const [group, setGroup] = useState(false);
  return <Panel title="飞书命令" close={close}>
    <div className="command-guide">
      <div className="tabs" role="group" aria-label="聊天类型">
        <button aria-pressed={!group} onClick={() => setGroup(false)}>私聊</button>
        <button aria-pressed={group} onClick={() => setGroup(true)}>群聊</button>
      </div>
      {group ? <p>先 @机器人，再输入命令，例如 <strong>@机器人 /tasks</strong>。每个群使用独立会话，引用旧消息只补充背景。</p>
        : <p>直接发送问题即可。引用机器人的历史回复，可临时接着上次的话题聊。</p>}
      {commandSections(group).map(({ title, commands }) => <section key={title}>
        <h3>{title}</h3>
        <dl>{commands.map(([name, description]) => <div key={name}>
          <dt><code>{name}</code></dt>
          <dd>{description}<CopyButton text={name} label={' ' + name}/></dd>
        </div>)}</dl>
      </section>)}
      {group && <p>机器人管理员可从 <strong>/tasks</strong> 选择并停止他人的任务。只有任务发起人能审批和回答问题。</p>}
    </div>
  </Panel>;
}

// Keep open forms mounted in case the user cancels the native quit prompt.
function ShutdownStatus({ reason }: { reason?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="shutdown" aria-label="正在退出 Feishu Codex" onCancel={event => event.preventDefault()}>
    <Brand/>
    <h2>Feishu Codex</h2>
    <p role="status"><LoaderCircle className="spin" size={16} aria-hidden="true"/>{reason || '正在关闭后台服务…'}</p>
  </dialog>;
}
