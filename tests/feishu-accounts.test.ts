import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { HubDB } from '../server/src/db.ts';
import type { Hub } from '../server/src/hub.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { FeishuConnector, feishuDispatcher } from '../server/src/feishu.ts';
import { feishuAccounts } from '../server/src/feishu-accounts.ts';

const cfg = { appId: 'cli_test', appSecret: 'fixture', owner: 'ou_main', tenant: 'personal' };
const id = 'device:codex';
const company = 'ou_second';
const room = 'oc_room';
const chat = 'oc_work';
const topic = { root_id: 'om_original', thread_id: 'omt_original' };
const groupTopic = { root_id: 'om_room', thread_id: 'omt_room' };

function fixture(t: TestContext) {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  db.upsertSession({ id, deviceId: 'device', localId: 'codex', agent: 'codex', cwd: '/fixture', title: 'test-project',
    status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 0, controls: { send: true, stop: false, model: true } },
    { generation: 'fixture', baseline: true });
  const sent: unknown[][] = [], created: { chat: string; body: string; card: string }[] = [], replies: string[] = [], primaryEvents: string[] = [];
  const hub = { nodes: new Map(), async sendToSession(...args: unknown[]) { sent.push(args); return 'accepted'; },
    async stopSession(session: string) { sent.push(['stop', session]); } } as unknown as Hub;
  const api = new FeishuConnector(cfg, {
    async create(input) {
      const { data } = input!;
      const target = data.receive_id;
      created.push({ chat: target, body: JSON.parse(data.content).body.elements[0].text.content, card: data.content });
      const suffix = target === room ? 'room' : target === chat ? 'work' : 'personal';
      return { code: 0, data: { chat_id: 'oc_' + suffix, message_id: 'om_' + suffix, thread_id: 'omt_' + suffix } };
    },
    async reply(input) {
      const { path, data } = input!;
      assert.ok(['om_room', 'om_work'].includes(path.message_id));
      replies.push(JSON.parse(data.content).text);
      return { code: 0, data: { thread_id: path.message_id === 'om_room' ? 'omt_room' : 'omt_work' } };
    },
    async patch() { return { code: 0 }; },
  });
  api.dedicatedPartner = async (c, a) => c === room && a === cfg.owner ? company : undefined;
  const primary = new FeishuTopics(db, hub, api, cfg);
  primary.setMode(id, 'active');
  db.db.prepare("UPDATE feishu_topics SET dm_chat='oc_personal',root='om_original',thread='omt_original'").run();
  let accounts = feishuAccounts(db, hub, cfg, api, primary);
  const dispatcher = feishuDispatcher(cfg, e => primaryEvents.push(e.chat), undefined, (type, raw) => accounts.receive(type, raw));
  let serial = 0;
  const invoke = (event: unknown, type = 'im.message.receive_v1', tenant = cfg.tenant) =>
    dispatcher.invoke({ schema: '2.0', header: { app_id: cfg.appId, tenant_key: tenant,
      event_id: 'evt_' + ++serial, event_type: type }, event }, { needCheck: false });
  const send = (text: string, who = cfg.owner, target = 'oc_personal', changes = {},
    tenant = who === cfg.owner ? cfg.tenant : 'enterprise', header = cfg.tenant) => {
    const group = target === room || target === 'oc_wrong';
    return invoke({ sender: { sender_type: 'user', tenant_key: tenant, sender_id: { open_id: who } },
      message: { chat_type: group ? 'group' : 'p2p', chat_id: target, message_id: 'om_' + ++serial,
        create_time: String(Date.now() + 10), message_type: 'text', content: JSON.stringify({ text: group ? '@_user_1 ' + text : text }),
        mentions: group ? [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] : [], ...changes } }, undefined, header);
  };
  const stop = (who: string) => invoke({ operator: { open_id: who, tenant_key: 'enterprise' },
    context: { open_chat_id: room, open_message_id: groupTopic.root_id, chat_type: 'group' },
    action: { value: { command: 'stop' } } }, 'card.action.trigger');
  const link = async () => {
    await send('/添加副账号');
    const line = created.at(-1)!.body.split('\n').at(-1)!;
    assert.ok(line.startsWith('/接入副账号 '));
    await send(line, company, chat, {}, 'enterprise', 'enterprise');
    assert.equal(created.at(-1)?.chat, chat);
    const confirm = created.at(-1)!.body.split('\n').at(-1)!;
    assert.ok(confirm.startsWith('/确认接入 '));
    await send('/设备', company, chat);
    assert.equal(created.length, 2);
    await send(confirm);
    assert.match(created.at(-1)!.body, /已授权/);
  };
  const bind = async () => {
    await link();
    await send('/绑定协作群', cfg.owner, room);
    await send('/同步到群', cfg.owner, 'oc_personal', topic);
    await accounts.flush();
    assert.equal(created.at(-1)?.chat, room);
  };
  const requestRoom = async () => {
    await send('/绑定协作群', cfg.owner, room);
    assert.match(created.at(-1)!.body, /确认加入/);
    await send('/确认加入', company, room, {}, 'enterprise', 'enterprise');
    const line = created.at(-1)!.body.split('\n').at(-1)!;
    assert.ok(line.startsWith('/确认群绑定 '));
    assert.equal(created.at(-1)!.chat, cfg.owner);
    return line;
  };
  return { db, api, sent, created, replies, primaryEvents, send, stop, link, bind, primary, requestRoom,
    restart() { accounts = feishuAccounts(db, hub, cfg, api, primary); }, flush: () => accounts.flush() };
}

test('room-only enrollment works without external DM, persists, and shares only selected Codex topics', async t => {
  const f = fixture(t);
  const confirm = await f.requestRoom();
  await f.send(confirm, company, chat);
  await f.send(confirm, cfg.owner, room);
  await f.send(confirm, cfg.owner, 'oc_personal', topic);
  await f.send('/同步到群', cfg.owner, 'oc_personal', topic);
  assert.ok(f.created.every(c => c.chat === cfg.owner));
  await f.send(confirm);
  assert.match(f.created.at(-1)!.body, /协作群已绑定/);
  f.restart();
  const before = f.created.length;
  await f.send('/设备', company, chat);
  await f.send('not shared', company, room, groupTopic);
  assert.equal(f.created.length, before);
  await f.send('/设备', company, room);
  assert.match(f.created.at(-1)!.body, /没有提交任务/);
  assert.deepEqual(f.sent, []);
  await f.send('/同步到群', cfg.owner, 'oc_personal', topic);
  await f.flush();
  assert.equal(f.created.at(-1)?.chat, room);
  await f.send('hello', company, room, groupTopic, 'enterprise', 'enterprise');
  await f.send('wrong tenant', company, room, groupTopic, 'other');
  await f.send('hello again', cfg.owner, room, groupTopic);
  assert.deepEqual(f.sent, [[id, 'hello', 'feishu'], [id, 'hello again', 'feishu']]);
  await f.send('/解除协作群');
  f.restart();
  await f.stop(company);
  await f.send('revoked', company, room, groupTopic);
  assert.equal(f.sent.length, 2);
  await f.send('/双账号状态');
  assert.match(f.created.at(-1)!.body, /副账号未绑定/);
  await f.send('/设备');
  assert.deepEqual(f.primaryEvents, ['oc_personal']);
});

test('group cards explain mentions, status stays in the selected topic, and other messages reach Codex once', async t => {
  const f = fixture(t);
  f.db.db.prepare('UPDATE sessions SET originator=?, controls=? WHERE id=?')
    .run('codex_work_desktop', JSON.stringify({ send: true, codexHandoff: true }), id);
  await f.bind();
  assert.match(f.created.at(-1)!.card, /群状态/);
  assert.doesNotMatch(f.created.at(-1)!.card, /codexHandoff/);
  const before = f.created.length;
  await f.send('/群状态', 'ou_other', room);
  await f.send('/群状态', company, room, { mentions: [] });
  assert.equal(f.created.length, before);
  await f.send('/群状态', company, room);
  assert.match(f.created.at(-1)!.body, /进入卡片话题/);
  await f.send('/群状态', company, room, { ...groupTopic, thread_id: 'omt_wrong' });
  await f.send('/群状态', company, room, { ...groupTopic, message_id: 'om_probe' });
  await f.send('/群状态', company, room, { ...groupTopic, message_id: 'om_probe' });
  await f.flush();
  await f.flush();
  assert.equal(f.replies.filter(text => text.includes('已收到你的群消息')).length, 1);
  assert.deepEqual(f.sent, []);
  await f.send('', company, room, { ...groupTopic, content: JSON.stringify({ text: '你好 @_user_1' }) });
  await f.send('', cfg.owner, room, { ...groupTopic, content: JSON.stringify({ text: '@_user_1你好' }) });
  assert.deepEqual(f.sent, [[id, '你好', 'feishu'], [id, '你好', 'feishu']]);
});

test('formatted group mentions and pasted private commands still follow the same enrollment checks', async t => {
  const f = fixture(t);
  const post = (text: string, mention = false) => ({ message_type: 'post', content: JSON.stringify({
    content: [[...(mention ? [{ tag: 'at', user_id: 'ou_bot' }] : []), { tag: 'text', text }]],
  }) });
  await f.send('', cfg.owner, room, post(' /绑定协作群', true));
  await f.send('', company, room, { content: JSON.stringify({ text: '@_user_1/确认加入' }) });
  const line = f.created.at(-1)!.body.split('\n').at(-1)!;
  assert.ok(line.startsWith('/确认群绑定 '));
  await f.send('', cfg.owner, 'oc_personal', post(line));
  assert.match(f.created.at(-1)!.body, /协作群已绑定/);
  assert.deepEqual(f.primaryEvents, []);
});

test('room invitations pin both senders, bot and room, reject replay and expire on restart or timeout', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t);
  await f.send('/绑定协作群', company, room);
  await f.send('/绑定协作群', cfg.owner, room, { mentions: [] });
  await f.send('/确认加入', company, room, { message_id: 'om_old' });
  assert.equal(f.created.length, 0);
  await f.send('/绑定协作群', cfg.owner, room, { message_id: 'om_bind' });
  await f.send('/绑定协作群', cfg.owner, room, { message_id: 'om_bind' });
  await f.send('/确认加入', company, room, { message_id: 'om_old' });
  await f.send('/确认加入', 'ou_other', room);
  await f.send('/确认加入', company, room, {}, 'personal');
  await f.send('/确认加入', company, 'oc_wrong');
  await f.send('/确认加入', company, room, groupTopic);
  await f.send('/确认加入', company, room, { mentions: [{key: '@_user_1', id: { open_id: 'ou_other_bot' }}] });
  await f.send('/确认加入', company, room, { create_time: String(Date.now() - 1000) });
  assert.equal(f.created.length, 1);
  const expired = await f.requestRoom();
  t.mock.timers.tick(601000);
  await f.send(expired);
  assert.match(f.created.at(-1)!.body, /过期/);
  const pending = await f.requestRoom();
  f.restart();
  await f.send(pending);
  assert.match(f.created.at(-1)!.body, /过期/);
  const cancelled = await f.requestRoom();
  await f.send('/解除协作群');
  await f.send(cancelled);
  assert.match(f.created.at(-1)!.body, /过期/);
  assert.ok(f.created.every(c => c.chat === cfg.owner));
});

test('room-only grants recheck members at confirmation and after binding', async t => {
  const f = fixture(t);
  const partner = f.api.dedicatedPartner;
  const confirm = await f.requestRoom();
  f.api.dedicatedPartner = async () => 'ou_other';
  await f.send(confirm);
  assert.match(f.created.at(-1)!.body, /校验失败/);
  f.api.dedicatedPartner = partner;
  await f.send(await f.requestRoom());
  await f.send('/同步到群', cfg.owner, 'oc_personal', topic);
  await f.flush();
  f.api.dedicatedPartner = async () => undefined;
  await f.send('sensitive', company, room, groupTopic);
  f.restart();
  await f.send('/双账号状态');
  assert.match(f.created.at(-1)!.body, /副账号未绑定/);
  assert.deepEqual(f.sent, []);
});

test('a room-only grant can add DM for the same account only, without losing the shared topic', async t => {
  const f = fixture(t);
  await f.send(await f.requestRoom());
  await f.send('/同步到群', cfg.owner, 'oc_personal', topic);
  await f.flush();
  await f.send('/添加副账号');
  const line = f.created.at(-1)!.body.split('\n').at(-1)!;
  await f.send(line, 'ou_other', chat);
  assert.equal(f.created.at(-1)?.chat, cfg.owner);
  await f.send(line, company, chat);
  await f.send(f.created.at(-1)!.body.split('\n').at(-1)!);
  f.restart();
  await f.send('shared', company, room, groupTopic);
  assert.deepEqual(f.sent, [[id, 'shared', 'feishu']]);
  await f.send('/设备', company, chat);
  assert.equal(f.created.at(-1)?.chat, chat);
});

test('group lookup requires exactly two verified humans and one bot, via roles or a complete roster', async () => {
  const api = new FeishuConnector(cfg);
  const info = { chat_type: 'private', user_count: '2', bot_count: '1', owner_id_type: 'open_id',
    owner_id: cfg.owner, user_manager_id_list: [company] };
  Object.assign(api, { groups: { chat: { get: async () => ({ code: 0, data: info }) } } });
  api.peerGroupUsers = async () => { throw Error('no roster permission'); };
  assert.equal(await api.dedicatedPartner(room, cfg.owner), company);
  info.bot_count = '2';
  assert.equal(await api.dedicatedPartner(room, cfg.owner), undefined);
  info.bot_count = '1';
  info.user_count = '3';
  assert.equal(await api.dedicatedPartner(room, cfg.owner), undefined);
  info.user_count = '2';
  info.user_manager_id_list = [];
  await assert.rejects(api.dedicatedPartner(room, cfg.owner), /roster/);
  api.peerGroupUsers = async () => new Set([cfg.owner, company]);
  assert.equal(await api.dedicatedGroup(room, cfg.owner, company), true);
  api.peerGroupUsers = async () => new Set(['ou_other', company]);
  assert.equal(await api.dedicatedGroup(room, cfg.owner, company), false);
});

test('dual account requires both private confirmations and pins sender, tenant and destination after restart', async t => {
  const f = fixture(t);
  await f.send('/设备', company, chat);
  await f.send('/添加副账号', 'ou_other', 'oc_other');
  await f.send('/添加副账号', cfg.owner, 'oc_personal', { create_time: '1' });
  assert.equal(f.created.length, 0);
  await f.link();
  f.restart();
  const before = f.created.length;
  await f.send('/设备', company, chat, {}, 'other');
  await f.send('/设备', 'ou_other', chat);
  await f.send('/设备', company, 'oc_other');
  await f.send('/设备', company, chat, {}, 'enterprise', 'other');
  assert.equal(f.created.length, before);
  await f.send('/设备', company, chat);
  assert.equal(f.created.length, before + 1);
  assert.equal(f.created.at(-1)?.chat, chat);
  await f.send('/设备');
  assert.deepEqual(f.primaryEvents, ['oc_personal']);
  await f.send('/解除副账号');
  f.restart();
  await f.send('/设备', company, chat);
  assert.equal(f.created.length, before + 2);
});

test('both accounts can send directly only inside the synchronized room thread, including after restart', async t => {
  const f = fixture(t);
  await f.send(await f.requestRoom());
  const plain = (text: string, who = company, changes = {}, target = room, tenant?: string) =>
    f.send('', who, target, { ...groupTopic, mentions: [], content: JSON.stringify({ text }), ...changes }, tenant);
  await plain('before sync');
  await f.send('/同步到群', cfg.owner, 'oc_personal', topic);
  await f.flush();
  f.restart();
  const before = f.created.length;
  await plain('main chat', company, { root_id: undefined, thread_id: undefined });
  await plain('not in topic', cfg.owner, { thread_id: undefined });
  await plain('other room', company, {}, 'oc_wrong');
  await plain('other topic', company, { thread_id: 'omt_other' });
  await plain('wrong card', company, { root_id: 'om_other' });
  await plain('wrong author', 'ou_other');
  await plain('wrong tenant', company, {}, room, 'other');
  await plain('old', company, { create_time: '1' });
  await plain('/解除协作群', cfg.owner);
  await plain('other mention', company, { mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' } }] });
  await plain('', company, { message_type: 'post', content: JSON.stringify({
    content: [[{ tag: 'at', user_id: 'ou_other' }, { tag: 'text', text: 'for someone else' }]],
  }) });
  assert.equal(f.created.length, before);
  assert.deepEqual(f.sent, []);
  await plain('/群状态');
  await f.flush();
  assert.match(f.replies.at(-1)!, /已收到你的群消息/);
  await plain('one', cfg.owner, { mentions: undefined });
  await plain('two', company, { message_id: 'om_plain' });
  await plain('two', company, { message_id: 'om_plain' });
  await plain('third', company, { root_id: undefined });
  await plain('', company, { message_type: 'post', content: JSON.stringify({
    content: [[{ tag: 'text', text: 'four' }]],
  }) });
  assert.deepEqual(f.sent, ['one', 'two', 'third', 'four'].map(value => [id, value, 'feishu']));
  await f.send('/停止群同步', cfg.owner, 'oc_personal', topic);
  await plain('stopped');
  assert.equal(f.sent.length, 4);
});

test('only explicitly shared, verified rooms route mentioned messages and callbacks to the original thread', async t => {
  const f = fixture(t);
  await f.bind();
  f.restart();
  await f.send('outsider', 'ou_other', room, groupTopic);
  await f.send('wrong mention', company, room, { ...groupTopic, mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' } }] });
  await f.send('wrong thread', company, room, { ...groupTopic, thread_id: 'omt_other' });
  await f.send('wrong tenant', company, room, groupTopic, 'other');
  await f.send('unrelated', company, room);
  await f.stop('ou_other');
  assert.deepEqual(f.sent, []);
  await f.send('first', company, room, { ...groupTopic, message_id: 'om_duplicate' });
  await f.send('first', company, room, { ...groupTopic, message_id: 'om_duplicate' });
  await f.send('second', cfg.owner, room, groupTopic);
  await f.stop(company);
  assert.deepEqual(f.sent, [[id, 'first', 'feishu'], [id, 'second', 'feishu'], ['stop', id]]);
  await f.send('/停止群同步', cfg.owner, 'oc_personal', topic);
  await f.send('stopped', company, room, groupTopic);
  await f.stop(company);
  assert.equal(f.sent.length, 3);
  assert.equal(f.primary.info(id).rootMessageId, 'om_original');
  assert.deepEqual(f.primaryEvents, []);
});

test('company DM opens the same session in its own topic and revoking a grant invalidates both destinations', async t => {
  const f = fixture(t);
  await f.bind();
  await f.send('/打开 ' + id, company, chat);
  await f.flush();
  const direct = { root_id: 'om_work', thread_id: 'omt_work' };
  await f.send('private followup', company, chat, direct);
  await f.send('wrong root', company, chat, groupTopic);
  await f.send('wrong root', company, room, direct);
  assert.deepEqual(f.sent, [[id, 'private followup', 'feishu']]);
  await f.send('/解除副账号');
  f.restart();
  await f.stop(company);
  await f.send('old DM', company, chat, direct);
  await f.send('old group', company, room, groupTopic);
  assert.equal(f.sent.length, 1);
  assert.equal(f.primary.info(id).rootMessageId, 'om_original');
});

test('failed group membership check cuts off outgoing and incoming traffic without revoking the company DM', async t => {
  const f = fixture(t);
  await f.bind();
  const count = f.replies.length;
  f.api.dedicatedGroup = async () => false;
  await f.send('sensitive', company, room, groupTopic);
  await f.flush();
  assert.equal(f.replies.length, count);
  assert.deepEqual(f.sent, []);
  f.restart();
  await f.send('again', company, room, groupTopic);
  assert.deepEqual(f.sent, []);
  await f.send('/设备', company, chat);
  assert.equal(f.created.at(-1)?.chat, chat);
});
