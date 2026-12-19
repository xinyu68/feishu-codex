import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, ChevronDown, CircleAlert, CircleHelp, RefreshCw, ShieldCheck } from 'lucide-react';
import { essentialPermissionJson, permissionJson, selfCheckScope, type PermissionCheck } from '../../src/feishu-permissions';
import { CopyButton, Row, Select } from './Controls';

export function PermissionImport({appId}: {appId?: string}) {
  const [scope, setScope] = useState('all');
  const href = 'https://open.feishu.cn/app' + (appId && /^cli_[a-f\d]{16}$/i.test(appId) ? '/' + appId : '');
  return <div className="permission-import">
    <div className="actions">
      <Select label="权限配置范围" value={scope} change={setScope}>
        <option value="all">完整功能</option>
        <option value="essential">基础私聊</option>
      </Select>
      <CopyButton key={scope} label="权限配置" showLabel text={scope === 'all' ? permissionJson : essentialPermissionJson}/>
      {appId && <a href={href} target="_blank" rel="noopener noreferrer">飞书开发者后台<ArrowUpRight size={13}/></a>}
    </div>
    <small>在飞书「权限管理」中批量导入应用身份权限。{scope === 'all' ? '完整配置包含读取群消息的权限。' : '仅含私聊收发和配置检查权限。'}事件和回调需另行配置。{appId && '发布新版本后请重新检测。'}</small>
  </div>;
}

const kindLabel = { scope: '应用权限', event: '事件', callback: '回调', config: '配置' };

export function RobotPermissions({appId, check, connected, initiallyOpen, pending, recheck}: {
  appId: string; check?: PermissionCheck; connected: boolean; initiallyOpen: boolean; pending: boolean; recheck: () => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const checking = pending || check?.checking;
  const items = check?.items ?? [];
  const missing = items.filter(item => item.status === 'missing');
  const unknown = items.filter(item => item.status === 'unknown');
  const ok = items.filter(item => item.status === 'ok');
  const [status, tone] = !connected ? ['等待连接'] : checking ? ['正在检测…']
    : missing.some(item => item.required) ? [missing.length + ' 项配置不完整', 'warning-text']
    : missing.length ? [missing.length + ' 项可选功能配置不完整']
    : unknown.length || (!items.length && check?.note) ? ['待确认']
    : ok.length ? ['配置正常', 'complete'] : ['尚未检测'];
  const detail = !connected ? '连接飞书后可重新检测。' : check?.checkedAt
    ? '上次检测 ' + new Date(check.checkedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    : undefined;
  const [note, afterScope] = check?.note?.split(selfCheckScope) ?? [];
  return <>
    <Row icon={ShieldCheck} title={<div className="permission-heading">机器人配置检查
      <span role="status" className={tone}>{status}</span>
    </div>} detail={detail}>
      <div className="actions">
        <button type="button" className="ghost" aria-expanded={open} aria-controls="permission-details" onClick={() => setOpen(!open)}>
          {open ? '收起详情' : '查看详情'}<ChevronDown size={14}/>
        </button>
        <button type="button" disabled={!connected || checking} onClick={recheck}>
          <RefreshCw size={14} className={checking ? 'spin' : ''}/>重新检测
        </button>
      </div>
    </Row>
    <div className="permission-details" id="permission-details" hidden={!open}>
      {check?.note && <div className="permission-note">
        <p>{note}{afterScope !== undefined && <><code>{selfCheckScope}</code>{afterScope}</>}</p>
        {afterScope !== undefined && <CopyButton label={selfCheckScope} text={selfCheckScope}/>}
      </div>}
      <PermissionImport appId={appId}/>
      {[...missing, ...unknown].map(item => <div key={item.id} className="permission-item">
        <div className="permission-heading">
          {item.status === 'missing' ? <CircleAlert size={15} className="warning-text"/> : <CircleHelp size={15}/>}
          <strong>{item.title}</strong>
          <span>{item.required ? '必需' : '可选'} · {item.status === 'missing' ? '配置不完整' : '待确认'}</span>
        </div>
        {item.issues.map((issue, i) => <div className="permission-issue" key={i}>
          <p>{issue.detail}</p>
          {issue.code && <div className="identifier">{kindLabel[issue.kind]}<code>{issue.code}</code>
            <CopyButton label={issue.code} text={issue.code}/>
          </div>}
        </div>)}
      </div>)}
      {ok.length > 0 && <div className="permission-ok" role="group" aria-label="已配置">
        {ok.map(item => <span key={item.id}><CheckCircle2 size={14}/>{item.title}</span>)}
      </div>}
    </div>
  </>;
}
