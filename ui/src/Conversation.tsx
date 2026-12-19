import { useState } from 'react';
import { BellRing, CircleHelp, Clock3, FileText, FolderOpen, ListFilter, MessageCircle, MessagesSquare, UserRound, UsersRound, Wifi } from 'lucide-react';
import { Panel, Row, Select, Switch, useConfirm, type SettingsProps } from './Controls';
import { person } from './Management';
import { errorMessage } from './api';
import type { Config } from './types';

function WorkspaceSettings({state, post, save}: SettingsProps) {
  const [next, setNext] = useState<{path: string; sessions: Record<string, string>}>();
  const [error, setError] = useState('');
  const ask = useConfirm();
  const current = state.config.groupWorkspace || state.config.defaultWorkspace;
  const choose = window.feishuCodex?.chooseWorkspace;
  const pick = async (group: boolean) => {
    setError('');
    try {
      const value = await choose?.();
      if (!value) return;
      if (!group) { await save({defaultWorkspace: value}); return; }
      if (value === current) return;
      const sessions = Object.fromEntries(Object.entries(state.groupSessions || {}).map(([chat, c]) => [chat, c.threadId]));
      if (!Object.keys(sessions).length) await save({groupWorkspace: value});
      else setNext({path: value, sessions});
    } catch (e) { setError(errorMessage(e)); }
  };
  const reset = async () => {
    if (!next || !await ask({
      title: '重置全部 ' + Object.keys(next.sessions).length + ' 个群会话？',
      message: '原会话会保留为历史会话。各群下一次提问时，将在新目录中创建独立会话。',
      confirm: '确认重置', danger: true
    })) return;
    if (await post('groups/reset', {groupWorkspace: next.path, sessions: next.sessions})) setNext(undefined);
  };
  const busy = Object.values(state.groupSessions || {}).some(s => s.busy);
  return <>
    {[false, true].map(group => {
      const path = group ? current : state.config.defaultWorkspace;
      return <Row key={String(group)} icon={group ? UsersRound : MessageCircle}
        title={group ? '群聊默认工作目录' : '私聊默认工作目录'}
        detail={<span className="workspace-folder-path ellipsis" title={path}>{path || '未设置'}</span>}>
        {choose && <button aria-label={group ? '选择群聊文件夹' : '选择私聊文件夹'} onClick={() => pick(group)}>
          <FolderOpen size={15}/>选择文件夹
        </button>}
      </Row>;
    })}
    {error && <div role="alert">{error}</div>}
    {next && <Panel title="更改群聊默认目录" kind="modal" close={() => setNext(undefined)}>
      <div className="path-preview"><FolderOpen size={16}/>{next.path}</div>
      <p>仅更改默认目录时，现有 {Object.keys(next.sessions).length} 个群会话仍使用原目录。要让所有群改用新目录，可以同时重置群会话。</p>
      {busy && <p className="warning-text">群聊任务正在运行，完成后才可以重置。</p>}
      <div className="actions end">
        <button onClick={() => setNext(undefined)}>取消</button>
        <button disabled={busy} onClick={reset}>更改并重置群会话</button>
        <button className="primary" onClick={async () => {
          if (await save({groupWorkspace: next.path})) setNext(undefined);
        }}>仅更改默认目录</button>
      </div>
    </Panel>}
  </>;
}

export function Conversation(props: SettingsProps) {
  const {state, save} = props;
  const {config} = state;
  const [invalid, setInvalid] = useState(false);
  const toggle = (key: 'progress' | 'notifyDesktopRequests' | 'autoNotifyDesktop' | 'notifyConnectionIssues', label: string) =>
    <Switch label={label} value={config[key] !== false} change={value => save({[key]: value})}/>;
  return <div className="settings conversation">
    <h2>工作目录</h2>
    <section className="settings-group"><WorkspaceSettings {...props}/></section>
    <h2>对话偏好</h2>
    <section className="settings-group">
      <Row icon={MessagesSquare} title="私聊显示任务进度">{toggle('progress', '私聊显示任务进度')}</Row>
      <details className="instructions">
        <summary><FileText size={17}/>对话指令</summary>
        <p>通用指令与私聊或群聊指令一起使用。离开输入框时自动保存，从下一条飞书消息起生效。清空后恢复默认。</p>
        <Instruction name="commonInstructions" label="通用指令" config={config} save={save}/>
        <Instruction name="privateRoleInstructions" label="私聊指令" config={config} save={save}/>
        <Instruction name="roleInstructions" label="群聊指令" config={config} save={save}/>
      </details>
    </section>
    <h2>桌面通知</h2>
    <section className="settings-group">
      <Row icon={UserRound} title="默认通知私聊" detail={!state.notificationTargets?.length ? '请先在飞书私聊机器人并授权账号。' : undefined}>
        <Select label="默认通知私聊" value={config.desktopNotificationTarget?.chatId || ''} change={value => {
          const target = state.notificationTargets?.find(t => t.chatId === value);
          void save({desktopNotificationTarget: target ? {chatId: target.chatId, actorId: target.actorId, botAppId: target.botAppId} : null});
        }}>
          <option value="">未指定</option>
          {state.notificationTargets?.map(t => <option key={t.chatId} value={t.chatId}>{person(config, t.actorId)}</option>)}
        </Select>
      </Row>
      <Row icon={BellRing} title="自动通知桌面任务结果" detail="群会话仅在明确要求时发回原群。">
        {toggle('autoNotifyDesktop', '自动通知桌面任务结果')}
      </Row>
      {config.autoNotifyDesktop && <div className="sub-controls">
        <Row icon={ListFilter} title="通知范围">
          <Select label="通知范围" value={config.desktopNotificationMode} change={value => {
            setInvalid(false);
            void save({desktopNotificationMode: value as Config['desktopNotificationMode']});
          }}>
            <option value="all">全部任务</option><option value="long">仅长任务</option>
          </Select>
        </Row>
        {config.desktopNotificationMode === 'long' && <Row icon={Clock3} title="最短时长"
          detail={invalid && <span role="alert">请输入 1 到 1440 之间的整数。</span>}>
          <label className="minutes">
            <input required type="number" aria-label="最短时长（分钟）"
              min={1} max={1440} defaultValue={config.desktopNotificationMinMinutes} onChange={() => setInvalid(false)}
              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              onBlur={e => {
                const field = e.currentTarget;
                setInvalid(!field.validity.valid);
                if (field.validity.valid && field.valueAsNumber !== config.desktopNotificationMinMinutes) {
                  void save({desktopNotificationMinMinutes: field.valueAsNumber});
                }
              }}/>
            分钟
          </label>
        </Row>}
      </div>}
      <Row icon={CircleHelp} title="转发桌面审批和提问到私聊">
        {toggle('notifyDesktopRequests', '转发桌面审批和提问到私聊')}
      </Row>
      <Row icon={Wifi} title="通知连接异常与恢复">
        {toggle('notifyConnectionIssues', '通知连接异常与恢复')}
      </Row>
    </section>
  </div>;
}

function Instruction({name, label, config, save}: {
  name: keyof NonNullable<Config['instructionDefaults']>; label: string; config: Config; save: SettingsProps['save'];
}) {
  const [draft, setDraft] = useState<{text: string; saving?: boolean}>();
  const initial = config.instructionDefaults?.[name] ?? '';
  const value = draft?.text ?? config[name] ?? initial;
  const commit = async (text: string) => {
    const pending = {text: text || initial, saving: true};
    setDraft(pending);
    const ok = await save({[name]: text});
    // A response to an earlier blur must not discard a newer edit.
    setDraft(current => current !== pending ? current : ok ? undefined : {text: value});
  };
  const group = name === 'roleInstructions';
  return <div className="instruction">
    <div className="row">
      <label htmlFor={name}>{label}</label>
      <button type="button" className="ghost" aria-label={label + '恢复默认'} disabled={value === initial}
        onMouseDown={e => { if (document.activeElement?.id === name) e.preventDefault(); }}
        onClick={() => void commit('')}>恢复默认</button>
    </div>
    <textarea id={name} name={name} value={value} maxLength={group ? 13000 : 12000} rows={group ? 6 : 3}
      aria-describedby={group ? 'group-instruction-hint' : undefined}
      placeholder={name === 'privateRoleInstructions' ? '留空则仅使用通用指令' : '留空恢复默认'}
      onChange={e => setDraft({text: e.target.value})}
      onBlur={() => { if (draft && !draft.saving) void commit(draft.text.trim()); }}/>
    {group && <small id="group-instruction-hint">编辑时请保留需要的普通成员限制。指令依赖模型判断，未隔离本机权限。</small>}
  </div>;
}
