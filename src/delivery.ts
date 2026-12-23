import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { renderCard } from './feishu.js';
import type { FeishuTransport, FeishuSendOptions, MessageCard } from './types.js';

export const bytes = (text: string) => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(text) }));
export function fitsCard(card: MessageCard) {
  const content = JSON.stringify(renderCard(card, 'oc_size', 'estimate'));
  return Buffer.byteLength(JSON.stringify({ content })) < 26_000;
}
export function excerpt(value: string, size = 600) {
  const prefix = value.slice(0, size).replace(/[\uD800-\uDBFF]$/, '');
  return prefix.length < value.length ? prefix + '…' : prefix;
}

/** Leave space for post envelopes and numbering. Oversized code blocks become attachments. */
export function segments(text: string, limit = 22_000): string[] {
  if (bytes(text) <= limit) return [text];
  const parts: string[] = [];
  let block = '', pending = '', fence = '', table = false;
  let count = 0;
  const flush = () => {
    if (!block) return;
    const size = bytes(block);
    if (count + size > limit && pending) { parts.push(pending); pending = ''; count = 0; }
    if (size > limit && !/^\s*(```|~~~|\|)/.test(block)) {
      for (const ch of block) {
        const cost = bytes(ch) - bytes('');
        if (count + cost > limit - 64) { parts.push(pending); pending = ''; count = 0; }
        pending += ch; count += cost;
      }
    } else { pending += block; count += size; }
    block = '';
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = line.trimStart().match(/^(```|~~~)/)?.[1];
    if (fence) {
      block += line;
      if (marker === fence) { fence = ''; flush(); }
    } else if (marker) { flush(); table = false; fence = marker; block = line; }
    else if (/^\s*\|/.test(line)) { if (!table) flush(); table = true; block += line; }
    else { if (table || block.length > 3000) flush(); table = false; block += line; if (!line.trim()) flush(); }
  }
  flush();
  if (pending) parts.push(pending);
  return parts;
}

export async function deliverBody(transport: FeishuTransport, chat: string, text: string, options: FeishuSendOptions,
  sent: (id: string) => void = () => {}) {
  const parts = segments(text);
  const { mention, ...continuation } = options;
  let last = '';
  const remember = (id: string) => { if (!id) throw new Error('回复未确认'); last = id; sent(id); };
  const check = () => { options.signal?.throwIfAborted(); if (options.canSend && !options.canSend()) throw new Error('授权已撤销或任务已取消'); };
  check();
  if (parts.length > 3 || parts.some(p => bytes(p) > 22_000) || /(?:^|\n)\s*\|.*\|\s*\n\s*\|[- :|]+\|/.test(text) && bytes(text) > 8000) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-answer-'));
    const file = path.join(dir, 'Codex-完整回复.md');
    try {
      await fs.writeFile(file, text, { mode: 0o600 });
      check();
      remember(await transport.sendText(chat, excerpt(text, 400) + '\n\n以上为摘要，全文见 Markdown 附件。', options));
      check();
      remember(await transport.sendFile(chat, file, continuation));
    } finally { await fs.unlink(file).catch(() => {}); await fs.rmdir(dir).catch(() => {}); }
  } else {
    for (const [index, part] of parts.entries()) {
      check();
      const body = parts.length > 1 ? (index + 1) + '/' + parts.length + '\n' + part : part;
      const rich = /[\n`]|\*\*|\]\(/.test(body);
      const sendOptions = index === 0 ? options : continuation;
      if (rich && transport.sendPost) remember(await transport.sendPost(chat, body, sendOptions));
      else remember(await transport.sendText(chat, body, sendOptions));
    }
  }
  return last;
}
