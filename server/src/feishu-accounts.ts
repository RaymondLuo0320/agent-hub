import { randomBytes, randomUUID } from 'node:crypto';
import type { HubDB } from './db.ts';
import type { Hub, SessionChange } from './hub.ts';
import { card, field, parseFeishuEvent, validId, type AccountReceiver, type FeishuConfig,
  type FeishuConnector, type FeishuScope, type FeishuTransport } from './feishu.ts';
import { FeishuDM } from './feishu-dm.ts';
import { FeishuTopics } from './feishu-topics.ts';

type Grant = { id: string; user: string; tenant: string; chat?: string; since: number;
  room?: string; bot?: string; roomSince?: number; roomId?: string };
type Route = { topics: FeishuTopics; dm?: FeishuDM; chat: string; check: () => Promise<void> };
type Invite =
  | { kind: 'dm'; token: string; until: number; pending?: { user: string; tenant: string; chat: string; check: string } }
  | { kind: 'room'; room: string; bot: string; since: number; until: number; user?: string;
      pending?: { tenant: string; check: string } };
const code = () => randomBytes(12).toString('hex');
const valid = (value: unknown, prefix: string): value is string => validId(value, prefix) && value.length > prefix.length;
const management = /^\/(添加副账号|接入副账号|确认接入|解除副账号|双账号状态|绑定协作群|确认加入|确认群绑定|解除协作群|同步到群|停止群同步)(?:\s|$)/u;
const groupHelp = '请确认是两个本人账号和本机器人的私密群。若未开通 im:chat.members:read，可由个人账号担任群主、公司账号担任群管理员。';
const bound = '协作群已绑定。在主账号的 Codex 私聊话题内发送 /同步到群 即可同步后续消息。';

// One authenticated SDK connection, separate destinations, menus, callbacks and outboxes.
// A new grant never reuses a previous account's topic bindings or pending approvals.
export function feishuAccounts(db: HubDB, hub: Hub, cfg: FeishuConfig, api: FeishuConnector,
  primary: FeishuTopics, pairUrl?: string) {
  if (!cfg.tenant || cfg.peerGroup) throw new Error('双账号需要主账号的租户信息');
  const scope = JSON.stringify([cfg.appId, cfg.tenant, cfg.owner]);
  db.db.exec('CREATE TABLE IF NOT EXISTS feishu_account_grants (scope TEXT PRIMARY KEY, binding TEXT NOT NULL)');
  const record = db.db.prepare('SELECT binding FROM feishu_account_grants WHERE scope=?').pluck().get(scope);
  let grant: Grant | undefined = typeof record === 'string' ? JSON.parse(record) : undefined;
  let invite: Invite | undefined;
  let second: Route | undefined, group: Route | undefined;
  function save() {
    if (grant) db.db.prepare('INSERT OR REPLACE INTO feishu_account_grants VALUES (?,?)').run(scope, JSON.stringify(grant));
    else db.db.prepare('DELETE FROM feishu_account_grants WHERE scope=?').run(scope);
  }
  const notice = async (text: string, chat?: string) => {
    await api.createRoot(card('双账号协作', [field(text)]), randomUUID(), chat);
  };
  function removeGroup() {
    const old = group;
    group = undefined;
    invite = undefined;
    if (grant) {
      delete grant.room; delete grant.bot; delete grant.roomSince; delete grant.roomId;
      if (!grant.chat) grant = undefined;
      save();
    }
    old?.topics.unbindAll();
  }

  function route(current: Grant, room: boolean): Route {
    const chat = room ? current.room! : current.chat!;
    const dest: FeishuScope = { appId: cfg.appId, owner: room ? chat : current.user,
      tenant: current.tenant, bindingId: room ? current.roomId : current.id, collaborationRoom: room };
    const active = () => (room ? group : second) === result;
    const check = async () => {
      if (!active()) throw new Error('授权已解除');
      if (room && !await api.dedicatedGroup(chat, cfg.owner, current.user)) {
        if (active()) {
          removeGroup();
          void notice('群成员或群设置已变化，已解除群同步。').catch(() => {});
        }
        throw new Error('群成员校验失败');
      }
      if (!active()) throw new Error('授权已解除');
    };
    const transport: FeishuTransport = {
      async createRoot(body, key) {
        await check();
        const root = await api.createRoot(body, key, chat);
        if (root.chat !== chat) throw new Error('飞书返回的会话不匹配');
        return root;
      },
      async updateRoot(...args) { await check(); return api.updateRoot(...args); },
      async reply(...args) { await check(); return api.reply(...args); },
      async replyCard(...args) { await check(); return api.replyCard(...args); },
      async replyFile(...args) { await check(); return api.replyFile(...args); },
      uploadFile: api.uploadFile.bind(api), uploadFilePath: api.uploadFilePath.bind(api),
      downloadResource: api.downloadResource.bind(api), streamResource: api.streamResource.bind(api),
      isRecalled: api.isRecalled.bind(api), addReaction: api.addReaction.bind(api), removeReaction: api.removeReaction.bind(api),
    };
    const topics = new FeishuTopics(db, hub, transport, dest, active);
    const result: Route = { topics, chat, check,
      dm: room ? undefined : new FeishuDM(db, hub, topics, transport, dest, undefined, pairUrl, active) };
    return result;
  }
  if (grant) {
    if (grant.chat) second = route(grant, false);
    if (grant.room) group = route(grant, true);
  }

  async function bindRoom(chat: string, bot: string, since: number) {
    const current = grant;
    if (group) return notice('已有协作群。更换前请先在主账号私聊发送 /解除协作群。');
    const request: Invite = { kind: 'room', room: chat, bot, since, until: since + 600000 };
    invite = request;
    const user = await api.dedicatedPartner(chat, cfg.owner).catch(() => undefined);
    if (invite !== request || grant !== current || group || Date.now() >= request.until) return;
    if (!user || bot === user || (current && user !== current.user)) {
      invite = undefined;
      return notice('未能核对协作群成员。' + groupHelp);
    }
    if (!current) {
      request.user = user;
      return notice('请在 10 分钟内用公司账号在同一群的主界面 @机器人 /确认加入，再回到此私聊确认。');
    }
    invite = undefined;
    Object.assign(current, { room: chat, roomSince: Date.now(), roomId: randomUUID(), bot });
    save();
    group = route(current, true);
    await notice(bound);
  }

  const receive: AccountReceiver = async (type, raw) => {
    const data = raw as any;
    if (data?.app_id !== cfg.appId) return true;
    const m = data.message;
    const chat = type === 'action' ? data.context?.open_chat_id : type === 'recall' ? data.chat_id : m?.chat_id;
    if (!valid(chat, 'oc_')) return true;
    const destination = chat === group?.chat ? group : chat === second?.chat ? second : undefined;
    if (type === 'recall') {
      if (!destination) return false;
      if (data.tenant_key !== cfg.tenant && data.tenant_key !== grant?.tenant) return true;
      const event = parseFeishuEvent({ appId: cfg.appId, owner: cfg.owner }, type, data);
      if (event) await destination.topics.dispatch(event);
      return true;
    }
    const actor = type === 'action' ? data.operator : data.sender?.sender_id;
    const user = actor?.open_id;
    const tenant = type === 'action' ? actor?.tenant_key : data.sender?.tenant_key;
    const owner = user === cfg.owner;
    if (!valid(user, 'ou_') || (type === 'text' && data.sender?.sender_type !== 'user')) return true;
    const room = type === 'text' ? m?.chat_type === 'group' : destination === group && !!group;
    const directReply = room && type === 'text' && (m.mentions == null || (Array.isArray(m.mentions) && !m.mentions.length));
    // Full group delivery also includes unrelated chat. Filter it before parsing content or calling Feishu.
    if (directReply && (!group || destination !== group || !grant || (!owner && user !== grant.user) ||
        !group.topics.matchesRoomThread(chat, m.root_id, m.thread_id))) return true;
    const personal = owner && !room && !destination;
    const top = type === 'text' && !m.root_id && !m.thread_id && !m.parent_id;
    const now = Date.now();
    if (invite && now >= invite.until) invite = undefined;
    const at = Number(m?.create_time);
    const recent = Number.isSafeInteger(at) && at >= now - 120000 && at <= now + 5000;
    let text = '';
    if (type === 'text' && m?.message_type === 'text') {
      try { text = JSON.parse(m.content).text.trim(); } catch { return true; }
    } else if (type === 'text' && m?.message_type === 'post') {
      // Feishu may serialize a pasted command or a formatted @ as a rich post.
      const event = parseFeishuEvent({ appId: cfg.appId, owner: user, ...(room && {
        peerGroup: { chat, idType: 'open_id' as const, owners: new Map([[user, user]]) },
      }) }, type, data);
      if (event?.kind === 'text' && management.test(event.text.trim())) {
        if (event.attachments?.length || (!room && event.textWithMentions)) return true;
        text = event.text.trim();
      }
    }
    if (personal && !management.test(text)) return false;
    const expected = owner ? cfg.tenant : grant?.user === user ? grant.tenant : undefined;
    if (expected && tenant && tenant !== expected) return true;
    if (type === 'text' && !valid(tenant, '')) return true;
    // The event header can identify the receiving app's tenant; sender identity
    // on cross-organization messages comes from the authenticated sender field.
    if (!data.tenant_key || (data.tenant_key !== cfg.tenant && data.tenant_key !== (expected ?? tenant))) return true;
    if (type === 'text' && (!valid(m.message_id, 'om_') || (!room && m.chat_type !== 'p2p'))) return true;
    const claim = () => recent && primary.claim('account:' + m.message_id);

    if (personal) {
      if (!parseFeishuEvent(cfg, type, data) || m.mentions?.length || !claim()) return true;
      if (text === '/同步到群' || text === '/停止群同步') {
        const target = primary.codexBinding(chat, m.root_id, m.thread_id);
        const dest = group;
        if (!target || !dest) { await notice('请先绑定协作群，再在可写的 Codex 私聊话题内发送此命令。'); return true; }
        if (text === '/停止群同步') {
          dest.topics.setMode(target.session, 'unbound');
          await notice('已停止此会话的群同步。已发布的内容仍保留在群中。');
        } else {
          await dest.check();
          if (dest !== group || primary.codexBinding(chat, m.root_id, m.thread_id)?.identity !== target.identity) return true;
          if (!await dest.topics.open(target.session, false) || dest !== group) return true;
          await notice('已开启此会话的群同步。请进入群卡片话题续聊。飞书开通群消息权限后可直接发送，无需 @。');
        }
        return true;
      }
      if (!top) { await notice('请在主账号私聊主界面管理副账号。'); return true; }
      if (text === '/添加副账号' && !second) {
        invite = { kind: 'dm', token: code(), until: now + 600000 };
        await notice('若公司账号无法私聊，可改用主账号在专用群 @机器人 /绑定协作群。\n如需开通副账号私聊，请在 10 分钟内仅用自己的公司账号私聊本机器人发送下一行。不要发到群里。\n/接入副账号 ' + invite.token);
      } else if (text.startsWith('/确认接入 ') && !second && invite?.kind === 'dm' && invite.pending &&
          text === '/确认接入 ' + invite.pending.check) {
        const { user, tenant, chat } = invite.pending;
        grant = { ...grant, id: randomUUID(), user, tenant, chat, since: now };
        invite = undefined;
        save();
        second = route(grant, false);
        await notice('副账号已授权，可私聊发送 /设备。' + (group ? '原群同步继续生效。' : '需要群协作时，请在专用群中 @机器人 /绑定协作群。'));
      } else if (!grant && invite?.kind === 'room' && invite.user && invite.pending &&
          text === '/确认群绑定 ' + invite.pending.check) {
        const request = invite;
        const { user, room, bot, pending } = invite;
        const ok = await api.dedicatedGroup(room, cfg.owner, user).catch(() => false);
        if (invite !== request || grant) return true;
        invite = undefined;
        if (!ok || Date.now() >= request.until) {
          await notice('成员校验失败或邀请过期，请重新绑定。' + groupHelp);
          return true;
        }
        const since = Date.now();
        grant = { id: randomUUID(), user, tenant: pending.tenant, since, room, bot, roomSince: since, roomId: randomUUID() };
        save();
        group = route(grant, true);
        await notice(bound);
      } else if (text === '/解除副账号') {
        removeGroup();
        const old = second;
        second = undefined;
        grant = undefined;
        save();
        old?.topics.unbindAll();
        await notice('已解除副账号、群同步和待确认邀请。已开始或排队的任务不受影响。');
      } else if (text === '/解除协作群') {
        removeGroup();
        await notice('已解除协作群。' + (second ? '两个私聊仍独立可用。' : '仅保留主账号私聊。'));
      } else if (text === '/双账号状态' || (text === '/添加副账号' && grant)) {
        await notice('副账号' + (second ? '已开通私聊' : grant ? '仅限群内' : '未绑定') +
          '，协作群' + (group ? '已绑定' : invite?.kind === 'room' ? (invite.pending ? '待主账号私聊确认' : '待副账号在群内确认加入') : '未绑定') + '。');
      } else await notice('命令无效或邀请已过期。可用 /双账号状态 核对。');
      return true;
    }
    if (!second && invite?.kind === 'dm' && !invite.pending && !room && top && !owner &&
        (!grant || (user === grant.user && tenant === grant.tenant)) &&
        text === '/接入副账号 ' + invite.token && !m.mentions?.length &&
        tenant !== cfg.tenant && claim()) {
      const check = code();
      invite.pending = { user, tenant, chat, check };
      await notice('确认后此账号可查看与操作 Hub 会话。请仅在自己的主账号私聊主界面发送下一行，勿转发给其他人。\n/确认接入 ' + check, chat);
      return true;
    }
    const current = grant;
    if (room && type === 'text' && !directReply) {
      const mention = m.mentions?.[0];
      const bot = mention?.id?.open_id;
      if (m.mentions?.length !== 1 || !valid(bot, 'ou_') || bot === cfg.owner || bot === user || bot === current?.user ||
          !/^@_user_\d+$/.test(mention.key)) return true;
      if (m.message_type === 'text') {
        const index = text.indexOf(mention.key);
        if (index < 0 || /\d/.test(text.charAt(index + mention.key.length))) return true;
        text = text.replace(mention.key, '').trim();
      }
      if (owner && top && text === '/绑定协作群' && claim()) {
        await bindRoom(chat, bot, at);
        return true;
      }
      if (!current && !owner && top && text === '/确认加入' && claim() && invite?.kind === 'room' &&
          !invite.pending && invite.room === chat && invite.bot === bot && invite.user === user &&
          tenant !== cfg.tenant && at >= invite.since) {
        invite.pending = { tenant, check: code() };
        await notice('若刚才是你用公司账号在群内确认加入，请在此私聊主界面发送下一行。仅授权群内操作你选中的会话，未开通副账号私聊。不要转发。\n/确认群绑定 ' + invite.pending.check);
        return true;
      }
      if (!current || bot !== current.bot) return true;
    }
    if (!current || (!owner && user !== current.user) || (type === 'text' && (!Number.isSafeInteger(at) || at < current.since))) return true;
    if (room && type === 'text' && (!current.roomSince || at < current.roomSince)) return true;
    if (!destination || (room ? destination !== group : destination !== second || owner) || management.test(text)) return true;
    const scopeForEvent: FeishuScope = { appId: cfg.appId, owner: current.user,
      ...(room && { peerGroup: { chat, idType: 'open_id' as const,
        owners: new Map([[cfg.owner, cfg.owner], [current.user, current.user]]) } }) };
    const event = parseFeishuEvent(scopeForEvent, type, room && !directReply && type === 'text' && m.message_type === 'text'
      ? { ...data, message: { ...m, content: JSON.stringify({ text }) } } : data);
    if (!event) return true;
    if (directReply && event.kind === 'text' && (event.textWithMentions || /@_user_\d+\b/.test(event.text))) return true;
    await destination.check();
    if (room && event.kind === 'text' && !event.thread && !event.attachments?.length && claim()) {
      await notice('已收到群里的 @ 消息。请打开同步的会话卡片，进入卡片话题后发送消息。本次没有提交任务。', chat);
      return true;
    }
    if (destination.dm) await destination.dm.dispatch(event);
    else await destination.topics.dispatch(event);
    return true;
  };

  return {
    receive,
    observe(change: SessionChange) { second?.topics.observe(change); group?.topics.observe(change); },
    async flush() { await Promise.all([second?.topics.flush(), group?.topics.flush()]); },
  };
}
