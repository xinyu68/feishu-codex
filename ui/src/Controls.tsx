import { createContext, createElement, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, Copy, Search, X, type LucideIcon } from 'lucide-react';
import type { AppState, Config } from './types';

export type Post = (route: string, data: Record<string, unknown>) => Promise<boolean>;
export type Save = (data: Partial<Config>) => Promise<boolean>;
export type SettingsProps = { state: AppState; post: Post; save: Save };

type Confirmation = { title: string; message: string; confirm: string; danger?: boolean };
const Ask = createContext<(options: Confirmation) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(Ask);
export const Feedback = createContext<ReactNode>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [prompt, setPrompt] = useState<Confirmation & { resolve: (value: boolean) => void }>();
  const finish = (answer: boolean) => {
    prompt?.resolve(answer);
    setPrompt(undefined);
  };
  return <Ask.Provider value={options => new Promise(resolve => setPrompt({ ...options, resolve }))}>
    {children}
    {prompt && <Panel title={prompt.title} close={() => finish(false)} kind="confirm">
      <p>{prompt.message}</p>
      <div className="actions end">
        <button onClick={() => finish(false)}>取消</button>
        <button className={prompt.danger ? 'danger' : 'primary'} onClick={() => finish(true)}>{prompt.confirm}</button>
      </div>
    </Panel>}
  </Ask.Provider>;
}

type PanelProps = { title: string; close: () => void; children: ReactNode; kind?: 'drawer' | 'modal' | 'confirm' };
export function Panel({title, close, children, kind = 'drawer'}: PanelProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdrop = useRef(false);
  const feedback = useContext(Feedback);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className={kind} ref={ref} aria-label={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onPointerDown={event => { backdrop.current = event.target === event.currentTarget; }}
    onClick={event => { if (backdrop.current && event.target === event.currentTarget) close(); }}>
    <div className="panel-inner">
      <div className="panel-head">
        <h2>{kind === 'confirm' && <CircleAlert size={19}/>}{title}</h2>
        <button className="icon ghost" aria-label="关闭" onClick={close}><X size={18}/></button>
      </div>
      <div className="panel-body">{children}</div>
      {kind !== 'confirm' && feedback}
    </div>
  </dialog>;
}

export function Switch({label, value, disabled, change}: {
  label: string; value: boolean; disabled?: boolean; change: (next: boolean) => void;
}) {
  return <input aria-label={label} className="switch" type="checkbox" checked={value}
    disabled={disabled} onChange={e => change(e.currentTarget.checked)}/>;
}

export function Select({label, value, change, children, disabled, icon: Icon}: {
  label: string; value: string; change: (next: string) => void; children: ReactNode; disabled?: boolean; icon?: LucideIcon;
}) {
  return <span className={'select' + (Icon ? ' filter' : '') + (Icon && value ? ' selected' : '')}>
    {Icon && <Icon size={15}/>}
    <select aria-label={label} value={value} onChange={e => change(e.target.value)} disabled={disabled}>
      {CSS.supports('appearance: base-select') && <button type="button">{createElement('selectedcontent')}</button>}
      {children}
    </select>
    <ChevronDown size={14}/>
  </span>;
}

export function Row({title, detail, children, icon: Icon}: {
  title: ReactNode; detail?: ReactNode; children?: ReactNode; icon?: LucideIcon;
}) {
  return <div className="setting-row">
    {Icon && <Icon size={17}/>}
    <div className="grow">{title}{detail && <small>{detail}</small>}</div>
    {children}
  </div>;
}

export function SearchBox({value, change, label}: {value: string; change: (next: string) => void; label: string}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current?.closest('dialog[open]')) ref.current.focus();
    function focusSearch(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k'
        && (!document.querySelector('dialog[open]') || ref.current?.closest('dialog[open]'))) {
        event.preventDefault();
        ref.current?.focus();
      }
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);
  return <div className="search">
    <Search size={16}/>
    <input ref={ref} type="search" value={value} aria-label={label} placeholder={label}
      onChange={e => change(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') change(''); }}/>
    {value ? <button className="icon ghost" aria-label="清空搜索" onClick={() => {change(''); ref.current?.focus();}}>
      <X size={15}/>
    </button> : <kbd>Ctrl K</kbd>}
  </div>;
}

export function Empty({icon: Icon, title, children}: {icon: LucideIcon; title: string; children: ReactNode}) {
  return <div className="empty">
    <div className="empty-icon"><Icon size={28} strokeWidth={1.65}/></div>
    <h3>{title}</h3>{children}
  </div>;
}

export function CopyButton({label, text, showLabel}: {label: string; text: string; showLabel?: boolean}) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!message || (showLabel && message === '请手动复制')) return;
    const timer = setTimeout(() => setMessage(''), 2000);
    return () => clearTimeout(timer);
  }, [message, showLabel]);
  const action = '复制' + label;
  return <><button type="button" className={showLabel ? undefined : 'copy ghost'} title={action} aria-label={action}
    onClick={async () => {
      try { await navigator.clipboard.writeText(text); setMessage('已复制'); }
      catch { setMessage('请手动复制'); }
    }}>
    {message === '已复制' ? <Check size={14}/> : <Copy size={14}/>}
    {showLabel ? <span aria-live="polite">{message || action}</span> : message}
  </button>
  {showLabel && message === '请手动复制' &&
    <textarea aria-label={label + ' JSON'} value={text} readOnly onFocus={e => e.currentTarget.select()}/>}
  </>;
}
