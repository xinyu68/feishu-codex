// Read-only integration check against a running desktop. Never print tokens or conversations.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeProbe } from '../desktop/host.mjs';
import { availableSessions, matchSession, sessionSecret } from '../desktop/native-link.mjs';
import { inspectWindows, closeWindowsInspectors } from '../desktop/windows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(process.env.FEISHU_CODEX_DATA_DIR || path.join(process.env.USERPROFILE, '.feishu-codex'), 'desktop');
const link = path.join(directory, 'native');
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
try {
  const sessions = await availableSessions(link);
  const snapshot = await inspectWindows(root, [18792,8790,...sessions.map(s => s.port)]);
  const session = matchSession(snapshot, sessions);
  if (!session) throw Error('没有找到唯一且正在连接的 Codex 桌面。');
  const official = path.join(path.dirname(snapshot.desktopRoots[0].exe), 'resources', 'codex.exe');
  if (await digest(session.cli) !== await digest(official)) throw Error('当前后台与官方桌面版本不一致，请在任务空闲后重启 Codex。');
  const active = JSON.parse(await fs.readFile(path.join(link,'active.json'),'utf8'));
  if (session.proxy !== active.proxy || session.url !== active.url) throw Error('飞书服务尚未连接当前桌面。');
  const result = await runtimeProbe(session.url, {credential:await sessionSecret(link,session.proxy),account:true});
  const status = await (await fetch('http://127.0.0.1:18792/status',{signal:AbortSignal.timeout(3000)})).json();
  if (!result.authenticated || !status.nativeDesktop || !status.canWrite || status.runtime?.pid !== session.server) {
    throw Error('请确认官方 Codex 已登录并已连接飞书。');
  }
  console.log('已验证官方桌面、后台版本与归属、连接凭据和飞书服务状态。');
} finally { closeWindowsInspectors(); }
