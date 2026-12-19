import { cleanBridgeText, hasFeishuHeader } from './discovery.js';
import type { Store } from './store.js';
import type { CodexRuntime, Operation } from './types.js';

/** Read historical tasks by exact thread and turn. Never infer a request from a nearby message. */
export class TaskRecords {
  private recovered = new WeakMap<Operation, { request?: string; result?: string }>();
  private loading?: Promise<void>;
  private lastAttempt = 0;
  constructor(private store: Store, private runtime: CodexRuntime) {}

  list() {
    return Object.values(this.store.state.operations).filter(op => op.source === 'feishu')
      .sort((a, b) => b.at.localeCompare(a.at)).map(op => {
        const { id, actorId, chatId, at, updatedAt, status, sender } = op;
        const summary = op.summary || (op.request ?? this.recovered.get(op)?.request)?.slice(0, 120);
        return { id, actorId, chatId, at, updatedAt, status, sender, summary, group: this.store.isGroup(chatId) };
      });
  }

  details(op: Operation) {
    const binding = op.threadId ? this.store.state.threadBindings[op.threadId] : undefined;
    const saved = Object.values(this.store.state.results).find(r => r.chatId === op.chatId && r.threadId === op.threadId
      && (r.sourceId === op.id || r.turnId === op.turnId));
    const old = this.recovered.get(op);
    return { id: op.id, cwd: op.cwd, threadId: op.threadId, turnId: op.turnId, error: op.error,
      title: binding?.chatId === op.chatId ? binding.title : saved?.title,
      request: op.request ?? old?.request, result: op.result ?? saved?.text ?? old?.result };
  }

  recover(active: () => boolean, changed: () => void) {
    if (this.loading || Date.now() - this.lastAttempt < 60_000) return;
    this.lastAttempt = Date.now();
    this.loading = this.readMissing(active, changed).finally(() => { this.loading = undefined; });
    return this.loading;
  }

  private async readMissing(active: () => boolean, changed: () => void) {
    const state = this.store.state;
    const byThread = new Map<string, Operation[]>();
    for (const op of Object.values(state.operations).reverse()) {
      if (op.source !== 'feishu' || !op.threadId || !op.turnId || op.request || this.recovered.has(op)
        || this.store.isExcludedThread(op.threadId) || state.threadBindings[op.threadId]?.chatId !== op.chatId) continue;
      const rows = byThread.get(op.threadId) ?? [];
      rows.push(op);
      byThread.set(op.threadId, rows);
    }
    for (const [thread, rows] of byThread) {
      if (!active() || this.store.state !== state) return;
      const history = await this.runtime.history(thread, rows.map(row => row.turnId!)).catch(() => []);
      if (!active() || this.store.state !== state) return;
      for (const op of rows) {
        if (state.operations[op.id] !== op) continue;
        const messages = history.filter(m => m.turnId === op.turnId);
        const users = messages.filter(m => m.role === 'user');
        const replies = messages.filter(m => m.role === 'assistant' && (!m.phase || m.phase === 'final_answer'));
        const peers = rows.filter(row => row.turnId === op.turnId);
        // Only a unique start and a unique follow-up can be attributed without guessing.
        // Never rely on arrival order of concurrent steering messages.
        const complete = users.length === peers.length
          && peers.filter(row => row.mode !== 'steer').length === 1
          && users.every(m => hasFeishuHeader(m.text) || m.text.startsWith('This message arrived through Feishu'));
        const input = op.mode === 'steer'
          ? complete && peers.length === 2 ? users[1] : undefined
          : complete ? users[0] : undefined;
        if (input) {
          const request = cleanBridgeText(input.text);
          if (request) this.recovered.set(op, { request, result: replies.at(-1)?.text });
        }
      }
      changed();
    }
  }
}
