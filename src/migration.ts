import fs from 'node:fs';
import path from 'node:path';
import { parseRoute } from './routing.js';
import { writeJson } from './atomic-json.js';
import type { BotProfile, BridgeConfig } from './types.js';

type Legacy = BridgeConfig & { bots?: BotProfile[]; engine?: string; defaultBotRemoved?: boolean; hermesNotificationTarget?: unknown };
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

/** The pre-upgrade snapshot stays immutable. Write config last as the commit marker. */
export function migrate(dir: string, selection?: string): { id: string; name: string; appId: string }[] {
  const configFile = path.join(dir, 'config.json');
  const stateFile = path.join(dir, 'state.json');
  const backup = path.join(dir, 'single-bot-backup');
  if (!fs.existsSync(configFile)) return [];
  let config: Legacy;
  try { config = read(configFile); } catch { throw new Error('无法读取本地配置 config.json，请修复 JSON 或恢复备份。'); }
  if (config.schema === 2) {
    // Keep existing whole-group grants. Invalidate older confirmation cards.
    const enabled = config.allowedGroups ?? [];
    const previous = enabled.filter(id => config.groups?.[id]?.mode !== 'all');
    if (previous.length || 'includeGroupContext' in config || Object.values(config.groups ?? {}).some(g => String(g.mode) === 'legacy' || 'context' in g)) {
      Reflect.deleteProperty(config, 'includeGroupContext');
      config.groups ??= {};
      config.allowedGroups = enabled.filter(id => !previous.includes(id));
      for (const id of new Set([...previous, ...Object.keys(config.groups)])) {
        const entry = config.groups[id];
        if (entry) Reflect.deleteProperty(entry, 'context');
        if (previous.includes(id) || String(entry?.mode) === 'legacy') {
          config.groups[id] = { ...entry, mode: 'off', epoch: (entry?.epoch ?? 0) + 1 };
        }
      }
      writeJson(configFile, config);
    }
    return [];
  }
  if (!fs.existsSync(backup)) {
    const staging = fs.mkdtempSync(path.join(dir, 'single-bot-stage-'));
    for (const file of [configFile, stateFile]) if (fs.existsSync(file)) fs.copyFileSync(file, path.join(staging, path.basename(file)));
    fs.renameSync(staging, backup);
  }
  config = read(path.join(backup, 'config.json'));
  const candidates = [...(config.defaultBotRemoved ? [] : [{ ...config, name: config.botName || 'Codex', id: 'default' }]), ...(config.bots ?? [])]
    .filter(bot => (!('engine' in bot) || !bot.engine || bot.engine === 'codex') && bot.appId);
  if (candidates.length > 1 && !selection) return candidates.map(({ id, name, appId }) => ({ id, name, appId }));
  const selected = selection ? candidates.find(bot => bot.id === selection) : candidates[0];
  if (selection && !selected) throw new Error('机器人选择无效');
  const id = selected?.id ?? 'default';
  const reset = !selected && (config.engine === 'hermes' || config.defaultBotRemoved || !!config.bots?.length);
  const { bots, engine, hermesNotificationTarget, defaultBotRemoved, ...next } = config;
  next.schema = 2;
  if (reset) Object.assign(next, { appId: '', appSecret: '', enabled: false, allowedActors: [], allowedGroups: [], botName: 'Codex', roleInstructions: '', privateRoleInstructions: '' });
  if (selected) {
    for (const key of ['appId', 'appSecret', 'enabled', 'allowedGroups', 'allowedActors', 'roleInstructions', 'privateRoleInstructions', 'model', 'effort'] as const) {
      Object.assign(next, { [key]: selected[key] });
    }
    next.botName = selected.name;
  }
  if (reset || next.appId !== config.appId) delete next.adminId;
  Reflect.deleteProperty(next, 'includeGroupContext');
  next.groups = Object.fromEntries((next.allowedGroups || []).map(key => [key, { mode: 'off', epoch: 1 }]));
  const previousGroups = next.allowedGroups ?? [];
  next.allowedGroups = [];
  const belongs = (key: string) => !reset && key !== 'local-preview' && parseRoute(key).botId === id;
  const raw = (key: string) => parseRoute(key).id;
  const target = next.desktopNotificationTarget;
  if (target) {
    if (!belongs(target.chatId) || target.botAppId !== next.appId) delete next.desktopNotificationTarget;
    else target.chatId = raw(target.chatId);
  }
  const snapshot = path.join(backup, 'state.json');
  if (fs.existsSync(snapshot)) {
    const state = read(snapshot);
    const excluded = new Set<string>();
    for (const item of Object.values<any>(state.consultationSessions ?? {})) excluded.add(item.threadId);
    for (const [thread, binding] of Object.entries<any>(state.threadBindings ?? {})) {
      if (!belongs(binding.chatId) || thread.startsWith('hermes:')) { excluded.add(thread); delete state.threadBindings[thread]; continue; }
      binding.chatId = raw(binding.chatId);
      delete binding.consultationIdentity;
      delete binding.groupHandoffPolicyVersion;
      if (typeof binding.roleInstructions === 'string') binding.roleInstructions = binding.roleInstructions.split('\nFeishu Codex 群协作规则更新')[0];
    }
    for (const key of ['consultationSessions','groupActorIdentities','botIdentities']) delete state[key];
    for (const key of ['conversations','history']) {
      const rows: Record<string, unknown> = {};
      for (const [chat, value] of Object.entries<any>(state[key] ?? {})) {
        if (!belongs(chat)) {
          if (key === 'conversations' && value.threadId) excluded.add(value.threadId);
          continue;
        }
        if (key === 'conversations') {
          value.chatId = raw(chat); value.rawChatId = value.chatId; value.botId = 'default';
          delete value.consultationIdentity;
          if (value.threadId && excluded.has(value.threadId)) continue;
        }
        rows[raw(chat)] = value;
      }
      state[key] = rows;
    }
    state.excludedThreads = [...excluded];
    for (const key of ['pendingActors', 'pendingGroups']) state[key] = (state[key] ?? [])
      .filter((row: any) => !reset && (row.botId ?? 'default') === id)
      .map((row: any) => ({ ...row, chatId: raw(row.chatId), botId: 'default' }));
    for (const key of ['notifications','operations','artifacts','messageSends']) {
      for (const [k, item] of Object.entries<any>(state[key] ?? {})) {
        if (!item.chatId || !belongs(item.chatId) || excluded.has(item.threadId)) { delete state[key][k]; continue; }
        item.chatId = raw(item.chatId);
        if (item.messageId) item.messageId = raw(item.messageId);
        if (item.status === 'registered' && (item.chatType === 'group' || previousGroups.includes(item.chatId))) item.status = 'cancelled';
      }
    }
    state.pendingActors = state.pendingActors.filter((item:any) =>
      state.conversations[item.chatId]?.chatType !== 'group' && !previousGroups.includes(item.chatId)
      && !state.pendingGroups.some((g:any) => g.chatId === item.chatId));
    if (id !== 'default' || reset || (config.bots ?? []).length) {
      delete state.groupProjects;
      for (const [key, op] of Object.entries<any>(state.operations ?? {})) if (key.startsWith('bot:')) {
        delete state.operations[key]; op.id = raw(key); state.operations[op.id] = op;
      }
      state.seen = Object.fromEntries(Object.entries(state.seen ?? {}).filter(([k]) => belongs(k)).map(([k,v]) => [raw(k),v]));
    }
    writeJson(stateFile, state);
  }
  writeJson(configFile, next);
  return [];
}
