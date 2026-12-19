import { memo, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowUpRight, CheckCircle2, ChevronRight, CircleDashed, CircleX, Clock3, FileSearch, History,
  LoaderCircle, MessageCircle, MessagesSquare, ShieldQuestion, SlidersHorizontal, UserRound, UsersRound
} from 'lucide-react';
import { errorMessage, request } from './api';
import { CopyButton, Empty, Panel, SearchBox, Select, type Post } from './Controls';
import { Avatar, groupName, Identifier, IdentityTools, person, stamp } from './Management';
import type { AppState, Task, TaskDetail } from './types';

const labels: Record<string, string> = {
  received: '已接收', submitting: '提交中', submitted: '运行中', completed: '已完成', failed: '失败', uncertain: '待确认'
};
const terminal = (status: string) => ['completed', 'failed', 'uncertain'].includes(status);
function elapsed(task: Task) {
  const end = terminal(task.status) ? Date.parse(task.updatedAt) : Date.now();
  const seconds = Math.max(0, Math.round((end - Date.parse(task.at)) / 1000));
  if (!Number.isFinite(seconds)) return '未知';
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + '时' : '') +
    (seconds >= 60 ? Math.floor(seconds / 60) % 60 + '分' : '') + seconds % 60 + '秒';
}
function Duration({task}: {task: Task}) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (terminal(task.status)) return;
    const timer = setInterval(() => tick(x => x + 1), 1000);
    return () => clearInterval(timer);
  }, [task.status]);
  return <span className="duration">{elapsed(task)}</span>;
}

function Status({status}: {status: string}) {
  const Icon = status === 'completed' ? CheckCircle2 : status === 'failed' ? CircleX
    : status === 'uncertain' ? ShieldQuestion : status === 'received' ? CircleDashed : LoaderCircle;
  return <span className={'badge ' + status}>
    <Icon size={14} className={Icon === LoaderCircle ? 'spin' : ''}/>{labels[status] || '待确认'}
  </span>;
}

const dateStamp = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: 'long', day: 'numeric'});
function groupByDay(rows: Task[], limit: number) {
  const today = new Date();
  const now = dateStamp.format(today);
  today.setDate(today.getDate() - 1);
  const yesterday = dateStamp.format(today);
  const days = new Map<string, {count: number; tasks: Task[]}>();
  for (const [index, task] of rows.entries()) {
    const date = dateStamp.format(new Date(task.at));
    const label = date === now ? '今天' : date === yesterday ? '昨天' : date;
    const day = days.get(label) ?? {count: 0, tasks: [] as Task[]};
    day.count++;
    if (index < limit) day.tasks.push(task);
    else if (!day.tasks.length) break;
    days.set(label, day);
  }
  return days;
}
const clock = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});

const Result = memo(function Result({text}: {text: string}) {
  return <div className="markdown">
    <Markdown remarkPlugins={[remarkGfm]} components={{
      img: ({alt}) => <span>{alt || '[图片]'}</span>,
      a: ({href, children}) => /^https?:\/\//i.test(href || '')
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>,
      table: ({children}) => <div className="table-scroll"><table>{children}</table></div>
    }}>{text}</Markdown>
  </div>;
});

type RecordProps = { state: AppState; post: Post };
function Detail({task, post, state, close}: RecordProps & {task: Task; close: () => void}) {
  const [details, setDetails] = useState<TaskDetail>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    void request<TaskDetail>('/api/records/detail', {id: task.id})
      .then(data => { if (live) setDetails(data); })
      .catch(e => { if (live) setError(errorMessage(e)); });
    return () => { live = false; };
  }, [task.id, task.updatedAt, task.summary, attempt]);
  const profile = state.config.actors?.[task.actorId];
  const name = person(state.config, task.actorId, task.sender);
  const prompt = details?.request || task.summary;
  return <Panel title="任务详情" close={close}>
    <div className="identity">
      <Avatar profile={profile} name={name}/>
      <div className="grow"><strong>{name}</strong><small>{task.group ? groupName(state.config, task.chatId) : '私聊'}</small></div>
      <Status status={task.status}/>
    </div>
    <div className="timing">
      <Clock3 size={14}/>{stamp(task.at)}<span>·</span>耗时 <Duration task={task}/>
    </div>
    {error ? <div role="alert">{error}<button onClick={() => retry(x => x + 1)}>重试</button></div>
      : !details ? <p role="status">读取任务详情…</p> : <>
        <div className="session-line">
          <div className="grow">{details.title || '历史任务'}<small>{details.cwd}</small></div>
          {details.threadId && <button onClick={() => post('open-thread', {threadId: details.threadId})}>打开会话<ArrowUpRight size={15}/></button>}
        </div>
        <div className="block-title">用户请求{prompt && <CopyButton label="用户请求" text={prompt}/>}</div>
        <div className="prompt">{prompt || '未找到可确认的历史请求'}</div>
        {details.error && <details className="failure">
          <summary>异常信息</summary><pre>{details.error}</pre>
        </details>}
        {(details.result || task.status === 'completed') && <>
          <div className="block-title">执行结果{details.result && <CopyButton label="执行结果" text={details.result}/>}</div>
          {details.result ? <Result text={details.result}/> : <p>未找到可确认的历史结果</p>}
        </>}
        <IdentityTools post={post} profile={profile} id={task.actorId}/>
        <details className="technical"><summary>技术详情</summary>
          {terminal(task.status) && <small>{task.status === 'uncertain' ? '最后更新于 ' : '结束于 '}{stamp(task.updatedAt)}</small>}
          <Identifier label="聊天 ID" value={task.chatId}/><Identifier label="消息 ID" value={task.id}/>
          {details.threadId && <Identifier label="会话 ID" value={details.threadId}/>}
          {details.turnId && <Identifier label="轮次 ID" value={details.turnId}/>}
        </details>
      </>}
  </Panel>;
}

export function Records({state, post, manage}: RecordProps & {manage: () => void}) {
  const tasks = state.operations || [];
  const [source, setSource] = useState('');
  const [actor, setActor] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState('');
  const [limit, setLimit] = useState(30);
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const recover = () => {
    setError('');
    void request('/api/records', {}).catch(e => setError(errorMessage(e)));
  };
  useEffect(recover, []);
  useEffect(() => { setLimit(30); list.current?.scrollTo(0, 0); }, [query, actor, status, source]);

  const groups = [...new Set(tasks.filter(t => t.group).map(t => t.chatId))];
  const people = new Map<string, string>();
  for (const t of tasks) if (!people.has(t.actorId)) people.set(t.actorId, person(state.config, t.actorId, t.sender));
  const keyword = query.trim().toLowerCase();
  const rows = tasks.filter(t => (!actor || t.actorId === actor) && (!status || t.status === status) &&
    (!source || source === (t.group ? 'group' : 'private') || t.chatId === source) &&
    (!keyword || [t.summary, person(state.config, t.actorId, t.sender), t.group ? groupName(state.config, t.chatId) : '私聊']
      .some(value => value?.toLowerCase().includes(keyword))));
  const days = groupByDay(rows, limit);
  const selected = tasks.find(task => task.id === opened);
  return <div className="records">
    <div className="filters">
      <SearchBox label="搜索任务、群聊或发起人" value={query} change={setQuery}/>
      <Select label="任务来源" icon={MessagesSquare} value={source} change={setSource}>
        <option value="">全部来源</option><option value="private">私聊</option><option value="group">全部群聊</option>
        {groups.map(id => <option key={id} value={id}>{groupName(state.config, id)}</option>)}
      </Select>
      <Select label="发起人" icon={UserRound} value={actor} change={setActor}>
        <option value="">全部发起人</option>
        {[...people].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Select>
      <Select label="任务状态" icon={SlidersHorizontal} value={status} change={setStatus}>
        <option value="">全部状态</option>
        {Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </Select>
    </div>
    {error && <div role="alert">{error}<button onClick={recover}>重试</button></div>}
    <div className="record-scroll" ref={list}>
      {[...days].map(([day, entries]) => <section key={day} className="day">
        <h2>{day}<span>{entries.count}</span></h2>
        {entries.tasks.map(task => {
          const name = person(state.config, task.actorId, task.sender);
          const from = task.group ? groupName(state.config, task.chatId) : '私聊';
          const Source = task.group ? UsersRound : MessageCircle;
          return <button key={task.id} className="list-row task" aria-haspopup="dialog" onClick={() => setOpened(task.id)}>
            <Avatar profile={state.config.actors?.[task.actorId]} name={name}/>
            <span className="grow">
              <strong className="ellipsis" title={task.summary}>{task.summary || '历史任务'}</strong>
              <small className="meta"><Source size={13}/><span className="ellipsis" title={from + ' · ' + name}>{from} · {name}</span>
                <span>·</span><time dateTime={task.at} title={stamp(task.at)}>{clock.format(new Date(task.at))}</time>
              </small>
            </span>
            <Duration task={task}/><Status status={task.status}/><ChevronRight className="row-arrow" size={15}/>
          </button>;
        })}
      </section>)}
      {!rows.length && (tasks.length ? <Empty icon={FileSearch} title="没有符合条件的任务">
        <button onClick={() => { setActor(''); setSource(''); setStatus(''); setQuery(''); }}>清除搜索和筛选</button>
      </Empty> : <Empty icon={History} title="暂无运行记录">
        {!state.config.allowedActors.length && !state.config.allowedGroups?.length ? <>
          <p>先在飞书私聊机器人，再到「访问管理」里授权自己的账号。</p>
          <button onClick={manage}>管理访问权限<ChevronRight size={14}/></button>
        </> : <p>私聊机器人或在已启用的群里 @机器人，任务就会显示在这里。</p>}
      </Empty>)}
      {rows.length > limit && <button className="load-more" onClick={() => setLimit(limit + 30)}>显示更多任务</button>}
    </div>
    {selected && <Detail key={selected.id} task={selected} state={state} post={post} close={() => setOpened('')}/>}
  </div>;
}
