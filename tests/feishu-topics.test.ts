import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { HubDB } from '../server/src/db.ts';
import { configuredFeishu, feishuDispatcher, FeishuConnector, sessionResultCard, type FeishuConfig, type FeishuEvent, type FeishuTransport } from '../server/src/feishu.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { CodexHandoffRejected, DoubaoDeliveryError, type SessionMessage, type SessionMeta } from '../shared/types.ts';

const cfg: FeishuConfig = {
  appId: 'cli_fixture', appSecret: 'fixture_secret', owner: 'ou_owner', tenant: 'tenant_fixture',
};
const chat = 'oc_fixture';
const time = Date.UTC(2026, 0, 1);
function textEvent() {
  return { schema: '2.0', header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_id: 'event-fixture', event_type: 'im.message.receive_v1' },
    event: { sender: { sender_type: 'user', tenant_key: cfg.tenant, sender_id: { open_id: cfg.owner } },
      message: { message_id: 'om_text', chat_id: chat, root_id: 'om_root', thread_id: 'omt_root', chat_type: 'p2p',
        message_type: 'text', content: JSON.stringify({ text: 'fixture prompt' }) } } };
}

test('SDK dispatcher accepts only the configured owner in a private chat and projects Card 2.0 callbacks', async () => {
  assert.equal(configuredFeishu({ FEISHU_APP_ID: cfg.appId, FEISHU_APP_SECRET: cfg.appSecret }), undefined);
  assert.equal(configuredFeishu({ FEISHU_APP_ID: cfg.appId, FEISHU_APP_SECRET: cfg.appSecret, FEISHU_OWNER_OPEN_ID: cfg.owner })?.owner, cfg.owner);
  const events: FeishuEvent[] = [];
  const dispatcher = feishuDispatcher(cfg, event => events.push(event));
  const receive = (data: unknown) => dispatcher.invoke(data, { needCheck: false });
  await receive(textEvent());
  assert.deepEqual(events.shift(), {
    kind: 'text', eventId: 'message:om_text', chat, message: 'om_text', root: 'om_root',
    thread: 'omt_root', related: true, text: 'fixture prompt',
  });
  const wrongTenant = textEvent();
  wrongTenant.header.tenant_key = 'other';
  await receive(wrongTenant);
  const wrongOperator = textEvent();
  wrongOperator.event.sender.sender_id.open_id = 'ou_other';
  await receive(wrongOperator);
  const botEcho = textEvent();
  botEcho.event.sender.sender_type = 'app';
  await receive(botEcho);
  const group = textEvent();
  group.event.message.chat_type = 'group';
  await receive(group);
  assert.equal(events.length, 0);
  const rootless = textEvent();
  Object.assign(rootless.event.message, { root_id: '', thread_id: '' });
  await receive(rootless);
  assert.equal((events.shift() as Extract<FeishuEvent, { kind: 'text' }>).related, false);
  await receive({ schema: '2.0', header: { ...textEvent().header, event_type: 'card.action.trigger' },
    event: { operator: { open_id: cfg.owner }, context: { open_message_id: 'om_root', open_chat_id: chat },
      action: { value: { command: 'stop', sessionId: 'not-a-trusted-session' } } } });
  assert.deepEqual(events.shift(), { kind: 'action', eventId: 'action:event-fixture', chat, root: 'om_root', action: 'stop', token: undefined });
});

test('SDK sends structured private topic posts as visible text, once per message', async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const id = 'device:session';
  db.upsertSession({ id, deviceId: 'device', agent: 'codex', localId: 'session', title: 'Fixture', cwd: 'fixture',
    status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
  const sent: string[][] = [];
  const hub = { nodes: new Map(), async createSession() { assert.fail('Unexpected session creation'); },
    async sendToSession(sessionId: string, text: string, source: string) { sent.push([sessionId, text, source]); return 'accepted' as const; },
    async stopSession() { assert.fail('Unexpected stop'); } };
  const transport: FeishuTransport = {
    async createRoot() { return { root: 'om_root', chat, thread: 'omt_root' }; },
    async updateRoot() {},
    async reply() {},
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  topics.setMode(id, 'active');
  await topics.flush(time);
  let done: Promise<void> | undefined;
  const dispatcher = feishuDispatcher(cfg, event => { done = dm.dispatch(event); });
  const receive = async (raw: string, message = {}, sender = {}, header = {}) => {
    const input = textEvent();
    Object.assign(input.header, header);
    Object.assign(input.event.sender, sender);
    Object.assign(input.event.message, { message_type: 'post', content: raw }, message);
    done = undefined;
    await dispatcher.invoke(input, { needCheck: false });
    await done;
  };
  const post = { title: 'Fixture title', content: [
    [{ tag: 'text', text: 'First ' }, { tag: 'a', text: 'line', href: 'https://example.test' }],
    [],
    [{ tag: 'text', text: '  Last line\ncontinued' }],
  ] };
  const raw = JSON.stringify({ ...post, content_v2: [[{ tag: 'text', text: 'duplicate' }]] });
  const text = 'Fixture title\nFirst line\n\n  Last line\ncontinued';
  await receive(raw, { message_id: 'om_nonowner' }, { sender_id: { open_id: 'ou_other' } });
  await receive(raw, { message_id: 'om_wrong_tenant' }, {}, { tenant_key: 'other' });
  await receive(raw, { message_id: 'om_group', chat_type: 'group' });
  await receive(raw, { message_id: 'om_wrong_thread', thread_id: 'omt_wrong' });
  await receive(raw, { message_id: 'om_no_thread', thread_id: '', parent_id: 'om_root' });
  await receive(raw, { message_id: 'om_other_type', message_type: 'image' });
  for (const invalid of ['{invalid JSON', 'null', '{"content":[42]}', '{"content":[[{"tag":"text","text":" " }]]}',
    '{"content":[[{"tag":"img"}]]}', '{"content_v2":[[{"tag":"text","text":"not content"}]]}']) {
    await receive(invalid, { message_id: 'om_malformed' });
  }
  assert.deepEqual(sent, []);

  await receive(raw);
  await receive(raw, {}, {}, { event_id: 'delivery-retry' });
  await receive(JSON.stringify({ en_us: post, zh_cn: { ...post, title: 'Do not repeat this locale' } }),
    { message_id: 'om_localized' });
  assert.deepEqual(sent, [[id, text, 'feishu'], [id, text, 'feishu']]);
});

test('Feishu SDK transport addresses only the owner and never falls back from threaded reply', async () => {
  const calls: unknown[] = [];
  const fileBytes = Buffer.from([0, 8, 255, 127]);
  const connector = new FeishuConnector(cfg, {
    async create(input) { calls.push(input); return { code: 0, data: { message_id: 'om_root', chat_id: chat } }; },
    async patch(input) { calls.push(input); return { code: 0 }; },
    async reply(input) { calls.push(input); return { code: 0, data: { thread_id: 'omt_root', message_id: 'om_reply' } }; },
  }, {
    async create(input) {
      const { file_type, file_name, file } = input!.data;
      assert.equal(file_type, 'stream');
      assert.equal(file_name, 'report.zip');
      assert.ok(!Buffer.isBuffer(file));
      const contents: Buffer[] = [];
      for await (const chunk of file) contents.push(chunk);
      assert.deepEqual(Buffer.concat(contents), fileBytes);
      return { file_key: 'file_v2_fixture' };
    },
  });
  const card = { schema: '2.0' };
  assert.deepEqual(await connector.createRoot(card, 'stable-key'), { root: 'om_root', chat, thread: undefined });
  await connector.updateRoot('om_root', card);
  assert.deepEqual(await connector.reply('om_root', 'contents', 'stable-reply'), { thread: 'omt_root' });
  assert.deepEqual(await connector.replyCard('om_root', card, 'stable-card'), { thread: 'omt_root', message: 'om_reply' });
  const fileKey = await connector.uploadFile('report.zip', fileBytes);
  assert.deepEqual(await connector.replyFile('om_root', fileKey, 'stable-file'), { thread: 'omt_root' });
  assert.deepEqual(calls, [
    { params: { receive_id_type: 'open_id' }, data: { receive_id: cfg.owner, msg_type: 'interactive', content: JSON.stringify(card), uuid: 'stable-key' } },
    { path: { message_id: 'om_root' }, data: { content: JSON.stringify(card) } },
    { path: { message_id: 'om_root' }, data: { msg_type: 'text', content: JSON.stringify({ text: 'contents' }), reply_in_thread: true, uuid: 'stable-reply' } },
    { path: { message_id: 'om_root' }, data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: true, uuid: 'stable-card' } },
    { path: { message_id: 'om_root' }, data: { msg_type: 'file', content: '{"file_key":"file_v2_fixture"}', reply_in_thread: true, uuid: 'stable-file' } },
  ]);
});

const progress = (id: string, seq: number, text: string): SessionMessage =>
  ({ sessionId: id, seq, role: 'assistant', kind: 'assistant', text, time });

test('topics preserve distinct bindings, outbound jobs, and dedupe across restart without replaying history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-feishu-'));
  const file = join(dir, 'test.db');
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const a = 'dev-a:shared', b = 'dev-b:shared';
  for (const [id, deviceId, agent] of [[a, 'dev-a', 'dsh'], [b, 'dev-b', 'codex']]) {
    db.upsertSession({ id, deviceId, agent, localId: 'shared', title: id, cwd: 'fixture', status: 'running', createdAt: time, updatedAt: time, lastSeq: 1 });
    db.appendMessages([progress(id, 1, 'private initial history')]);
  }
  const createAttempts: Array<[string, string]> = [];
  const roots = new Map<string, string>();
  const cards: Array<[string, string]> = [];
  const replies: Array<[string, string, string]> = [];
  let loseRoot = true, losePost = true;
  const transport: FeishuTransport = {
    async createRoot(card, uuid) {
      const str = JSON.stringify(card); createAttempts.push([uuid, str]);
      if (!roots.has(uuid)) roots.set(uuid, str.includes(a) ? 'om_a' : 'om_b');
      const root = roots.get(uuid)!;
      if (root === 'om_a' && loseRoot) { loseRoot = false; throw new Error('unknown create result'); }
      return { root, chat, thread: `omt_${root.slice(3)}` };
    },
    async updateRoot(root, card) { cards.push([root, JSON.stringify(card)]); },
    async reply(root, text, key) {
      if (!replies.some(r => r[2] === key)) replies.push([root, text, key]);
      if (text === 'first a' && losePost) { losePost = false; throw new Error('unknown reply result'); }
    },
  };
  const work: string[][] = [];
  const hub = {
    async sendToSession(id: string, text: string) { work.push([id, text]); return id === b ? 'accepted' as const : 'queued' as const; },
    async stopSession(id: string) { work.push([id, 'stop']); },
  };
  let topics = new FeishuTopics(db, hub, transport, cfg);
  topics.setMode(a, 'active'); topics.setMode(b, 'active'); topics.setMode(a, 'active');
  await topics.flush(time);
  assert.equal(topics.info(a).state, 'retrying');
  assert.equal(topics.info(b).rootMessageId, 'om_b');
  const liveA = [progress(a, 2, 'first a'), progress(a, 3, 'next a')], liveB = [progress(b, 2, 'first b')];
  db.appendMessages([...liveA, ...liveB]);
  topics.observe({ id: a, cause: 'update', progress: liveA });
  topics.observe({ id: b, cause: 'update', progress: liveB });
  db.db.close(); db = new HubDB(file);
  topics = new FeishuTopics(db, hub, transport, cfg);
  await topics.flush(time + 1100);
  assert.equal(topics.info(a).rootMessageId, 'om_a');
  assert.equal(roots.size, 2);
  const attemptsA = createAttempts.filter(x => x[1].includes(a));
  assert.deepEqual(attemptsA, [attemptsA[0], attemptsA[0]], 'retry exactly the same create body and id');
  await topics.flush(time + 2200);
  await topics.flush(time + 3300);
  assert.deepEqual(replies.filter(r => r[0] === 'om_a').map(r => r[1]), ['first a', 'next a']);
  assert.deepEqual(replies.filter(r => r[0] === 'om_b').map(r => r[1]), ['first b']);
  assert.doesNotMatch(JSON.stringify([...createAttempts, ...cards, ...replies]), /private initial history/);

  const send: Extract<FeishuEvent, { kind: 'text' }> = { kind: 'text', eventId: 'one', chat, root: 'om_a', thread: 'omt_a', message: 'om_in', related: true, text: 'reply a' };
  assert.equal(topics.dispatch({ ...send, eventId: 'wrong-thread', thread: 'omt_b' }, time), undefined);
  assert.equal(topics.dispatch({ ...send, root: 'om_wrong', eventId: 'other' }, time), undefined);
  assert.equal(topics.dispatch({ ...send, eventId: 'wrong-chat', chat: 'oc_wrong' }, time), undefined);
  await Promise.all([topics.dispatch(send, time), topics.dispatch({ kind: 'action', eventId: 'two', chat, root: 'om_b', action: 'stop' }, time)]);
  db.db.close(); db = new HubDB(file); topics = new FeishuTopics(db, hub, transport, cfg);
  assert.equal(topics.dispatch(send, time + 1), undefined);
  await topics.flush(time + 4400);
  assert.deepEqual(work, [[a, 'reply a'], [b, 'stop']]);
  assert.doesNotMatch(JSON.stringify(replies), /排队|已接受消息/);
  assert.match(replies.findLast(r => r[0] === 'om_b')![1], /已确认停止请求/);
  assert.match(cards.findLast(card => card[0] === 'om_a')![1], /next a/);
  db.replaceMessages(a, [progress(a, 6, 'discarded history')], 6);
  topics.observe({ id: a, cause: 'replacement', progress: [progress(a, 6, 'discarded history')] });
  await topics.flush(time + 4500);
  assert.doesNotMatch(cards.findLast(card => card[0] === 'om_a')![1], /next a|discarded history/);
  topics.setMode(a, 'paused');
  assert.equal(topics.dispatch({ ...send, eventId: 'pause' }, time), undefined);
  topics.observe({ id: a, cause: 'update', progress: [progress(a, 5, 'not shared during pause')] });
  topics.setMode(a, 'active');
  assert.equal(topics.dispatch({ ...send, eventId: 'pause' }, time + 2), undefined);
  topics.observe({ id: a, cause: 'replacement', progress: [progress(a, 6, 'backfill replay')] });
  await topics.flush(time + 5500);
  assert.doesNotMatch(JSON.stringify([...cards, ...replies]), /not shared during pause|backfill replay/);
  topics.setMode(a, 'unbound');
  assert.equal(topics.dispatch({ ...send, eventId: 'removed' }, time), undefined);
  topics.setMode(a, 'active');
  assert.equal(topics.dispatch({ ...send, eventId: 'removed' }, time + 3), undefined);
  await topics.flush(time + 6600);
  assert.equal(createAttempts.length, 3, 'rebind reuses the original topic');
});

for (const [agent, failure, expected] of [
  ['antigravity', new Error('unconfirmed'), /未确认.*Antigravity.*原会话.*避免重复发送/],
  ['doubao-work', new Error('unconfirmed'), /未确认.*豆包工作原会话.*避免重复发送/],
  ['doubao-work', new DoubaoDeliveryError('输入框有草稿，消息未发送。'), /草稿.*未发送/],
] as const) test(`${agent} reports ${failure.message} and duplicate Feishu callbacks do not resend`, async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const localId = `app:${randomUUID()}`;
  const id = `fixture:${localId}`;
  db.upsertSession({ id, localId, deviceId: 'fixture', agent, title: 'A', cwd: '/fixture',
    status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0, controls: { send: true, stop: false, model: false } });
  const root = 'om_antigravity';
  const thread = 'omt_antigravity';
  const replies: string[] = [];
  const sendToSession = t.mock.fn(async () => { throw failure; });
  const hub = { sendToSession, async stopSession() { assert.fail(); } };
  const transport: FeishuTransport = {
    async createRoot() { return { root, chat, thread }; },
    async updateRoot() {},
    async reply(_root, text) { replies.push(text); },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  topics.setMode(id, 'active');
  await topics.flush(time);
  const input = { kind: 'text' as const, eventId: 'ag-send', message: 'om_input', chat, root, thread, related: true, text: 'test' };
  await topics.dispatch(input, time);
  await topics.dispatch(input, time + 1);
  await topics.flush(time + 1000);
  assert.equal(sendToSession.mock.callCount(), 1);
  assert.equal(replies.length, 1);
  assert.match(replies[0], expected);
});

test('queued Claude text cannot be delivered to a replacement history with the same session ID', { timeout: 5_000 }, async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const id = 'fixture:existing-claude';
  const root = 'om_claude_queue';
  const thread = 'omt_claude_queue';
  const row: SessionMeta = { id, deviceId: 'fixture', agent: 'claude-code', localId: 'external', title: 'Existing Claude',
    cwd: '/fixture', status: 'idle', createdAt: time, updatedAt: time, lastSeq: 3,
    controls: { send: true, stop: false, model: false } };
  db.upsertSession(row, { generation: 'original', baseline: true });
  const firstStarted = Promise.withResolvers<void>();
  const resumeQueue = Promise.withResolvers<void>();
  const sent: [string, string, string, string | undefined][] = [];
  const replies: [string, string][] = [];
  const topics = new FeishuTopics(db, {
    async stopSession() { assert.fail('Unexpected stop'); },
    async sendToSession(sessionId, text, source, generation) {
      sent.push([sessionId, text, source, generation]);
      if (text === 'start queue') {
        firstStarted.resolve();
        await resumeQueue.promise;
      }
      return 'accepted';
    },
  }, {
    async createRoot() { return { root, chat, thread }; },
    async updateRoot() {},
    async reply(root, text) { replies.push([root, text]); },
  }, cfg);
  topics.setMode(id, 'active');
  await topics.flush(time);

  const message = (eventId: string, text: string): FeishuEvent =>
    ({ kind: 'text', eventId, chat, root, thread, message: `om_${eventId}`, related: true, text });
  const first = topics.dispatch(message('first', 'start queue'), time);
  await firstStarted.promise;
  const stale = message('stale', 'never send to the replacement');
  const queued = topics.dispatch(stale, time);
  assert.ok(queued);
  db.upsertSession(row, { generation: 'replacement', baseline: true });
  topics.observe({ id, cause: 'replacement', rewritten: true, generationChanged: true });
  resumeQueue.resolve();
  await Promise.all([first, queued]);
  await topics.flush(time);
  assert.deepEqual(sent, [[id, 'start queue', 'feishu', 'original']]);
  assert.deepEqual(replies, [[root, '操作未确认；请先检查设备状态再重试。']]);
  assert.equal(topics.dispatch(stale, time), undefined, 'Discarded events must not be replayed for a new generation');
  await topics.dispatch(message('fresh', 'new request for the current history'), time);
  assert.deepEqual(sent.at(-1), [id, 'new request for the current history', 'feishu', 'replacement']);
});

test('owner DM menus open an exact session, replay recent dialogue, and create on the selected device and agent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-feishu-dm-'));
  const db = new HubDB(join(dir, 'db'));
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const device = (name: string, adapters: string[]) =>
    db.exchangePairCode(db.createPairCode(), { name, platform: 'linux', adapters })!.deviceId;
  const a = device('first', ['codex']), b = device('second', ['dsh']);
  const session = (deviceId: string, agent: string, localId: string, updatedAt: number) => ({
    id: `${deviceId}:${localId}`, deviceId, agent, localId, cwd: '/same/project', title: 'same title',
    status: 'idle' as const, createdAt: time, updatedAt, lastSeq: 0,
  });
  db.upsertSession(session(a, 'codex', 'same', time + 2));
  db.upsertSession(session(b, 'dsh', 'same', time + 1));
  const id = `${b}:same`;
  for (let turn = 1; turn <= 6; turn++) {
    db.appendMessages([
      { ...progress(id, turn * 2 - 1, `user ${turn}`), kind: 'user', role: 'user' },
      progress(id, turn * 2, `assistant ${turn}`),
    ]);
  }
  db.appendMessages([progress(id, 13, '<system-reminder>do not leak</system-reminder>')]);
  const cards: { root: string; card: any }[] = [];
  const replies: string[][] = [];
  const sent: string[][] = [];
  const creates: unknown[] = [];
  const reads: string[] = [];
  const hub = {
    nodes: new Map(),
    async readHistory(sessionId: string) {
      assert.equal(db.db.inTransaction, false);
      reads.push(sessionId);
      return { messages: db.recentDialogue(sessionId, 4, 24), generation: '', throughSeq: db.lastSeq(sessionId),
        hasMore: false, offline: false };
    },
    async createSession(p: { deviceId: string; agent: string; cwd: string }) {
      creates.push(p);
      const row = session(p.deviceId, p.agent, 'new', time + 10);
      db.upsertSession(row);
      return { sessionId: row.id };
    },
    async sendToSession(id: string, text: string) { sent.push([id, text]); return 'accepted' as const; },
    async stopSession() {},
  };
  const transport: FeishuTransport = {
    async createRoot(card) {
      assert.equal((card as any).schema, '2.0');
      const root = `om_${cards.length + 1}`;
      cards.push({ root, card });
      return { root, chat };
    },
    async updateRoot() {},
    async reply(root, text) { replies.push([root, text]); return { thread: `omt_${root.slice(3)}` }; },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  const text = (text: string, overrides = {}) => {
    const message = `om_${randomUUID()}`;
    return dm.dispatch({ kind: 'text', eventId: message, chat, message, text, related: false, ...overrides });
  };
  function select(index: number, override?: object, from = cards.at(-1)!) {
    const value = from.card.body.elements.filter((element: any) => element.tag === 'button')[index].behaviors[0].value;
    return dm.dispatch({ kind: 'action', eventId: randomUUID(), chat, root: from.root, action: 'select', token: value.token, ...override });
  }
  await text('/devices');
  assert.match(JSON.stringify(cards.at(-1)), /first.*offline|first.*离线/);
  await text('/recent');
  const menu = cards.at(-1)!;
  const chooseSecond = menu.card.body.elements.findIndex((e: any) => e.tag === 'button' && e.text.content.includes('second')) - 1;
  await select(chooseSecond, { root: 'om_other' });
  await select(chooseSecond, { chat: 'oc_group' });
  assert.equal(topics.info(id).state, 'unbound');
  await select(chooseSecond);
  await topics.flush(time);
  const root = topics.info(id).rootMessageId!;
  assert.ok(root);
  assert.equal(topics.info(`${a}:same`).state, 'unbound');
  const history = [3, 4, 5, 6].flatMap(turn => [
    `[最近对话 · 用户]\nuser ${turn}`, `[最近对话 · 助手]\nassistant ${turn}`,
  ]).join('\n\n');
  assert.deepEqual(replies, [[root, history]]);
  await topics.dispatch({ kind: 'action', eventId: 'manual-replay', chat, root, action: 'replay' }, time + 1);
  await topics.flush(time + 1);
  assert.deepEqual(replies, [[root, history], [root, history]]);
  assert.deepEqual(reads, [id, id]);
  await text('unscoped prompt');
  await text('foreign prompt', { root: 'om_other', related: true });
  await text('main chat quote', { root, related: true });
  await text('actual follow-up', { thread: `omt_${root.slice(3)}`, related: true });
  assert.deepEqual(sent, [[id, 'actual follow-up']]);

  await text('/projects');
  const chooseFirstProject = cards.at(-1)!.card.body.elements.findIndex((e: any) => e.tag === 'button' && e.text.content.includes('first')) - 1;
  await select(chooseFirstProject);
  const project = cards.at(-1)!;
  await select(0, undefined, project);
  await select(0, undefined, project);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0], { deviceId: a, agent: 'codex', cwd: '/same/project' });
  await topics.flush(time + 20);
  assert.ok(topics.info(`${a}:new`).rootMessageId);
  assert.notEqual(topics.info(`${a}:new`).rootMessageId, root);
  assert.deepEqual(reads, [id, id], 'new sessions do not fetch history');
});

test('live completion cards and binary file replies stay with the requested root across retries and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-topic-output-'));
  const file = join(dir, 'db');
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const a = 'a:same', b = 'b:same';
  for (const [id, deviceId] of [[a, 'a'], [b, 'b']]) {
    db.upsertSession({ id, deviceId, localId: 'same', agent: 'codex', title: id, cwd: '/fixture', status: 'idle',
      createdAt: time, updatedAt: time, lastSeq: 0 });
  }
  const notes: Array<[string, string]> = [], cards: Array<[string, unknown, string]> = [];
  const uploads: Array<[string, Buffer]> = [], files: Array<[string, string, string]> = [];
  const readCalls: Array<[string, string]> = [];
  const fixture = Buffer.from([0, 200, 255]);
  let loseFile = true;
  const hub = {
    async sendToSession() { assert.fail('export command must not reach the Agent'); },
    async stopSession() {},
    async readFeishuExport(id: string, name: string) {
      readCalls.push([id, name]); return fixture;
    },
  };
  const transport: FeishuTransport = {
    async createRoot(card) {
      const letter = JSON.stringify(card).includes(a) ? 'a' : 'b';
      return { root: `om_${letter}`, chat, thread: `omt_${letter}` };
    },
    async updateRoot() {},
    async reply(root, text) { notes.push([root, text]); },
    async replyCard(root, card, uuid) { cards.push([root, card, uuid]); },
    async uploadFile(name, bytes) { uploads.push([name, bytes]); return 'file_v2_bin'; },
    async replyFile(root, key, uuid) {
      files.push([root, key, uuid]);
      if (loseFile) { loseFile = false; throw new Error('unknown delivery'); }
    },
  };
  let topics = new FeishuTopics(db, hub, transport, cfg);
  topics.setMode(a, 'active'); topics.setMode(b, 'active');
  await topics.flush(time);
  const replacement = { id: a, cause: 'replacement' as const, progress: [progress(a, 1, 'replaced')],
    results: [{ seq: 2, startSeq: 1, outcome: 'success' as const }] };
  topics.observe(replacement);
  await topics.flush(time);
  assert.equal(cards.length, 0);
  const result = (id: string, outcome: 'success' | 'failure', seq = 4) => ({
    id, cause: 'update' as const, results: [{ seq, startSeq: seq - 2, outcome }],
  });
  const answer = progress(a, 3, 'only the first result');
  db.appendMessages([answer]);
  topics.observe({ ...result(a, 'success'), progress: [answer] });
  topics.observe(result(a, 'success'));
  topics.observe(result(b, 'failure'));
  await topics.flush(time);
  await topics.flush(time);
  assert.equal(cards.length, 1);
  assert.deepEqual(notes.filter(([root]) => root === 'om_a'), [['om_a', 'only the first result']]);
  assert.match(JSON.stringify(cards.find(([root]) => root === 'om_b')), /执行失败/);
  assert.doesNotMatch(JSON.stringify(cards.find(([root]) => root === 'om_b')), /only the first result/);
  const command: Extract<FeishuEvent, { kind: 'text' }> = {
    kind: 'text', eventId: 'export-one', chat, root: 'om_a', thread: 'omt_a', message: 'om_input', text: '/file report.zip', related: true,
  };
  await topics.dispatch({ ...command, eventId: 'export-wrong', message: 'om_input_wrong', thread: 'omt_b' }, time);
  await topics.dispatch({ ...command, eventId: 'export-traversal', message: 'om_input_traversal', text: '/file ../report.zip' }, time);
  await topics.dispatch(command, time);
  await topics.dispatch(command, time);
  await topics.flush(time);
  await topics.flush(time);
  assert.deepEqual(readCalls, [[a, 'report.zip']]);
  assert.deepEqual(uploads, [['report.zip', fixture]]);
  assert.match(notes.at(-1)![1], /仅可发送/);
  assert.equal(files.length, 1);
  db.db.close(); db = new HubDB(file);
  topics = new FeishuTopics(db, hub, transport, cfg);
  topics.observe(result(a, 'success'));
  await topics.flush(time + 1100);
  assert.deepEqual(files, [files[0], files[0]]);
  assert.deepEqual(files[0].slice(0, 2), ['om_a', 'file_v2_bin']);
  assert.equal(uploads.length, 1, 'a reply retry reuses the previously uploaded key');
  assert.equal(cards.length, 1, 'outcome dedupe survives restart');
  await topics.dispatch({ ...command, eventId: 'discarded', message: 'om_input_discarded' }, time + 1200);
  topics.setMode(a, 'paused');
  topics.setMode(a, 'active');
  await topics.flush(time + 1200);
  assert.equal(uploads.length, 1);
});

test('a new history generation retires unread and uploaded pending file jobs for every writable agent', async t => {
  for (const agent of ['codex', 'dsh', 'claude-code']) {
    await t.test(agent, async t => {
      const db = new HubDB(':memory:');
      t.after(() => db.db.close());
      const id = 'fixture:generation';
      const session: SessionMeta = { id, deviceId: 'fixture', localId: 'generation', agent, title: 'Generation file test',
        cwd: '/fixture', status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0,
        controls: { send: true, stop: true, model: false } };
      db.upsertSession(session, { generation: 'original', baseline: true });
      const readNames: string[] = [];
      const attemptedReplies: string[] = [];
      let unblock!: () => void;
      let started!: () => void;
      const waiting = new Promise<void>(resolve => { unblock = resolve; });
      const sending = new Promise<void>(resolve => { started = resolve; });
      const hub = {
        async sendToSession(_id: string, text: string) {
          assert.equal(text, 'block the command queue');
          started();
          await waiting;
          return 'accepted' as const;
        },
        async stopSession() {},
        async readFeishuExport(_id: string, name: string) { readNames.push(name); return Buffer.from(name); },
      };
      const root = 'om_generation', thread = 'omt_generation';
      const transport: FeishuTransport = {
        async createRoot() { return { root, thread, chat }; },
        async updateRoot() {},
        async reply() {},
        async uploadFile() { return 'file_v2_generation'; },
        async replyFile(_root, key) { attemptedReplies.push(key); throw new Error('Unknown delivery'); },
      };
      const topics = new FeishuTopics(db, hub, transport, cfg);
      topics.setMode(id, 'active');
      await topics.flush(time);
      const submit = (name: string) => topics.dispatch({ kind: 'text', eventId: `request-${name}`, message: `om_${name}`,
        chat, root, thread, related: true, text: `/file ${name}` }, time);
      await submit('uploaded.bin');
      await topics.flush(time);
      await submit('unread.bin');
      const jobs = db.db.prepare("SELECT content, file_key FROM feishu_posts WHERE kind='file' ORDER BY id");
      const pending = [{ content: 'uploaded.bin', file_key: 'file_v2_generation' }, { content: 'unread.bin', file_key: null }];
      assert.deepEqual(jobs.all(), pending);
      db.upsertSession({ ...session, title: 'Same generation update' }, { generation: 'original', baseline: false });
      topics.observe({ id, cause: 'update' });
      assert.deepEqual(jobs.all(), pending);

      const blocking = topics.dispatch({ kind: 'text', eventId: 'block', message: 'om_block',
        chat, root, thread, related: true, text: 'block the command queue' }, time);
      await sending;
      const deferred = submit('waiting.bin');
      assert.deepEqual(jobs.all(), pending, 'The third request has not entered the post queue yet');
      db.upsertSession(session, { generation: 'new', baseline: true });
      topics.observe({ id, cause: 'replacement', rewritten: true, generationChanged: true });
      unblock();
      await Promise.all([blocking, deferred]);
      await topics.flush(time + 1_001);
      assert.equal(jobs.all().length, 0);
      assert.deepEqual(readNames, ['uploaded.bin']);
      assert.deepEqual(attemptedReplies, ['file_v2_generation']);
    });
  }
});

test('an upload timeout cleans temporary data and allows other topics and the file retry to advance', { timeout: 5_000 }, async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const a = 'a:upload-timeout', b = 'b:upload-timeout';
  for (const id of [a, b]) {
    db.upsertSession({ id, deviceId: id[0], localId: 'upload-timeout', agent: 'codex', title: id, cwd: '/fixture',
      status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
  }
  const payload = Buffer.from('fixture streamed export');
  const notes: string[][] = [], files: string[][] = [], paths: string[] = [];
  let begin!: (path: string) => void;
  let timeoutUpload!: (reason: Error) => void;
  const uploadStarted = new Promise<string>(resolve => { begin = resolve; });
  const hub = {
    async sendToSession() { assert.fail('Export command must not reach the Agent'); },
    async stopSession() {},
    async *streamFeishuExport() { yield payload; },
  };
  const transport: FeishuTransport = {
    async createRoot(card) {
      const letter = JSON.stringify(card).includes(a) ? 'a' : 'b';
      return { root: `om_${letter}`, thread: `omt_${letter}`, chat };
    },
    async updateRoot() {},
    async reply(root, text) { notes.push([root, text]); },
    async uploadFilePath(_name, path) {
      paths.push(path);
      if (paths.length === 1) {
        const hanging = new Promise<never>((_resolve, reject) => { timeoutUpload = reject; });
        begin(path);
        return hanging;
      }
      assert.deepEqual(await readFile(path), payload);
      return 'file_v2_retried';
    },
    async replyFile(root, key) { files.push([root, key]); },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  topics.setMode(a, 'active'); topics.setMode(b, 'active');
  await topics.flush(time);
  await topics.dispatch({ kind: 'text', eventId: 'file-timeout', message: 'om_input', chat, root: 'om_a', thread: 'omt_a',
    related: true, text: '/file report.bin' }, time);
  const pending = topics.flush(time);
  const firstPath = await uploadStarted;
  try {
    assert.deepEqual(await readFile(firstPath), payload);
    const answer = progress(b, 1, 'other topic result');
    db.appendMessages([answer]);
    topics.observe({ id: b, cause: 'update', progress: [answer] });
  } finally {
    timeoutUpload(new Error('Fixture upload timed out'));
    await pending;
  }
  await assert.rejects(stat(dirname(firstPath)), { code: 'ENOENT' });
  await topics.flush(time + 500);
  assert.deepEqual(notes, [['om_b', 'other topic result']]);
  assert.equal(paths.length, 1, 'File retry respects the retry backoff');
  await topics.flush(time + 1_001);
  assert.deepEqual(files, [['om_a', 'file_v2_retried']]);
  assert.equal(paths.length, 2);
  await assert.rejects(stat(dirname(paths[1])), { code: 'ENOENT' });
});

test('reconnect snapshots preserve durable live completion retries without publishing snapshot outcomes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-topic-reconnect-'));
  const file = join(dir, 'db');
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const id = 'a:fixture';
  db.upsertSession({ id, deviceId: 'a', localId: 'fixture', agent: 'codex', title: 'fixture', cwd: '/fixture',
    status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
  const attempts: Array<[string, unknown, string]> = [];
  const transport: FeishuTransport = {
    async createRoot() { return { root: 'om_fixture', chat, thread: 'omt_fixture' }; },
    async updateRoot() {},
    async reply() {},
    async replyCard(root, card, uuid) {
      attempts.push([root, card, uuid]);
      if (attempts.length === 1) throw new Error('unknown delivery');
    },
  };
  const hub = { async sendToSession() { return 'accepted' as const; }, async stopSession() {} };
  let topics = new FeishuTopics(db, hub, transport, cfg);
  topics.setMode(id, 'active');
  const result = { seq: 3, startSeq: 1, outcome: 'failure' as const };
  const answer = progress(id, 2, 'first live answer');
  db.appendMessages([answer]);
  topics.observe({ id, cause: 'update', progress: [answer], results: [result] });
  await topics.flush(time);
  await topics.flush(time);
  assert.equal(attempts.length, 1);
  assert.match(JSON.stringify(attempts[0]), /执行失败/);
  assert.doesNotMatch(JSON.stringify(attempts[0]), /first live answer/);

  db.db.close(); db = new HubDB(file);
  topics = new FeishuTopics(db, hub, transport, cfg);
  const backfill = progress(id, 5, 'historical answer');
  db.replaceMessages(id, [answer, backfill], 6);
  topics.observe({ id, cause: 'replacement', progress: [answer, backfill],
    results: [result, { seq: 6, startSeq: 4, outcome: 'failure' }] });
  topics.observe({ id, cause: 'update', results: [result] });
  await topics.flush(time + 500);
  assert.equal(attempts.length, 1, 'replacement does not reset retry backoff');
  await topics.flush(time + 1000);
  await topics.flush(time + 2000);
  assert.deepEqual(attempts, [attempts[0], attempts[0]], 'retry preserves card, root, and provider dedupe key');
  assert.equal(topics.info(id).state, 'active');
});

test('legacy queued result cards cannot publish previews displaced by history replacement', async t => {
  for (const scenario of ['deleted before delivery', 'edited during retry', 'edited before worker startup'] as const) {
    await t.test(scenario, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'agenthub-topic-stale-result-'));
      const file = join(dir, 'db');
      let db = new HubDB(file);
      t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
      const id = 'a:fixture';
      db.upsertSession({ id, deviceId: 'a', localId: 'fixture', agent: 'codex', title: 'fixture', cwd: '/fixture',
        status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
      const attempts: string[] = [];
      const transport: FeishuTransport = {
        async createRoot() { return { root: 'om_fixture', chat, thread: 'omt_fixture' }; },
        async updateRoot() {},
        async reply() {},
        async replyCard(_root, card) {
          const body = JSON.stringify(card);
          attempts.push(body);
          if (body.includes('original preview')) throw new Error('unknown delivery');
        },
      };
      const hub = { async sendToSession() { return 'accepted' as const; }, async stopSession() {} };
      let topics = new FeishuTopics(db, hub, transport, cfg);
      topics.setMode(id, 'active');
      const answer = progress(id, 2, 'original preview');
      db.appendMessages([answer]);
      const liveResult = { seq: 3, startSeq: 1, outcome: 'failure' as const };
      const topic = db.db.prepare('SELECT id FROM feishu_topics').get() as { id: string };
      db.db.prepare(`INSERT INTO feishu_posts(topic_id,seq,content,uuid,kind,result_preview_digest)
        VALUES (?,?,?,?,?,?)`).run(topic.id, answer.seq, JSON.stringify(sessionResultCard('fixture', '执行失败', answer.text)),
          'legacy-result', 'result', createHash('sha256').update(answer.text).digest('hex'));
      const retried = scenario !== 'deleted before delivery';
      if (retried) {
        await topics.flush(time);
        assert.equal(attempts.length, 1);
        assert.match(attempts[0], /执行失败.*original preview/);
      }

      const edited = progress(id, answer.seq, 'snapshot edit');
      db.replaceMessages(id, retried ? [edited] : [], liveResult.seq);
      if (scenario === 'edited before worker startup') {
        db.db.close(); db = new HubDB(file);
        topics = new FeishuTopics(db, hub, transport, cfg);
      } else {
        topics.observe({ id, cause: 'replacement', results: [liveResult] });
      }
      topics.observe({ id, cause: 'update', results: [{ seq: 5, startSeq: 4, outcome: 'failure' }] });
      const due = scenario === 'edited before worker startup' ? time + 1000 : time + 500;
      await topics.flush(due);
      if (scenario === 'edited before worker startup') await topics.flush(due);
      assert.equal(attempts.length, retried ? 2 : 1, 'the next live result is not blocked by the discarded card');
      assert.match(attempts.at(-1)!, /执行失败/);
      assert.doesNotMatch(attempts.at(-1)!, /original preview|snapshot edit/);
      await topics.flush(time + 2000);
      assert.equal(attempts.length, retried ? 2 : 1, 'the displaced preview is never posted again');
      assert.equal(topics.info(id).state, 'active');
    });
  }
});

test('owner Codex settings button and commands apply only to the bound topic generation', async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const id = 'device:codex';
  const session: SessionMeta = { id, deviceId: 'device', agent: 'codex', localId: 'codex', title: 'Fixture',
    cwd: '/fixture', status: 'idle', controls: { send: true, stop: false, model: true },
    createdAt: time, updatedAt: time, lastSeq: 0 };
  db.upsertSession(session, { generation: 'g1', baseline: true });
  const sent: unknown[][] = [], posts: string[] = [];
  const hub = { nodes: new Map(), async createSession() { assert.fail(); }, async stopSession() { assert.fail(); },
    async codexModels() { return [{ model: 'fixture-model', efforts: ['low', 'high'], defaultEffort: 'low' }]; },
    async sendToSession(...args: unknown[]) { sent.push(args); return 'accepted' as const; } };
  const menus = new Map<string, { body: { elements: { text: { content: string }; behaviors?: { value: unknown }[] }[] } }>();
  const api: FeishuTransport = {
    async createRoot(card) {
      assert.match(JSON.stringify(card), /模型与推理强度/);
      return { root: 'om_root', chat, thread: 'omt_root' };
    },
    async reply(_root, text) { posts.push(text); },
    async updateRoot() {},
    async replyCard(root, card) {
      assert.equal(root, 'om_root');
      const message = 'om_menu_' + menus.size;
      menus.set(message, card as (typeof menus extends Map<string, infer V> ? V : never));
      return { thread: 'omt_root', message };
    },
  };
  const topics = new FeishuTopics(db, hub, api, cfg);
  const dm = new FeishuDM(db, hub, topics, api, cfg);
  topics.setMode(id, 'active');
  await topics.flush();
  let done: Promise<void> | undefined;
  const sdk = feishuDispatcher(cfg, event => { done = dm.dispatch(event); });
  let seq = 0;
  const receive = async (value: unknown) => {
    done = undefined;
    await sdk.invoke(value, { needCheck: false });
    await done;
    await topics.flush();
  };
  const say = (text: string, override = {}) => {
    const event = textEvent();
    Object.assign(event.event.message, { message_id: `om_${++seq}`, content: JSON.stringify({ text }), ...override });
    return receive(event);
  };
  const click = (message: string, value: unknown, openId = cfg.owner) =>
    receive({ schema: '2.0', header: { ...textEvent().header, event_id: 'evt_click_' + ++seq, event_type: 'card.action.trigger' },
      event: { operator: { open_id: openId }, context: { open_chat_id: chat, open_message_id: message },
        action: { value } } });
  const choice = (menu: string, label: string) =>
    menus.get(menu)!.body.elements.find(e => e.text.content === label)!.behaviors![0].value;
  await click('om_root', { command: 'codexSettings' });
  const model = choice('om_menu_0', 'fixture-model');
  await click('om_menu_0', model, 'ou_other');
  await click('om_wrong', model);
  assert.equal(menus.size, 1);
  await click('om_menu_0', model);
  assert.equal(menus.size, 2);
  await click('om_menu_1', choice('om_menu_1', 'low'));
  await say('via menu');
  assert.deepEqual(sent.pop(), [id, 'via menu', 'feishu', 'g1', undefined, { model: 'fixture-model', effort: 'low' }]);
  await say('/模型 默认');
  await say('/模型 fixture-model high', { root_id: 'om_other', thread_id: 'omt_other' });
  await say('unconfigured');
  assert.deepEqual(sent.pop(), [id, 'unconfigured', 'feishu']);
  await say('/模型 fixture-model off');
  assert.ok(posts.some(text => text.includes('支持以下强度')));
  assert.deepEqual(sent, []);
  await say('/模型 fixture-model');
  await say('/强度 high');
  await say('configured');
  assert.deepEqual(sent.pop(), [id, 'configured', 'feishu', 'g1', undefined, { model: 'fixture-model', effort: 'high' }]);
  db.upsertSession(session, { generation: 'g2', baseline: true });
  await say('stale');
  assert.deepEqual(sent, []);
  assert.ok(posts.some(text => text.includes('会话已变化')));
  await say('/模型 默认');
  await say('ordinary');
  assert.deepEqual(sent.pop(), [id, 'ordinary', 'feishu']);
});

test('owner opts into Desktop handoff on the original card and messages keep the same session generation', async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const id = 'device:desktop';
  const session: SessionMeta = { id, deviceId: 'device', agent: 'codex', localId: 'desktop', title: 'Desktop',
    originator: 'Codex Desktop', cwd: '/fixture', status: 'idle',
    controls: { send: true, stop: false, model: false, codexHandoff: true }, createdAt: time, updatedAt: time, lastSeq: 0 };
  db.upsertSession(session, { generation: 'g1', baseline: true });
  const sent: unknown[][] = [], posts: string[] = [], checks: unknown[][] = [];
  let busy = true;
  const hub = { nodes: new Map(), async createSession() { assert.fail('must resume the original thread'); },
    async stopSession() { assert.fail('must not interrupt other clients'); },
    async checkCodexHandoff(...args: unknown[]) {
      checks.push(args);
      if (busy) throw new CodexHandoffRejected('原会话仍被占用');
    },
    async sendViaCodexHandoff(...args: unknown[]) {
      if (args[1] !== db.historyGeneration(id)) throw new CodexHandoffRejected('会话已变化');
      sent.push(['handoff', ...args]);
      return 'accepted' as const;
    },
    async sendToSession(...args: unknown[]) { sent.push(['bridge', ...args]); return 'accepted' as const; } };
  const api: FeishuTransport = {
    async createRoot(card) {
      assert.match(JSON.stringify(card), /接续原会话/);
      return { root: 'om_root', chat, thread: 'omt_root' };
    },
    async reply(_root, text) { posts.push(text); },
    async updateRoot() {},
  };
  const topics = new FeishuTopics(db, hub, api, cfg);
  const dm = new FeishuDM(db, hub, topics, api, cfg);
  topics.setMode(id, 'active');
  await topics.flush();
  let done: Promise<void> | undefined;
  const sdk = feishuDispatcher(cfg, event => { done = dm.dispatch(event); });
  let seq = 0;
  const receive = async (value: unknown) => {
    done = undefined;
    await sdk.invoke(value, { needCheck: false });
    await done;
    await topics.flush();
  };
  const say = (text: string, root = 'om_root') => {
    const input = textEvent();
    Object.assign(input.event.message, { message_id: 'om_' + ++seq, root_id: root, content: JSON.stringify({ text }) });
    return receive(input);
  };
  const click = (root = 'om_root', owner = cfg.owner) =>
    receive({ schema: '2.0', header: { ...textEvent().header, event_id: 'evt_' + ++seq, event_type: 'card.action.trigger' },
      event: { operator: { open_id: owner }, context: { open_chat_id: chat, open_message_id: root },
        action: { value: { command: 'codexHandoff' } } } });
  await click('om_other');
  await click('om_root', 'ou_other');
  assert.equal(checks.length, 0);
  await click();
  assert.match(posts.at(-1)!, /仍被占用/);
  assert.deepEqual(sent, []);
  busy = false;
  await click();
  assert.match(posts.at(-1)!, /可以尝试接续/);
  assert.deepEqual(checks, [[id, 'g1'], [id, 'g1']]);
  await say('continue');
  assert.deepEqual(sent.pop(), ['handoff', id, 'g1', 'continue', undefined]);
  db.upsertSession(session, { generation: 'g2', baseline: true });
  await say('stale target');
  assert.match(posts.at(-1)!, /消息未发送/);
  assert.deepEqual(sent, []);
  await say('/接续原会话');
  await say('same thread');
  assert.deepEqual(sent.pop(), ['handoff', id, 'g2', 'same thread', undefined]);
  await say('/返回桌面');
  await say('normal route');
  assert.deepEqual(sent.pop(), ['bridge', id, 'normal route', 'feishu']);
});
