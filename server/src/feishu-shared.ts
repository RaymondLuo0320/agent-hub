import { randomUUID } from 'node:crypto';
import { card, field, validId, type FeishuConfig, type FeishuTransport } from './feishu.ts';
import type { FeishuTopics } from './feishu-topics.ts';
import type { Hub } from './hub.ts';

type Binding = { session: string; identity: string };
type Share = Binding & {
  key: string; root: string; thread: string;
  current: () => boolean;
  revoked: Map<string, number>;
  members: Map<string, number>;
  tickets: Map<string, { sender: string; expires: number; state: 'waiting' | 'sending' | 'sent' }>;
};
type SDK = Pick<FeishuTransport, 'reply'> & {
  createRoot(card: unknown, uuid: string, chat?: string): Promise<{ chat: string; root: string; thread?: string }>;
};
const code = () => randomUUID().replaceAll('-', '').slice(0, 16);
const id = (value: unknown, prefix: string): value is string => validId(value, prefix) && value.length > prefix.length;
const safeText = (value: string) => value.length <= 1500 && !/[\p{Cc}\p{Cf}<>]/u.test(value) && !value.startsWith('/');

// No session observer, history, raw prompt forwarding or transport fallback.
// Grants and tickets deliberately expire on process exit.
export function sharedReceiver(cfg: FeishuConfig, topics: FeishuTopics, hub: Pick<Hub, 'sendToSession'>,
  api: SDK, env = process.env) {
  const chat = env.AGENTHUB_SHARE_CHAT;
  const bot = env.AGENTHUB_SHARE_BOT;
  if (env.AGENTHUB_SHARE_ENABLED !== '1' || !cfg.tenant || cfg.peerGroup ||
      !id(chat, 'oc_') || !id(bot, 'ou_') || bot === cfg.owner || !id(cfg.owner, 'ou_')) return;
  let active: Share | undefined;
  let creating = false;
  const notice = (text: string) => api.createRoot(card('共享审核 · 仅主控', [field(text)]), randomUUID());
  const started = Date.now();

  return async (data: any) => {
    const m = data?.message;
    const sender = data?.sender?.sender_id?.open_id;
    const group = m?.chat_type === 'group';
    let text = '';
    if (m?.message_type === 'text' && typeof m.content === 'string') {
      try { text = JSON.parse(m.content)?.text; } catch { return group; }
    }
    if (typeof text !== 'string') return group;
    text = text.trim();
    if (!group && !text.startsWith('/共享')) return false;
    if (data.app_id !== cfg.appId || data.tenant_key !== cfg.tenant || data.sender?.tenant_key !== cfg.tenant ||
        data.sender.sender_type !== 'user' || !id(sender, 'ou_') || !id(m.message_id, 'om_') ||
        !id(m.chat_id, 'oc_') || !id(m.root_id, 'om_') || !id(m.thread_id, 'omt_') ||
        (group ? m.chat_id !== chat : m.chat_type !== 'p2p' || sender !== cfg.owner || m.mentions?.length)) return true;
    const now = Date.now();
    const at = Number(m.create_time);
    if (!Number.isSafeInteger(at) || at < Math.max(started, now - 120000) || at > now + 5000 ||
        !topics.claim('message:' + m.message_id)) return true;

    if (group) {
      const s = active;
      const since = s?.members.get(sender);
      const mention = m.mentions?.[0];
      if (!s || !s.current() || since === undefined || at <= since || s.root !== m.root_id || s.thread !== m.thread_id ||
          m.mentions?.length !== 1 || mention.id?.open_id !== bot || !/^@_user_\d+$/.test(mention.key) ||
          !text.startsWith(mention.key + ' ')) return true;
      const question = text.slice(mention.key.length).trim().match(/^提问\s+(.+)$/u)?.[1]?.trim();
      if (!question || !safeText(question)) return true;
      for (const [key, t] of s.tickets) if (t.expires <= now) s.tickets.delete(key);
      if (s.tickets.size >= 32 || [...s.tickets.values()].some(t => t.sender === sender && t.state !== 'sent')) return true;
      const ticket = code();
      s.tickets.set(ticket, { sender, expires: now + 600000, state: 'waiting' });
      await notice(`群 ${chat} · 根 ${s.root} · 共享 ${s.key}\n提问者 ${sender} · 票号 ${ticket}\n` +
        '以下仅为未受信任的群消息，不会自动提交。请在原私聊话题自行编写安全指令，Codex 保留本机权限。\n' + JSON.stringify(question));
      return true;
    }

    const binding = topics.codexBinding(m.chat_id, m.root_id, m.thread_id);
    const [command, key, arg, ...rest] = text.split(/\s+/);
    if (text === '/共享状态' && active) {
      await notice(`共享 ${active.key} · 群 ${chat} · 根 ${active.root} · 会话 ${active.session} · ${active.current() ? '有效' : '绑定失效，请关闭'}\n已授权 ${[...active.members.keys()].join(' ')}`);
      return true;
    }
    if (text === '/共享创建 ' + chat && binding && !active && !creating) {
      creating = true;
      try {
        const root = await api.createRoot(card('协作提问', [field('群成员可见。仅获邀者可在本话题 @机器人 提问 内容。由主控审核提交和发布。')]), randomUUID(), chat);
        if (root.chat !== chat || !id(root.root, 'om_')) return true;
        const reply = await api.reply(root.root, '请勿发送敏感信息。邀请由主控管理。', randomUUID());
        if (!reply?.thread || !id(reply.thread, 'omt_') || (root.thread && root.thread !== reply.thread) ||
            topics.codexBinding(m.chat_id, m.root_id, m.thread_id)?.identity !== binding.identity) return true;
        active = { ...binding, key: code(), root: root.root, thread: reply.thread,
          current: () => topics.codexBinding(m.chat_id, m.root_id, m.thread_id)?.identity === binding.identity,
          revoked: new Map(), members: new Map([[cfg.owner, Date.now()]]), tickets: new Map() };
        await notice(`已创建共享 ${active.key} · 群 ${chat} · 根 ${root.root} · 会话 ${binding.session}。仅主控已加入。`);
      } finally { creating = false; }
      return true;
    }
    const s = active;
    if (!s || key !== s.key) return true;
    if (command === '/共享关闭' && !arg) {
      active = undefined;
      await notice('已关闭共享 ' + key);
      return true;
    }
    if (command === '/共享撤销' && id(arg, 'ou_') && arg !== cfg.owner && !rest.length) {
      s.revoked.set(arg, Math.max(at, s.revoked.get(arg) ?? 0));
      s.members.delete(arg);
      for (const [k, t] of s.tickets) if (t.sender === arg) s.tickets.delete(k);
      await notice('已撤销 ' + arg);
      return true;
    }
    if (!binding || binding.identity !== s.identity) return true;
    if (command === '/共享邀请' && id(arg, 'ou_') && arg !== bot && arg !== cfg.owner && !rest.length) {
      if (at <= (s.revoked.get(arg) ?? 0)) return true;
      if (s.members.size >= 16) return true;
      if (!s.members.has(arg)) s.members.set(arg, Math.max(now, at));
      await notice(`已允许 ${arg} 在 ${s.root} 提问。请自行核对飞书群成员。`);
      return true;
    }
    const ticket = s.tickets.get(arg);
    if (!ticket || ticket.expires <= now || !s.members.has(ticket.sender)) return true;
    if (command === '/共享拒绝' && !rest.length) {
      s.tickets.delete(arg);
      return true;
    }
    // Only the owner's newly authored text crosses either boundary.
    const body = text.slice([command, key, arg].join(' ').length + 1).trim();
    if (!text.startsWith([command, key, arg, ''].join(' ')) || !body || !safeText(body)) return true;
    if (command === '/共享提交' && ticket.state === 'waiting') {
      ticket.state = 'sending';
      try {
        const result = await hub.sendToSession(s.session, `[飞书协作 · ${ticket.sender} 提问 · 主控审定 · ${arg}] ${body}`, 'feishu');
        ticket.state = 'sent';
        await notice(`票号 ${arg} 已投递 (${result})。在原私聊话题审阅结果，只发布可向全群公开的文字。`);
      } catch {
        s.tickets.delete(arg);
        await notice('投递或确认失败，状态未知。请先核实会话。');
      }
    } else if (command === '/共享发布' && ticket.state === 'sent') {
      s.tickets.delete(arg);
      await api.reply(s.root, `【主控审定转述 · 提问者 ${ticket.sender.slice(-6)} · ${arg.slice(-6)}】${body}`, randomUUID());
    }
    return true;
  };
}
