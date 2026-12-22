import fs from 'node:fs/promises';
import path from 'node:path';
import { samePath, matchesEntry } from './lifecycle.mjs';
import { readJson } from './windows.mjs';

export async function availableSessions(directory) {
  const names = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const sessions = [];
  for (const name of names.filter(value => /^session-\d+\.json$/.test(value))) {
    const s = await readJson(path.join(directory, name)).catch(() => null);
    if (s?.version !== 1 || name !== 'session-' + s.proxy + '.json' || ![s.server,s.proxy,s.launcher].every(n => Number.isSafeInteger(n) && n > 0)) continue;
    const match = /^ws:\/\/127\.0\.0\.1:(\d{4,5})$/.exec(s.url);
    if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535 || typeof s.cli !== 'string' || !s.cli || typeof s.entry !== 'string') continue;
    const folder = path.dirname(s.entry);
    if (!samePath(path.dirname(folder),directory) || !/^link-[A-F0-9]{20}$/.test(path.basename(folder)) || path.basename(s.entry) !== 'desktop-link.cjs') continue;
    sessions.push({ ...s, folder, port: Number(match[1]) });
  }
  return sessions;
}

// A file or listening port alone is not evidence of ownership. Require the
// complete chain back to the single active Store desktop and its live socket.
export function matchSession(snapshot, sessions) {
  const roots = snapshot.desktopRoots || [];
  if (snapshot.unknownDesktop || roots.length !== 1) return null;
  const processes = new Map(snapshot.processes.map(p => [p.pid,p]));
  const valid = sessions.filter(s => {
    const cli = processes.get(s.server), node = processes.get(s.proxy), launcher = processes.get(s.launcher);
    if (!cli || !node || !launcher || !cli.startedAt || !samePath(cli.exe,s.cli) ||
        !samePath(node.exe,path.join(s.folder,'node.exe')) || !matchesEntry(node,s.entry) ||
        !samePath(launcher.exe,path.join(s.folder,'feishu-codex-link.exe')) ||
        cli.parentPid !== node.pid || node.parentPid !== launcher.pid ||
        !/\bapp-server\b/.test(cli.commandLine || '') || !cli.commandLine.includes('session-' + node.pid + '.key')) return false;
    let parent = launcher;
    const seen = new Set();
    while (parent && !seen.has(parent.pid) && parent.pid !== roots[0].pid) {
      seen.add(parent.pid);
      parent = processes.get(parent.parentPid);
    }
    if (!parent || parent.pid !== roots[0].pid) return false;
    const connections = snapshot.connections || [];
    return connections.some(c => c.pid === cli.pid && c.state === 'Listen' && c.localPort === s.port && c.localAddress === '127.0.0.1')
      && connections.some(c => c.pid === node.pid && c.state === 'Established' && c.remotePort === s.port && c.remoteAddress === '127.0.0.1');
  });
  return valid.length === 1 ? valid[0] : null;
}

export async function sessionSecret(directory, proxy) {
  const value = await fs.readFile(path.join(directory,'session-' + proxy + '.key'),'utf8');
  if (!/^[\w-]{43}$/.test(value)) throw Error('本机 Codex 连接凭据无效。');
  return value;
}
