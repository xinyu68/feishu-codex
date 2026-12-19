export type PermissionInput = {
  scopes?: Array<{ scope: string; token_types?: string[] }>;
  events?: string[];
  callbacks?: string[];
  callbackMode?: string;
};

type Issue = { kind: 'scope' | 'event' | 'callback' | 'config'; code: string; detail: string };
type Status = 'ok' | 'missing' | 'unknown';
export type PermissionCheck = {
  checking: boolean;
  checkedAt?: string;
  items: Array<{ id: string; title: string; required: boolean; status: Status; issues: Issue[] }>;
  note?: string;
};

// Each scope requirement accepts any listed alternative. Only its first, recommended
// scope goes into the import file. Never request a broader permission as a fallback.
type Requirement = Omit<Issue, 'detail'> & { alternatives?: string[]; label?: string };
type Feature = { id: string; title: string; required?: boolean; needs: Requirement[] };
const scope = (code: string, ...alternatives: string[]): Requirement => ({ kind: 'scope', code, alternatives });
const event = (code: string, label: string): Requirement => ({ kind: 'event', code, label });
const receive = event('im.message.receive_v1', '接收消息');
const readChat = scope('im:chat:read', 'im:chat', 'im:chat:readonly');
const readHistory = scope('im:message:readonly', 'im:message', 'im:message.history:readonly');
const contacts = ['contact:contact:access_as_app', 'contact:contact:readonly', 'contact:contact:readonly_as_app'];

const features: Feature[] = [
  { id: 'private', title: '接收私聊消息', required: true, needs: [
    scope('im:message.p2p_msg:readonly', 'im:message.p2p_msg'), receive,
  ] },
  { id: 'send', title: '发送和回复消息', required: true, needs: [
    scope('im:message:send_as_bot', 'im:message', 'im:message:send'),
  ] },
  { id: 'group', title: '接收群聊 @ 消息', needs: [
    scope('im:message.group_at_msg:readonly', 'im:message.group_at_msg', 'im:message.group_at_msg.include_bot:readonly',
      'im:message.group_msg', 'im:message.group_msg:readonly', 'im:message.group_msg.include_bot:read'), receive,
  ] },
  { id: 'groupSync', title: '同步群聊列表和资料', needs: [readChat] },
  { id: 'groupEvents', title: '群聊变动通知', needs: [
    readChat, scope('im:chat.members:bot_access', 'im:chat', 'im:chat:readonly'),
    event('im.chat.member.bot.added_v1', '机器人进群'), event('im.chat.member.bot.deleted_v1', '机器人被移出群'),
    event('im.chat.disbanded_v1', '解散群'), event('im.chat.updated_v1', '群配置修改'),
  ] },
  { id: 'quote', title: '读取引用消息', needs: [scope('im:message:readonly', 'im:message')] },
  { id: 'context', title: '按需读取群聊上下文', needs: [readHistory, scope('im:message.group_msg')] },
  { id: 'contact', title: '获取姓名和头像', needs: [
    scope('contact:contact.base:readonly', ...contacts), scope('contact:user.base:readonly', ...contacts),
  ] },
  { id: 'attachments', title: '收发图片和文件', needs: [readHistory, scope('im:resource', 'im:resource:upload')] },
  { id: 'reactions', title: '表情反馈', needs: [scope('im:message.reactions:write_only', 'im:message')] },
  { id: 'cardUpdate', title: '更新进度卡片', needs: [scope('im:message:send_as_bot', 'im:message', 'im:message:update')] },
  { id: 'cardAction', title: '卡片按钮交互', needs: [
    { kind: 'callback', code: 'card.action.trigger' }, { kind: 'config', code: 'websocket' },
  ] },
];

export const selfCheckScope = 'application:application:self_manage';

function importJson(selected: Feature[]) {
  const tenant = new Set([selfCheckScope]);
  for (const feature of selected) {
    for (const need of feature.needs) if (need.kind === 'scope') tenant.add(need.code);
  }
  return JSON.stringify({ scopes: { tenant: [...tenant], user: [] } }, null, 2);
}

export const essentialPermissionJson = importJson(features.filter(feature => feature.required));
export const permissionJson = importJson(features);

export function evaluatePermissions(input: PermissionInput): PermissionCheck['items'] {
  return features.map(({ id, title, required = false, needs }) => {
    const issues: Issue[] = [];
    let missing = false;
    for (const { kind, code, alternatives, label } of needs) {
      const issue = (detail: string, unknown = false) => {
        issues.push({ kind, code, detail });
        if (!unknown) missing = true;
      };
      if (kind === 'scope') {
        const matches = input.scopes?.filter(row => row.scope === code || alternatives?.includes(row.scope));
        if (matches?.some(row => row.token_types?.includes('tenant'))) continue;
        if (!matches || matches.some(row => !row.token_types?.length)) issue('无法确认应用身份权限', true);
        else if (matches.some(row => row.token_types?.includes('user'))) issue('仅开通了用户身份，请补充应用身份权限');
        else issue('缺少应用身份权限');
      } else if (kind === 'event') {
        if (!input.events) issue('无法确认是否订阅' + label, true);
        else if (!input.events.includes(code)) issue('未订阅' + label);
      } else if (kind === 'callback') {
        if (!input.callbacks) issue('无法确认卡片回调', true);
        else if (!input.callbacks.includes(code)) issue('未订阅卡片回传交互');
      } else if (!input.callbackMode) {
        issue('无法确认卡片回调方式', true);
      } else if (input.callbackMode !== code) {
        issue('卡片回调方式需选择长连接');
      }
    }
    return { id, title, required, status: missing ? 'missing' : issues.length ? 'unknown' : 'ok', issues };
  });
}
