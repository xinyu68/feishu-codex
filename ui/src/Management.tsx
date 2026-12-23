import { useId, useState } from 'react';
import {
  ArrowUpRight, Ellipsis, Folder, Info, RefreshCw, RotateCcw, ShieldCheck, UserRound, UserRoundMinus, UsersRound
} from 'lucide-react';
import { CopyButton, Empty, Panel, Row, SearchBox, useConfirm, type Post, type SettingsProps } from './Controls';
import type { Config, Profile } from './types';

export const stamp = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
}) : '时间未知';

export function person(config: Config, id: string, sender?: string) {
  const p = config.actors?.[id];
  return p?.alias || p?.name || sender || p?.sender || '未知用户 · ' + id.slice(-6);
}
export function groupName(config: Config, id: string) {
  const g = config.groups?.[id];
  return g?.alias || g?.name || config.departedGroupNames?.[id] || '群聊 · ' + id.slice(-6);
}

export function Avatar({profile, name, group = false}: {profile?: Profile; name: string; group?: boolean}) {
  const [failed, setFailed] = useState('');
  const base = group ? 'avatar group' : 'avatar';
  if (profile?.avatar && failed !== profile.avatar) {
    return <img className={base} src={profile.avatar} alt="" referrerPolicy="no-referrer" onError={() => setFailed(profile.avatar!)}/>;
  }
  const unknown = name.startsWith(group ? '群聊 · ' : '未知用户 · ');
  const tone = Array.from(name).reduce((sum, c) => (sum * 131 + c.charCodeAt(0)) >>> 0, 0) % 6;
  return <span className={base + ' tone-' + tone} aria-hidden="true">
    {unknown ? group ? <UsersRound size={18}/> : <UserRound size={18}/> : Array.from(name)[0]?.toUpperCase()}
  </span>;
}

export function Identifier({label, value}: {label: string; value: string}) {
  return <div className="identifier">
    <span>{label}</span><code>{value}</code><CopyButton label={label} text={value}/>
  </div>;
}

export function IdentityTools({post, id, profile, group = false}: {post: Post; id: string; profile?: Profile; group?: boolean}) {
  const field = group ? '群备注' : '用户备注';
  const update = (patch: Record<string, unknown>) => group ? post('groups', {chatId: id, ...patch}) : post('actors', {actorId: id, ...patch});
  return <details className="identity-tools">
    <summary>备注与详情</summary>
    <form className="actions" onSubmit={e => {
      e.preventDefault();
      void update({alias: new FormData(e.currentTarget).get('alias')});
    }}>
      <input key={profile?.alias} name="alias" maxLength={80} defaultValue={profile?.alias} aria-label={field} placeholder={'添加' + field}/>
      <button>保存备注</button>
    </form>
    <Row title={profile?.name || profile?.sender || '未获取到飞书名称'}>
      <button className="ghost" onClick={() => update({refresh: true})}><RefreshCw size={14}/>刷新名称</button>
    </Row>
    <Identifier label={group ? '群聊 ID' : '用户 ID'} value={id}/>
  </details>;
}

function Entry({state, post, id, group, recent}: Omit<SettingsProps, 'save'> & {
  id: string; group: boolean; recent?: string;
}) {
  const {config} = state;
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const ask = useConfirm();
  const session = group ? state.groupSessions?.[id] : undefined;
  const profile = group ? config.groups?.[id] : config.actors?.[id];
  const enabled = group ? !!config.allowedGroups?.includes(id) : config.allowedActors.includes(id);
  const pending = !group && state.pendingActors.find(p => p.actorId === id);
  const name = group ? groupName(config, id) : person(config, id);
  const access = group ? enabled ? '已启用' : '未启用' : enabled ? '已授权' : '待授权';
  const badge = <span className={'grant ' + (enabled ? 'enabled' : group ? '' : 'pending')}>{access}</span>;
  const sessionName = session ? '[群聊] ' + name : enabled ? '等待首次提问' : '尚未创建会话';
  const receivesNotifications = !group && enabled && config.desktopNotificationTarget?.actorId === id;
  const tags = receivesNotifications && <span className="tag">默认通知接收人</span>;
  const changeGroup = async () => {
    if (await ask({
      title: (enabled ? '停用' : '启用') + '「' + name + '」？',
      message: enabled ? '排队和运行中的任务将停止，已有群会话会保留。'
        : '当前和未来加入的所有成员都可以向 Codex 提问。普通成员的限制依赖模型遵守指令，仍可能操作本机。请仅启用可信群聊。',
      confirm: enabled ? '确认停用' : '确认启用', danger: enabled
    })) await post('groups', {chatId: id, allow: !enabled});
  };
  const grant = async (allow: boolean, setup = false) => {
    const confirmed = await ask(allow ? {
      title: '允许「' + name + '」私聊' + (setup ? '并设为管理员？' : '？'),
      message: (setup ? '该账号将成为所有群共用的机器人管理员和默认通知接收人。' : '') +
        '群聊的只读限制不适用于私聊。该账号可查看 Codex 历史会话、读写本机文件和执行命令，可能接触你的隐私。请只授权你完全信任的人。',
      confirm: setup ? '确认设置' : '确认授权', danger: true
    } : {
      title: enabled ? '撤销授权？' : '拒绝申请？',
      message: '「' + name + '」将无法通过私聊使用机器人。' +
        (config.adminId === id ? '该账号仍是所有群的机器人管理员，可在「群聊」中取消。' : '群聊权限不受影响。') +
        (receivesNotifications ? '默认通知将暂停发送，可在「对话与通知」中更换接收人。' : ''),
      confirm: enabled ? '确认撤销' : '确认拒绝', danger: true
    });
    if (confirmed) await post('actors', {actorId: id, allow, setup});
  };
  const reset = async () => {
    if (!session || session.busy) return;
    if (await ask({
      title: '重置「' + name + '」的会话？', confirm: '确认重置', danger: true,
      message: '原会话会保留并标记为历史。下次提问时将在群聊默认目录创建新会话，引用旧消息也不会切回原会话。'
    })) await post('groups/reset', {sessions: {[id]: session.threadId}});
  };
  const change = group
    ? <button className={enabled ? 'destructive' : 'primary'} onClick={changeGroup}>{enabled ? '停用' : '启用全群'}</button>
    : <>
      <button className="destructive" onClick={() => grant(false)}>{enabled ? '撤销授权' : '拒绝'}</button>
      {!enabled && <button className="primary" onClick={() => grant(true)}>允许私聊</button>}
    </>;
  const openSession = session && <button onClick={() => post('open-thread', {threadId: session.threadId})}>
    打开会话<ArrowUpRight size={15}/>
  </button>;
  return <article className="entry">
    <button className="list-row" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <Avatar profile={profile} name={name} group={group}/>
      <span className="grow">
        <strong className="ellipsis" title={name}>{name}</strong>
        {group ? <small className="ellipsis">{sessionName}</small> :
          <span className="meta">{tags}{!enabled && pending && '申请于 ' + stamp(pending.lastSeenAt)}</span>}
      </span>
      <span className="recent" title={recent ? stamp(recent) : undefined}>
        {recent ? stamp(recent).slice(5) : '暂无记录'}
      </span>
      {badge}
    </button>
    <button className="ghost icon more" aria-label={name + '的更多操作'} popoverTarget={menuId}><Ellipsis size={18}/></button>
    <div popover="auto" id={menuId} className="menu" onClick={e => e.currentTarget.hidePopover()}>
      <button onClick={() => setOpen(true)}>查看详情</button>
      {openSession}{change}
    </div>
    {open && <Panel title={group ? '群聊详情' : '私聊账号详情'} close={() => setOpen(false)}>
      <div className="identity">
        <Avatar profile={profile} name={name} group={group}/>
        <div className="grow"><strong>{name}</strong>
          {profile?.alias && profile.name && <small>{profile.name}</small>}<div className="meta">{tags}</div>
        </div>
        {badge}
      </div>
      <section className="settings-group">
        <Row title={group ? '群聊访问' : '私聊访问'}
          detail={group ? '启用后，全群成员可 @机器人 提问。需要补充其他群消息时，请先引用原消息。' : pending ? '申请于 ' + stamp(pending.lastSeenAt) : undefined}>
          <div className="actions">{change}</div>
        </Row>
        {pending && !config.allowedActors.length && !config.adminId && !config.desktopNotificationTarget && pending.chatId.startsWith('oc_') &&
          <Row title="首次设置" detail="同时允许私聊、管理所有群并接收默认通知。">
            <button onClick={() => grant(true, true)}>设为管理员并接收通知</button>
          </Row>}
      </section>
      {group && <>
        <h3>群聊会话</h3>
        <section className="settings-group">
          <Row title={sessionName} detail={session?.createdAt && '创建于 ' + stamp(session.createdAt)}>{openSession}</Row>
          <Row icon={Folder} title="工作目录" detail={session?.cwd || config.groupWorkspace || config.defaultWorkspace}/>
          {session && <Row title="重置群聊会话" detail={session.busy ? '请等待任务完成后再重置。' : '原会话会保留为历史会话。'}>
            <button disabled={session.busy} onClick={reset}><RotateCcw size={14}/>重置会话</button>
          </Row>}
        </section>
      </>}
      <IdentityTools id={id} post={post} profile={profile} group={group}/>
    </Panel>}
  </article>;
}

export function Access({state, post, save, connected, syncing}: SettingsProps & {connected: boolean; syncing: boolean}) {
  const {config, pendingActors} = state;
  const lastSync = state.groupsSyncedAt ? '上次成功同步 ' + stamp(state.groupsSyncedAt) : '尚未同步群聊';
  const [group, setGroup] = useState(true);
  const [query, setQuery] = useState('');
  const groups = [...new Set([...(state.pendingGroups || []).map(g => g.chatId), ...Object.keys(config.groups || {}), ...(config.allowedGroups || [])])];
  const actors = [...new Set([...pendingActors.map(a => a.actorId), ...config.allowedActors])];
  const items = group ? groups : actors;
  const last = new Map<string, string>();
  for (const task of state.operations || []) {
    if (task.group !== group) continue;
    const key = group ? task.chatId : task.actorId;
    if (!last.has(key)) last.set(key, task.at);
  }
  const ids = items.filter(id => {
    const profile = group ? config.groups?.[id] : config.actors?.[id];
    const name = group ? groupName(config, id) : person(config, id);
    return [name, profile?.name].some(value => value?.toLowerCase().includes(query.trim().toLowerCase()));
  });
  return <div className="access">
    <div className="access-switcher">
      <div className="tabs">
        {[true, false].map(g => <button key={String(g)} aria-pressed={g === group} onClick={() => {setGroup(g); setQuery('');}}>
          {g ? '群聊' : '私聊账号'}<span>{g ? groups.length : actors.length}</span>
          {!g && pendingActors.length > 0 && <i title={pendingActors.length + ' 个待授权账号'}/>}
        </button>)}
      </div>
      <div className="access-tools">
        <SearchBox label={group ? '搜索群聊或备注' : '搜索姓名或备注'} value={query} change={setQuery}/>
        {group && <button disabled={!connected || syncing} aria-busy={syncing}
          title={connected ? lastSync : '请先连接飞书。' + lastSync} onClick={() => post('groups/sync', {})}>
          <RefreshCw size={15} className={syncing ? 'spin' : undefined}/>{syncing ? '同步中…' : '同步群聊'}
        </button>}
      </div>
    </div>
    {group && <GroupAdmin state={state} save={save}/>}
    {ids.length > 0 ? <>
      <div className="column-labels"><span>{group ? '群聊与会话' : '私聊账号'}</span><span>最近使用</span><span>状态</span></div>
      {ids.map(id => <Entry key={id} state={state} post={post} id={id} group={group} recent={last.get(id)}/>)}
    </> : <Empty title={items.length ? '没有匹配的结果' : group ? '暂无群聊' : '暂无私聊账号'} icon={group ? UsersRound : UserRound}>
      {items.length ? <button onClick={() => setQuery('')}>清空搜索</button>
        : <p>{group ? '机器人进群后，群聊会自动出现在这里，默认未启用。' : '在飞书私聊一次机器人，就可以在这里授权。'}</p>}
    </Empty>}
    {group && <p className="hint"><Info size={15}/>普通成员的操作限制依赖模型判断，仍可能影响本机。请仅启用可信群聊。</p>}
  </div>;
}

function GroupAdmin({state, save}: Pick<SettingsProps, 'state' | 'save'>) {
  const {config, adminCandidates = []} = state;
  const current = config.adminId || '';
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const nameCounts = new Map<string, number>();
  for (const id of adminCandidates) {
    const name = person(config, id);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const display = (id: string) => {
    const name = person(config, id);
    return (nameCounts.get(name) ?? 0) > 1 ? name + ' · ' + id.slice(-6) : name;
  };
  const keyword = query.trim().toLowerCase();
  const matches = keyword ? adminCandidates.filter(id => [display(id), config.actors?.[id]?.name]
    .some(name => name?.toLowerCase().includes(keyword))) : adminCandidates;
  const removing = selected === '' && !!current;
  const canSave = removing || (selected !== undefined && selected !== current && matches.includes(selected));
  const close = () => { if (!saving) setSelected(undefined); };
  return <>
    <div className="group-admin">
      <Row icon={ShieldCheck} title={<div className="row">
        <strong>{current ? '机器人管理员' : '暂未设置管理员'}</strong>
        {current && <span className="ellipsis" title={display(current)}>{display(current)}</span>}
      </div>} detail="所有群聊共用，可启用或停用机器人、停止他人任务和修改文件。">
        <button aria-haspopup="dialog" onClick={() => { setQuery(''); setSelected(current); }}>设置</button>
      </Row>
    </div>
    {selected !== undefined && <Panel kind="modal" title="选择机器人管理员" close={close}>
      <div className="admin-picker">
        <SearchBox label="搜索姓名或备注" value={query} change={setQuery}/>
        <div className={adminCandidates.length >= 4 ? 'admin-options many' : 'admin-options'} role="radiogroup" aria-label="机器人管理员">
          <label>
            <span className="avatar" aria-hidden="true"><UserRoundMinus size={18}/></span>
            <span className="grow">不设置管理员</span>
            <input type="radio" name="group-admin" checked={selected === ''} onChange={() => setSelected('')} disabled={saving}/>
          </label>
          {matches.map(id => {
            const name = display(id);
            const profile = config.actors?.[id];
            return <label key={id}>
              <Avatar name={name} profile={profile}/>
              <span className="grow">
                <span className="ellipsis" title={name}>{name}</span>
                {profile?.alias && profile.name && <small className="ellipsis">{profile.name}</small>}
              </span>
              {id === current && <span className="tag">当前管理员</span>}
              <input type="radio" name="group-admin" aria-label={name} checked={selected === id}
                onChange={() => setSelected(id)} disabled={saving}/>
            </label>;
          })}
          {!matches.length && <p>{keyword ? '没有匹配的账号' : '暂无可选账号'}</p>}
        </div>
        {!adminCandidates.some(id => id !== current) &&
          <p>要添加其他账号，请让对方私聊机器人或在已启用的群里 @机器人 提问，无需授权私聊。</p>}
        <p aria-live="polite">{removing
          ? '所有群聊将暂时没有机器人管理员。已启用的群聊、私聊授权和默认通知接收人保持不变。'
          : '管理员可在所有群里启用或停用机器人、停止他人任务，并让 Codex 修改文件和执行命令。私聊授权和默认通知接收人保持不变。'}</p>
        <div className="actions end">
          {canSave && selected && <span className="grow ellipsis" title={display(selected)}>{current ? '更换为' : '设为'} {display(selected)}</span>}
          <button onClick={close} disabled={saving}>取消</button>
          <button className="primary" disabled={!canSave || saving} onClick={async () => {
            setSaving(true);
            if (await save({adminId: selected})) setSelected(undefined);
            setSaving(false);
          }}>{saving ? '保存中…' : '确认设置'}</button>
        </div>
      </div>
    </Panel>}
  </>;
}
