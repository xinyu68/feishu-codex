import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import type { CodexRuntime } from '../src/types.js';
// This fixture uses a fake runtime and must not consult the production desktop write gate.
delete process.env.FEISHU_CODEX_WRITE_GATE_FILE;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-codex-api-ui-'));
const seed = new Store(directory);
seed.saveConfig({defaultWorkspace:directory,allowedActors:['ou_fixture'],enabled:false});
seed.pendingGroup('default','oc_team','ou_fixture');
seed.pendingActor('ou_other','oc_other');
seed.updateGroup('oc_team',{name:'需求讨论群'});
const runtime: CodexRuntime = {
  async run(){ throw new Error('管理界面不能启动新任务'); },
  async stop(){}, async release(){}, async close(){}, async models(){return [];}, async history(){return [];},
  async status(){return {available:true,authenticated:true};}
};
const app = await startServer({ port: 8796, dataDir: directory, codex: runtime, staticDir: path.resolve('build/ui'), feishu: {
  async verifyCredentials() {},
  createTransport(options) { return {
    async start() { options.onStatus('connected'); }, async close() { options.onStatus('stopped'); },
    async listGroups() { return [{ chatId: 'oc_team', name: '测试群聊' }]; },
    async sendText() { return ''; }, async sendCard() { return ''; }, async sendImage() { return ''; }, async sendFile() { return ''; },
    async updateCard() {}, async startTyping() { return async () => {}; },
  }; },
}, discovery: {
  async projects(){return [];}, async threads(){return [];},
} });
let closing = false;
const close = async () => {
  if (closing) return; closing = true;
  await app.close();
  if (path.dirname(directory) === os.tmpdir() && path.basename(directory).startsWith('feishu-codex-api-ui-')) fs.rmSync(directory, { recursive: true, force: true });
};
process.once('SIGINT', () => { void close(); }); process.once('SIGTERM', () => { void close(); });
