import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import type { FeishuEvent, FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';
import { publicMessage, type SessionMessage, type SessionMeta } from '../shared/types.ts';

const scope = { appId: 'cli_fixture', tenant: 'tenant_fixture', owner: 'ou_owner' };
const chat = 'oc_fixture';
const now = Date.now();
const attachment = { type: 'file', key: 'file_secret', name: 'private-name.bin' } as const;
const input = (key: string, id = 'a', text = `private input ${key}`): Extract<FeishuEvent, { kind: 'text' }> => ({
  kind: 'text', eventId: `message:om_${key}`, message: `om_${key}`, chat, root: `om_${id}`,
  thread: `omt_${id}`, related: true, text,
});
const recall = (event: ReturnType<typeof input>, suffix = ''): Extract<FeishuEvent, { kind: 'recall' }> => ({
  kind: 'recall', chat: event.chat, message: event.message, eventId: `recall:${event.message}${suffix}`,
});
const directOpen = (key: string, id = 'a') => ({
  ...input(key, id, `/open ${id}`), root: undefined, thread: undefined, related: false,
});
const history = (text: string, seq = 1) => ({ sessionId: 'a', seq, time: now, text, role: 'assistant', kind: 'assistant' } as const);
const prompt = (text: string, seq = 1, sessionId = 'a') => ({ sessionId, seq, time: now, text, role: 'user', kind: 'user' } as const);
const wrapped = (text: string) => `<codex_delegation>\n<source_thread_id>fixture-source-thread</source_thread_id>\n` +
  `<input>${text}</input>\n</codex_delegation>`;
const mirror = (text: string) => `[用户]\n${text}`;
type TopicHub = ConstructorParameters<typeof FeishuTopics>[1];
type HistoryPage = Awaited<ReturnType<NonNullable<TopicHub['readHistory']>>>;
const page = (...messages: SessionMessage[]): HistoryPage => ({
  messages, generation: 'original', throughSeq: messages.at(-1)?.seq ?? 0, hasMore: false, offline: false,
});

async function fixture(t: TestContext, options: {
  send?: TopicHub['sendToSession'];
  hub?: Partial<TopicHub>;
  transport?: Partial<FeishuTransport>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-recall-'));
  const file = join(dir, 'db');
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const configure = (id: string, generation = 'original', patch?: Partial<SessionMeta>) => {
    const session: SessionMeta = { id, deviceId: 'node', localId: id, agent: 'codex', title: id, cwd: '/private/project',
      status: 'idle', createdAt: now, updatedAt: now, lastSeq: 0 };
    db.upsertSession({ ...session, ...patch }, { generation, baseline: true });
  };
  configure('a'); configure('b');
  const sent: Parameters<TopicHub['sendToSession']>[] = [];
  const replies: [string, string][] = [];
  const roots: unknown[] = [];
  const fileReplies: [string, string][] = [];
  const hub = {
    nodes: new Map(), async createSession() { assert.fail('Unexpected create'); },
    async stopSession() { assert.fail('Recall must never stop a session'); },
    async sendToSession(...args: Parameters<TopicHub['sendToSession']>) {
      sent.push(args);
      return options.send ? options.send(...args) : 'accepted' as const;
    },
    ...options.hub,
  };
  const transport: FeishuTransport = {
    async createRoot(card) {
      roots.push(card);
      const id = roots.length === 1 ? 'a' : roots.length === 2 ? 'b' : `dm${roots.length}`;
      return { root: `om_${id}`, thread: `omt_${id}`, chat };
    },
    async updateRoot() {},
    async reply(root, text) { replies.push([root, text]); },
    async replyFile(root, key) { fileReplies.push([root, key]); },
    ...options.transport,
  };
  let topics = new FeishuTopics(db, hub, transport, scope);
  let dm = new FeishuDM(db, hub, topics, transport, scope);
  topics.setMode('a', 'active');
  topics.setMode('b', 'active');
  // Fix the bindings independently of UUID-sorted root creation.
  db.db.prepare(`UPDATE feishu_topics SET root='om_'||session_id,thread='omt_'||session_id,dm_chat=?,
    sent_revision=revision`).run(chat);
  await topics.flush();
  return {
    get topics() { return topics; }, get dm() { return dm; }, get db() { return db; },
    sent, roots, replies, fileReplies, configure,
    append(...messages: SessionMessage[]) {
      const dialogue = messages.flatMap(message => publicMessage(message) ?? []);
      db.cacheDialogue(dialogue);
      for (const id of new Set(dialogue.map(message => message.sessionId))) {
        const rows = dialogue.filter(message => message.sessionId === id);
        db.advanceSessionCursor(id, Math.max(...rows.map(message => message.seq)), now);
        topics.observe({ id, cause: 'update', prompts: rows.filter(message => message.kind === 'user'),
          progress: rows.filter(message => message.kind === 'assistant') });
      }
    },
    restart() {
      db.db.close(); db = new HubDB(file);
      topics = new FeishuTopics(db, hub, transport, scope);
      dm = new FeishuDM(db, hub, topics, transport, scope);
    },
    otherScope() {
      return new FeishuTopics(db, hub, transport, { ...scope, owner: 'ou_other' });
    },
  };
}

test('recall before receive survives restart and only suppresses the scoped chat and message', async t => {
  const f = await fixture(t);
  const early = input('early');
  await f.dm.dispatch(recall(early));
  f.restart();
  await f.dm.dispatch(early);
  const wrongChat = input('wrong_chat');
  await f.dm.dispatch({ ...recall(wrongChat), chat: 'oc_other' });
  await f.dm.dispatch(wrongChat);
  const wrongOwner = input('wrong_owner', 'b');
  await f.otherScope().dispatch(recall(wrongOwner));
  await f.dm.dispatch(wrongOwner);
  assert.deepEqual(f.sent.map(args => args.slice(0, 2)), [['a', wrongChat.text], ['b', wrongOwner.text]]);
  await f.topics.flush();
  assert.deepEqual(f.replies, []);
});

test('recall cancels a queued topic message and a queued DM command before they run', async t => {
  const agent = Promise.withResolvers<'accepted'>();
  const dmEnter = Promise.withResolvers<void>();
  const dmLeave = Promise.withResolvers<void>();
  let menus = 0;
  const f = await fixture(t, {
    send: () => agent.promise,
    transport: { async createRoot() {
      menus++;
      dmEnter.resolve();
      await dmLeave.promise;
      return { root: 'om_menu', chat };
    } },
  });
  const pending = input('queued');
  const work = [f.dm.dispatch(input('blocker')), f.dm.dispatch(pending)];
  await f.dm.dispatch(recall(pending));
  agent.resolve('accepted');
  await Promise.all(work);
  assert.equal(f.sent.length, 1);

  const dmCommand = (key: string, text: string) => ({
    ...input(key, 'a', text), root: undefined, thread: undefined, related: false,
  });
  const first = f.dm.dispatch(dmCommand('menu', '/devices'));
  await dmEnter.promise;
  const second = dmCommand('queued_menu', '/recent');
  const secondWork = f.dm.dispatch(second);
  await f.dm.dispatch(recall(second));
  dmLeave.resolve();
  await Promise.all([first, secondWork]);
  assert.equal(menus, 1);
});

test('recalling a typed open cancels a blocked history read without removing live posts', async t => {
  const entered = Promise.withResolvers<void>();
  const read = Promise.withResolvers<HistoryPage>();
  const f = await fixture(t, { hub: { async readHistory() { entered.resolve(); return read.promise; } } });
  const open = directOpen('open_blocked');
  const request = f.dm.dispatch(open);
  await entered.promise;
  const live = history('live progress');
  f.db.appendMessages([live]);
  f.topics.observe({ id: 'a', cause: 'update', progress: [live] });
  await f.dm.dispatch(recall(open));
  await request;
  // A recalled read must stop anchoring the outgoing queue immediately.
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', live.text]]);
  read.reject(new Error('history failed'));
  await setImmediate();
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', live.text]]);
  assert.deepEqual(f.roots, []);
  assert.equal(f.topics.info('a').state, 'active');
});

test('an independent replay card preserves the shared read after the typed open is recalled', async t => {
  const entered = Promise.withResolvers<void>();
  const read = Promise.withResolvers<HistoryPage>();
  let requests = 0;
  const f = await fixture(t, { hub: { async readHistory() { requests++; entered.resolve(); return read.promise; } } });
  const open = directOpen('open_shared');
  const request = f.dm.dispatch(open);
  await entered.promise;
  const card = f.dm.dispatch({ kind: 'action', action: 'replay', eventId: 'action:card', chat, root: 'om_a' });
  // Let the independent card action join the pending read.
  await setImmediate();
  await f.dm.dispatch(recall(open));
  read.resolve(page(history('shared history')));
  await Promise.all([request, card]);
  await f.topics.flush();
  assert.equal(requests, 1);
  assert.equal(f.roots.length, 0);
  assert.match(f.replies[0]?.[1], /shared history/);
});

test('typed open owns unsent replay chunks and errors across restart but never owns unrelated live posts', async t => {
  for (const failure of [false, true]) {
    await t.test(failure ? 'failed replay' : 'history replay', async t => {
      const live = history('late live', 3);
      const f = await fixture(t, { hub: { async readHistory() {
        if (failure) throw new Error('read failed');
        return page(history('queued history'), live);
      } } });
      const open = directOpen('open_restart');
      await f.dm.dispatch(open);
      f.db.appendMessages([live]);
      f.topics.observe({ id: 'a', cause: 'update', progress: [live] });
      f.restart();
      await f.dm.dispatch(recall(open));
      await f.topics.flush();
      assert.deepEqual(f.replies, [['om_a', live.text]]);
    });
  }
});

test('an unrecalled typed open publishes its queued replay and deduplicates matching live progress', async t => {
  const live = history('one copy only', 2);
  const f = await fixture(t, { hub: { async readHistory() { return page(history('older history'), live); } } });
  await f.dm.dispatch(directOpen('open_normal'));
  f.db.appendMessages([live]);
  f.topics.observe({ id: 'a', cause: 'update', progress: [live] });
  await f.topics.flush();
  await f.topics.flush();
  assert.equal(f.replies.length, 1);
  assert.match(f.replies[0][1], /older history/);
  assert.match(f.replies[0][1], /one copy only/);
});

test('withdrawing an in-flight typed open preserves its matching independent live prompt', async t => {
  const entered = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<void>();
  const live = prompt('independent live prompt');
  const replies: string[] = [];
  const f = await fixture(t, {
    hub: { async readHistory() { return page(live); } },
    transport: { async reply(_root, text) {
      if (text.startsWith('[最近对话')) {
        entered.resolve();
        await provider.promise;
      }
      replies.push(text);
    } },
  });
  const open = directOpen('open_in_flight');
  await f.dm.dispatch(open);
  const flushing = f.topics.flush();
  await entered.promise;
  f.append(live);
  await f.dm.dispatch(recall(open));
  provider.resolve();
  await flushing;
  await f.topics.flush();
  assert.deepEqual(replies, [`[最近对话 · 用户]\n${live.text}`, mirror(live.text)]);
});

test('recall mirrors a real notice append before its ACK without mirroring the original', async t => {
  const ack = Promise.withResolvers<'queued'>();
  const entered = Promise.withResolvers<void>();
  const noticeAck = Promise.withResolvers<'queued'>();
  const noticeEntered = Promise.withResolvers<void>();
  const original = input('inflight');
  const f = await fixture(t, { send: async (_session, text) => {
    if (text === original.text) { entered.resolve(); return ack.promise; }
    noticeEntered.resolve();
    return noticeAck.promise;
  } });
  const send = f.dm.dispatch(original);
  await entered.promise;
  await f.dm.dispatch(recall(original));
  await f.dm.dispatch(recall(original, '-duplicate'));
  f.append(prompt(wrapped(original.text)));
  assert.equal(f.sent.length, 1);
  ack.resolve('queued');
  await send;
  await noticeEntered.promise;
  await f.dm.dispatch(recall(original, '-awaiting-notice-ack'));
  await f.topics.flush();
  assert.deepEqual(f.replies, []);
  assert.equal(f.sent.length, 2);
  const [session, notice, source, generation] = f.sent[1];
  assert.equal(session, 'a');
  assert.equal(source, 'feishu');
  assert.equal(generation, 'original');
  assert.match(notice, /\[飞书撤回通知\].*UTC/);
  assert.match(notice, /无法确认时不要中断任何工作/);
  assert.ok(!notice.includes(original.text));
  f.append(prompt(wrapped(notice), 2));
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', mirror(notice)]]);
  noticeAck.resolve('queued');
  await setImmediate();
  f.restart();
  await f.dm.dispatch(recall(original, '-after-restart'));
  await f.topics.flush();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.replies, [['om_a', mirror(notice)]]);
});

test('an actual recall notice append keeps its sequence and post UUID across restart and Feishu retry', async t => {
  const attempts: [string, string, string][] = [];
  const f = await fixture(t, { transport: {
    async reply(root, text, uuid) {
      assert.ok(uuid);
      attempts.push([root, text, uuid]);
      if (attempts.length === 1) throw new Error('Feishu reply ACK lost');
    },
  } });
  const original = input('retry_mirror');
  await f.dm.dispatch(original);
  await f.dm.dispatch(recall(original));
  const notice = f.sent[1][1];
  await f.topics.flush();
  assert.equal(attempts.length, 0, 'a successful send ACK is not a public history append');
  f.append(prompt(wrapped(original.text)), prompt(wrapped(notice), 2));
  const body = mirror(notice);
  const post = f.db.db.prepare('SELECT seq, kind, content, uuid FROM feishu_posts WHERE content=?')
    .get(body) as { seq: number; kind: string; content: string; uuid: string };
  assert.match(post.uuid, /^[\da-f-]{36}$/);
  assert.deepEqual(post, { seq: 2, kind: 'text', content: body, uuid: post.uuid });
  f.restart();
  const attemptAt = Date.now();
  await f.topics.flush(attemptAt);
  assert.deepEqual(attempts, [['om_a', body, post.uuid]]);
  f.restart();
  await f.dm.dispatch(recall(original, '-retry'));
  await f.topics.flush(attemptAt + 999);
  assert.equal(attempts.length, 1);
  await f.topics.flush(attemptAt + 1000);
  assert.deepEqual(attempts, [['om_a', body, post.uuid], ['om_a', body, post.uuid]]);
  f.restart();
  await f.dm.dispatch(recall(original, '-done'));
  await f.topics.flush(attemptAt + 2000);
  assert.equal(attempts.length, 2);
  assert.equal(f.sent.length, 2);
});

test('a notice ACK from before a topic binding change does not publish into the new binding', async t => {
  const entered = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<'accepted'>();
  const original = input('changed_binding');
  const f = await fixture(t, { send: async (_session, text) => {
    if (text === original.text) return 'accepted';
    entered.resolve();
    return ack.promise;
  } });
  await f.dm.dispatch(original);
  const recalled = f.dm.dispatch(recall(original));
  await entered.promise;
  f.topics.setMode('a', 'paused');
  f.topics.setMode('a', 'active');
  ack.resolve('accepted');
  await recalled;
  await f.topics.flush();
  f.restart();
  await f.dm.dispatch(recall(original, '-new-binding'));
  await f.topics.flush();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.replies, []);
});

test('manual recall-like text mirrors normally while a delayed recalled Feishu echo stays hidden', async t => {
  const f = await fixture(t);
  const original = input('echo');
  await f.dm.dispatch(original);
  await f.dm.dispatch(recall(original));
  const notice = f.sent[1][1];
  const manual = '[飞书撤回通知] manually entered text';
  f.restart();
  f.append(prompt(notice, 2), prompt(wrapped(original.text)), prompt(manual, 3));
  await f.topics.flush();
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', mirror(notice)], ['om_a', mirror(manual)]]);
  assert.equal(f.sent.length, 2);
});

test('Feishu origin consumes exactly one eligible echo per send, scoped by cursor and topic across restart', async t => {
  const f = await fixture(t);
  const identical = 'first line\nsecond line';
  const one = input('identical_one', 'a', ` ${identical.replaceAll('\n', '\r\n')} `);
  const two = input('identical_two', 'a', identical);
  const pending = () => (f.db.db.prepare(`SELECT message FROM feishu_inbound_recall
    WHERE prompt_digest IS NOT NULL ORDER BY id`).all() as { message: string }[]).map(row => row.message);
  f.db.advanceSessionCursor('a', 3, now);
  await f.dm.dispatch(one);
  await f.dm.dispatch(two);
  assert.deepEqual(pending(), [one.message, two.message]);

  f.restart();
  f.append(prompt(identical, 3), prompt(identical, 4, 'b'));
  await f.topics.flush();
  assert.deepEqual(pending(), [one.message, two.message]);
  assert.deepEqual(f.replies.filter(([root]) => root === 'om_b'), [['om_b', mirror(identical)]]);
  assert.deepEqual(f.replies.filter(([root]) => root === 'om_a'), [['om_a', mirror(identical)]]);

  f.append(prompt(wrapped(identical), 4));
  assert.deepEqual(pending(), [two.message]);
  f.append(prompt(identical, 6), prompt(identical, 5));
  assert.deepEqual(pending(), []);
  await f.topics.flush();
  await f.topics.flush();
  assert.deepEqual(f.replies.filter(([root]) => root === 'om_a'), [['om_a', mirror(identical)], ['om_a', mirror(identical)]]);
});

test('an existing recall database upgrades without rewriting or backfilling old records', async t => {
  const f = await fixture(t);
  const legacy = input('legacy_schema');
  await f.dm.dispatch(legacy);
  const row = f.db.db.prepare('SELECT message,state,target FROM feishu_inbound_recall WHERE message=?');
  const previous = row.get(legacy.message);
  f.db.db.exec(`ALTER TABLE feishu_inbound_recall DROP COLUMN prompt_digest;
    ALTER TABLE feishu_inbound_recall DROP COLUMN prompt_base_seq`);

  f.restart();
  const migrated = f.db.db.prepare(`SELECT message,state,target,prompt_digest,prompt_base_seq FROM feishu_inbound_recall
    WHERE message=?`).get(legacy.message);
  assert.deepEqual(migrated, { ...previous as object, prompt_digest: null, prompt_base_seq: null });
  const current = input('upgraded_schema');
  await f.dm.dispatch(current);
  f.append(prompt(current.text));
  await f.topics.flush();
  assert.deepEqual(f.replies, []);
});

test('definite Hub preflight failures cannot suppress the next identical local input', async t => {
  for (const [scenario, text] of [['offline', 'continue'], ['invalid request', 'x'.repeat(100_001)]]) {
    await t.test(scenario, async t => {
      let hub: Hub;
      const f = await fixture(t, { send: (...args) => hub.sendToSession(...args) });
      hub = new Hub(f.db, createServer());
      const original = input('not_dispatched', 'a', text);
      await f.dm.dispatch(original);
      await f.topics.flush();
      assert.match(f.replies[0]?.[1], /操作未确认/);
      f.append(prompt(text));
      await f.topics.flush();
      assert.deepEqual(f.replies.slice(1), [['om_a', mirror(text.slice(0, 12_000))]]);
      await f.dm.dispatch(recall(original));
      await f.topics.flush();
      assert.equal(f.sent.length, 1, 'recall cannot send a notice for an original command never dispatched');
      assert.equal(f.replies.length, 2);
    });
  }
});

test('an ambiguous delivery failure retains origin for a delayed echo', async t => {
  const f = await fixture(t, { async send() { throw new Error('Device command ACK lost'); } });
  const original = input('ambiguous_echo', 'a', 'continue');
  await f.dm.dispatch(original);
  f.restart();
  f.append(prompt(wrapped(original.text)), prompt(original.text, 2));
  await f.topics.flush();
  await f.topics.flush();
  assert.match(f.replies[0]?.[1], /操作未确认/);
  assert.deepEqual(f.replies.slice(1), [['om_a', mirror(original.text)]]);
});

test('explicit replay still renders a selected history row, but its later live poll consumes Feishu origin', async t => {
  const original = input('replayed_original');
  const echoed = prompt(wrapped(original.text));
  const f = await fixture(t, { hub: { async readHistory() { return page(echoed); } } });
  await f.dm.dispatch(original);
  await f.topics.open('a');
  await f.topics.flush();
  f.append(echoed, prompt(original.text, 2));
  await f.topics.flush();
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', `[最近对话 · 用户]\n${original.text}`], ['om_a', mirror(original.text)]]);
});

test('Feishu echo correlation is invalidated by history rewrite and does not cross binding epochs', async t => {
  for (const change of ['rewritten', 'paused', 'unbound'] as const) {
    await t.test(change, async t => {
      const f = await fixture(t);
      const original = input('before_change');
      await f.dm.dispatch(original);
      if (change === 'rewritten') {
        f.topics.observe({ id: 'a', cause: 'replacement', rewritten: true });
      } else {
        f.topics.setMode('a', change);
        f.topics.setMode('a', 'active');
      }
      f.append(prompt(wrapped(original.text)));
      await f.topics.flush();
      assert.deepEqual(f.replies, [['om_a', mirror(original.text)]]);
    });
  }
});

test('Feishu attachments correlate the final imported prompt without storing its text, key or paths', async t => {
  const imported = '/private/staged/final-attachment.bin';
  const exportDir = '/private/return-here';
  const f = await fixture(t, {
    hub: { async writeFeishuImport() { return { path: imported, exportDir }; } },
    transport: { async downloadResource() { return Buffer.of(1); } },
  });
  const original = { ...input('attachment_echo'), attachments: [attachment] };
  await f.dm.dispatch(original);
  const final = f.sent[0][1];
  assert.ok(final.includes(original.text) && final.includes(imported) && final.includes(exportDir));
  const row = f.db.db.prepare('SELECT * FROM feishu_inbound_recall WHERE message=?').get(original.message);
  const persisted = JSON.stringify(row);
  for (const privateValue of [original.text, attachment.key, attachment.name, imported, exportDir]) {
    assert.ok(!persisted.includes(privateValue));
  }
  f.append(prompt(wrapped(final)), prompt(original.text, 2));
  await f.topics.flush();
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', mirror(original.text)]]);
});

test('live user rendering drops private wrapper input, escapes angle brackets and truncates whole characters', async t => {
  const f = await fixture(t);
  const visible = '<tag>' + 'a'.repeat(11_994);
  f.append(prompt(wrapped(`${visible}🙂 suffix`)), prompt(wrapped('# AGENTS.md\nprivate content'), 2));
  await f.topics.flush();
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', mirror(visible.replace('<tag>', '＜tag＞'))]]);
  assert.ok(f.replies[0][1].isWellFormed());
});

test('an accepted old message gets a non-content locator, and stale bindings are not forwarded', async t => {
  const f = await fixture(t);
  const first = input('first');
  await f.dm.dispatch(first);
  await f.dm.dispatch(input('more_recent'));
  await f.dm.dispatch(input('other_topic', 'b'));
  f.restart();
  await f.dm.dispatch(recall(first));
  const text = f.sent.at(-1)![1];
  assert.match(text, /同一话题中的 1 条较新的飞书消息/);
  assert.ok(!text.includes(first.text));
  assert.equal(f.sent.at(-1)![0], 'a');
  f.append(prompt(text));
  await f.topics.flush();
  assert.deepEqual(f.replies, [['om_a', mirror(text)]]);

  const replaced = input('replaced');
  await f.dm.dispatch(replaced);
  f.configure('a', 'replacement');
  await f.dm.dispatch(recall(replaced));
  assert.equal(f.sent.at(-1)![1], replaced.text);
  await f.topics.flush();
  assert.match(f.replies[1][1], /原会话已变更/);
  assert.equal(f.replies[1][0], 'om_a');

  const paused = input('paused', 'b');
  await f.dm.dispatch(paused);
  f.topics.setMode('b', 'paused');
  f.topics.setMode('b', 'active');
  await f.dm.dispatch(recall(paused));
  await f.topics.flush();
  assert.equal(f.sent.at(-1)![1], paused.text);
  assert.equal(f.replies.length, 2);
});

test('unconfirmed original or follow-up results produce a notice only in the original topic', async t => {
  const ack = Promise.withResolvers<'accepted'>();
  const entered = Promise.withResolvers<void>();
  const unknown = input('unknown');
  const f = await fixture(t, { send: async (_session, text) => {
    if (text === unknown.text) { entered.resolve(); return ack.promise; }
    if (text.startsWith('[飞书撤回通知]')) throw new Error('could not send');
    return 'accepted';
  } });
  const send = f.dm.dispatch(unknown);
  await entered.promise;
  await f.dm.dispatch(recall(unknown));
  ack.reject(new Error('original ACK lost'));
  await send;
  const followUp = input('notify_failure', 'b');
  await f.dm.dispatch(followUp);
  await f.dm.dispatch(recall(followUp));
  await f.topics.flush();
  assert.equal(f.sent.length, 3);
  assert.equal(f.replies.length, 2);
  assert.ok(f.replies.some(([root, text]) => root === 'om_a' && text.includes('无法确认原消息是否已到达')));
  assert.ok(f.replies.some(([root, text]) => root === 'om_b' && text.includes('无法确认 Agent 是否收到撤回通知')));
  assert.ok(f.replies.every(([, text]) => !text.includes(unknown.text) && !text.includes(followUp.text)));
});

test('an automatic recall notice does not invalidate an available Hermes attachment export', async t => {
  const f = await fixture(t, { hub: { hermesFeishuExportId: () => 'verified-id' } });
  f.configure('hermes', 'hermes-generation', { agent: 'hermes', controls: { send: true, stop: false, model: false } });
  f.topics.setMode('hermes', 'active');
  f.db.db.prepare("UPDATE feishu_topics SET root='om_hermes',thread='omt_hermes',dm_chat=?,sent_revision=revision WHERE session_id='hermes'")
    .run(chat);
  const original = input('hermes_export', 'hermes');
  await f.dm.dispatch(original);
  await f.dm.dispatch(recall(original));
  await f.topics.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.replies[0][0], 'om_hermes');
  assert.match(f.replies[0][1], /不影响正在执行的 Hermes 任务或可回传的文件/);
});

test('restart turns an interrupted original ACK into an unknown outcome, not a second send', async t => {
  const f = await fixture(t);
  const original = input('restart_unknown');
  await f.dm.dispatch(original);
  f.db.db.prepare("UPDATE feishu_inbound_recall SET state='sending',recalled=1 WHERE message=?").run(original.message);
  f.restart();
  await f.topics.flush();
  await f.topics.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.replies.length, 1);
  assert.match(f.replies[0][1], /无法确认原消息是否已到达/);
});

test('restart reports an interrupted recall notice ACK only once without sending another notice', async t => {
  const entered = Promise.withResolvers<void>();
  const noticeAck = Promise.withResolvers<'accepted'>();
  const original = input('interrupted_notice');
  const f = await fixture(t, { send: async (_session, text) => {
    if (text === original.text) return 'accepted';
    entered.resolve();
    return noticeAck.promise;
  } });
  await f.dm.dispatch(original);
  void f.dm.dispatch(recall(original));
  await entered.promise;
  f.restart();
  await f.topics.flush();
  f.restart();
  await f.dm.dispatch(recall(original, '-repeat'));
  await f.topics.flush();
  assert.equal(f.sent.length, 2);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0][0], 'om_a');
  assert.match(f.replies[0][1], /无法确认 Agent 是否收到撤回通知/);
});

test('recall replaces the matching queued error without clearing an unrelated receipt', async t => {
  const f = await fixture(t, { send: async () => { throw new Error('unknown'); } });
  const first = input('first_error');
  const second = input('second_error');
  await f.dm.dispatch(first);
  await f.dm.dispatch(second);
  await f.dm.dispatch(recall(first));
  const receipt = () => f.db.db.prepare('SELECT receipt FROM feishu_topics WHERE session_id=?')
    .pluck().get('a');
  assert.match(String(receipt()), /操作未确认/);
  await f.dm.dispatch(recall(second));
  assert.equal(receipt(), '');
  await f.topics.flush();
  await f.topics.flush();
  assert.equal(f.replies.length, 2);
  assert.ok(f.replies.every(([root, text]) => root === 'om_a' && text.includes('无法确认原消息是否已到达')));
});

test('recall aborts a blocked attachment download and cleanup without forwarding partial imports', async t => {
  const entered = Promise.withResolvers<void>();
  const name = 'previously-finalized.bin';
  const finalized: string[] = [];
  const removedTemps: string[] = [];
  const reactions = new Map<string, string>();
  let laterSignal: AbortSignal | undefined;
  const f = await fixture(t, {
    transport: {
      async *streamResource(_message, resource, signal) {
        if (resource.name === name) { yield Buffer.of(1); return; }
        laterSignal = signal;
        entered.resolve();
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      async addReaction(message, emoji) { reactions.set(message, emoji); return emoji; },
      async removeReaction(message) { reactions.delete(message); },
    },
    hub: { async writeFeishuImportStream(_id, _gen, file, _type, stream, current) {
      try {
        for await (const _bytes of stream) assert.ok(current?.());
        assert.ok(current?.());
        finalized.push(file);
        return { path: `/private/${file}` };
      } catch (error) {
        assert.equal(current?.(), false);
        removedTemps.push(file);
        throw error;
      }
    } },
  });
  const original = { ...input('with_attachment'), attachments: [{ ...attachment, name }, attachment] };
  const work = f.dm.dispatch(original);
  await entered.promise;
  await f.dm.dispatch(recall(original));
  assert.equal(laterSignal?.aborted, true);
  await work;
  await setImmediate();
  await f.topics.flush();
  assert.deepEqual(removedTemps, [attachment.name]);
  assert.deepEqual(finalized, [name]);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.replies, []);
  assert.deepEqual([...reactions], []);
});

test('recall removes pending /file posts and closes the in-flight export guard', async t => {
  const intoExport = Promise.withResolvers<void>();
  const leaveExport = Promise.withResolvers<void>();
  const seen: string[] = [];
  const uploads: string[] = [];
  const f = await fixture(t, {
    hub: { async readFeishuExport(_id, name, canExport) {
      seen.push(name);
      if (name === 'blocked.bin') {
        intoExport.resolve();
        await leaveExport.promise;
        assert.equal(canExport?.(), false);
      }
      return Buffer.of(2);
    } },
    transport: { async uploadFile(name) { uploads.push(name); return `file_${name}`; } },
  });
  const queued = input('queued_file', 'a', '/file queued.bin');
  const blocked = input('blocked_file', 'a', '/file blocked.bin');
  await f.dm.dispatch(queued);
  await f.dm.dispatch(recall(queued));
  await f.dm.dispatch(blocked);
  const flush = f.topics.flush();
  await intoExport.promise;
  await f.dm.dispatch(recall(blocked));
  leaveExport.resolve();
  await flush;
  await f.dm.dispatch(input('good_file', 'a', '/file unrelated.bin'));
  await f.topics.flush();
  assert.deepEqual(seen, ['blocked.bin', 'unrelated.bin']);
  assert.deepEqual(uploads, ['unrelated.bin']);
  assert.deepEqual(f.fileReplies, [['om_a', 'file_unrelated.bin']]);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.sent, []);
});

test('background positive checks run without delaying flush or normal forwarding', async t => {
  const delayedProbe = Promise.withResolvers<boolean>();
  const probed: string[][] = [];
  const original = input('probe');
  const f = await fixture(t, {
    transport: { async isRecalled(id, message) {
      probed.push([id, message]);
      if (message === original.message) return delayedProbe.promise;
      throw new Error('missing API permission');
    } },
  });
  await f.topics.dispatch(original, now);
  await f.topics.flush(now + 1_999);
  assert.equal(probed.length, 0);
  await f.topics.flush(now + 2_000);
  assert.deepEqual(probed, [[chat, original.message]]);
  await f.topics.dispatch(input('last', 'b'), now + 2_001);
  assert.equal(f.sent.length, 2);
  delayedProbe.resolve(true);
  await setImmediate();
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2][0], 'a');
  await f.topics.flush(now + 9_000);
  await setImmediate();
  assert.equal(f.sent.length, 3);
});
