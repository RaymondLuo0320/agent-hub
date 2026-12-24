import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { HubDB } from '../server/src/db.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { sessionResultCard, type FeishuEvent, type FeishuTransport } from '../server/src/feishu.ts';
import type { SessionChange } from '../server/src/hub.ts';
import type { SessionMessage, TurnOutcome } from '../shared/types.ts';

const chat = 'oc_fixture';
const scope = { appId: 'cli_fixture', owner: 'ou_owner' };
const message = (id: string, seq: number, role: 'user' | 'assistant', text: string): SessionMessage =>
  ({ sessionId: id, seq, role, kind: role, time: Date.now(), text });
const result = (startSeq: number, seq: number, outcome: TurnOutcome = 'success') => ({ seq, startSeq, outcome });

function fixture(t: TestContext, options: {
  send?: (id: string, text: string) => Promise<'queued' | 'accepted'>;
  add?: (message: string, emoji: string) => Promise<void>;
  remove?: (message: string, reaction: string) => Promise<void>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-feedback-'));
  const file = join(dir, 'db');
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const time = Date.now();
  for (const id of ['a', 'b']) {
    db.upsertSession({ id, deviceId: 'device', localId: id, agent: 'codex', title: id, cwd: '/fixture',
      status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
  }
  const notes: string[][] = [], resultCards: unknown[] = [], rootCards: unknown[] = [], resultKeys: string[] = [];
  const actions: string[][] = [];
  const shown = new Map<string, string>();
  const transport: FeishuTransport = {
    async createRoot(card) {
      const id = (card as ReturnType<typeof sessionResultCard>).header.title.content;
      rootCards.push(card);
      return { root: `om_${id}`, chat, thread: `omt_${id}` };
    },
    async updateRoot(_root, card) { rootCards.push(card); },
    async reply(root, text) { notes.push([root, text]); },
    async replyCard(_root, card, uuid) { resultCards.push(card); resultKeys.push(uuid); },
    async addReaction(message, emoji) {
      actions.push(['add', message, emoji]);
      await options.add?.(message, emoji);
      assert.equal(shown.get(message), undefined, 'the previous emoji has already been removed');
      shown.set(message, emoji);
      return `${message}/${emoji}`;
    },
    async removeReaction(message, reaction) {
      actions.push(['remove', message, reaction]);
      await options.remove?.(message, reaction);
      assert.equal(reaction, `${message}/${shown.get(message)}`);
      shown.delete(message);
    },
  };
  const sent: string[][] = [];
  const hub = {
    async sendToSession(id: string, text: string) { sent.push([id, text]); return options.send ? options.send(id, text) : 'queued' as const; },
    async stopSession() {},
  };
  let topics = new FeishuTopics(db, hub, transport, scope);
  topics.setMode('a', 'active'); topics.setMode('b', 'active');
  const event = (id: string, key: string, text: string): Extract<FeishuEvent, { kind: 'text' }> => ({
    kind: 'text', eventId: `message:om_${key}`, message: `om_${key}`, chat, root: `om_${id}`, thread: `omt_${id}`, related: true, text,
  });
  return {
    actions, shown, sent, notes, resultCards, rootCards, resultKeys, event,
    get topics() { return topics; },
    get db() { return db; },
    restart(nextScope = scope) {
      db.db.close();
      db = new HubDB(file);
      topics = new FeishuTopics(db, hub, transport, nextScope);
    },
    observe(id: string, patch: Partial<SessionChange>) {
      db.appendMessages([...(patch.prompts ?? []), ...(patch.progress ?? [])]);
      topics.observe({ id, cause: 'update', ...patch });
    },
  };
}

test('temporary emoji follows the original message, real reply and terminal range across queued requests', async t => {
  const f = fixture(t);
  await f.topics.flush();
  const first = f.event('a', 'first', 'identical queued prompt');
  const later = f.event('a', 'later', first.text);
  const isolated = f.event('b', 'other', 'other topic');
  await Promise.all([f.topics.dispatch(first), f.topics.dispatch(later), f.topics.dispatch(isolated),
    f.topics.dispatch(first), f.topics.dispatch({ ...f.event('a', 'wrong', 'outside'), thread: 'omt_b' })]);
  await setImmediate();
  assert.deepEqual(f.sent, [['a', first.text], ['b', isolated.text], ['a', later.text]]);
  assert.deepEqual([...f.shown].sort(), [['om_first', 'OnIt'], ['om_later', 'OnIt'], ['om_other', 'OnIt']]);
  for (const m of ['om_first', 'om_later', 'om_other']) {
    assert.deepEqual(f.actions.filter(a => a[1] === m), [['add', m, 'Get'], ['remove', m, `${m}/Get`], ['add', m, 'OnIt']]);
  }

  f.observe('a', { progress: [message('a', 2, 'assistant', 'older turn')], results: [result(1, 3)] });
  await setImmediate();
  assert.equal(f.shown.get(first.message), 'OnIt');
  assert.equal(f.shown.get(later.message), 'OnIt');

  const wrapped = `<codex_delegation>\n<source_thread_id>fixture</source_thread_id>\n<input>${first.text}</input>\n</codex_delegation>`;
  f.observe('a', { prompts: [message('a', 5, 'user', wrapped)] });
  f.observe('a', { progress: [message('a', 6, 'assistant', 'first real reply')] });
  await setImmediate();
  assert.equal(f.shown.get(first.message), 'Typing');
  assert.equal(f.shown.get(later.message), 'OnIt');
  assert.equal(f.shown.get(isolated.message), 'OnIt');
  f.observe('a', { results: [result(4, 7)] });
  await setImmediate();
  assert.equal(f.shown.get(first.message), undefined);
  assert.equal(f.shown.get(later.message), 'OnIt');

  f.observe('a', { prompts: [message('a', 9, 'user', later.text)],
    progress: [message('a', 10, 'assistant', 'second real reply')], results: [result(8, 11)] });
  await setImmediate();
  assert.deepEqual([...f.shown], [['om_other', 'OnIt']]);
  for (let i = 0; i < 4; i++) await f.topics.flush();
  assert.deepEqual(f.notes, [['om_a', 'older turn'], ['om_a', 'first real reply'], ['om_a', 'second real reply']]);
  assert.deepEqual(f.resultCards, []);
  assert.doesNotMatch(JSON.stringify(f.rootCards), /已接受消息|已将消息排队/);
  f.topics.setMode('b', 'paused');
  await setImmediate();
  assert.equal(f.shown.size, 0);
});

test('completion before late ACK and add completion removes the late reaction without delaying output', async t => {
  const send = Promise.withResolvers<'accepted'>();
  const add = Promise.withResolvers<void>();
  const f = fixture(t, { send: () => send.promise, add: () => add.promise });
  await f.topics.flush();
  const request = f.event('a', 'late', 'quick prompt');
  const inflight = f.topics.dispatch(request);
  await setImmediate();
  assert.deepEqual(f.sent, [['a', request.text]]);
  f.observe('a', { prompts: [message('a', 2, 'user', request.text)], progress: [message('a', 3, 'assistant', 'already complete')],
    results: [result(1, 4)] });
  await f.topics.flush();
  assert.deepEqual(f.notes, [['om_a', 'already complete']]);
  assert.deepEqual(f.actions, [['add', request.message, 'Get']]);
  send.resolve('accepted');
  await inflight;
  add.resolve();
  await setImmediate();
  assert.deepEqual(f.actions, [['add', request.message, 'Get'], ['remove', request.message, `${request.message}/Get`]]);
  assert.equal(f.shown.size, 0);
});

test('reaction failures, absence of progress, and export commands do not obstruct replies', async t => {
  let temporaryFailure = false;
  const f = fixture(t, {
    async send(_id, text) { if (text === 'refused') throw new Error('bad delivery'); return 'accepted'; },
    async add(message) { if (message === 'om_forbidden') throw new Error('missing scope'); },
    async remove(message) {
      if (message === 'om_refused' && !temporaryFailure) { temporaryFailure = true; throw new Error('temporary provider failure'); }
    },
  });
  const time = Date.now();
  await f.topics.flush(time);
  await f.topics.dispatch(f.event('a', 'forbidden', 'works without reactions'), time);
  await f.topics.dispatch(f.event('a', 'refused', 'refused'), time);
  await f.topics.dispatch(f.event('a', 'export', '/file bad.zip'), time);
  await f.topics.dispatch(f.event('b', 'timeout', 'running without output'), time);
  await setImmediate();
  assert.ok(f.shown.has('om_refused'), 'temporary removal failure must keep the id for retry');
  assert.equal(f.shown.get('om_timeout'), 'OnIt');
  assert.equal(f.actions.some(action => action[1] === 'om_export'), false);
  f.observe('a', { prompts: [message('a', 2, 'user', 'works without reactions')],
    progress: [message('a', 3, 'assistant', 'reply without reactions')], results: [result(1, 4)] });
  await f.topics.flush(Date.now() + 2000);
  await f.topics.flush(Date.now() + 2100);
  await f.topics.flush(time + 31 * 60_000);
  await setImmediate();
  assert.equal(f.shown.size, 0);
  assert.match(f.notes[0][1], /操作未确认/);
  assert.match(f.notes[1][1], /仅可发送/);
  assert.deepEqual(f.notes[2], ['om_a', 'reply without reactions']);
  assert.equal(f.actions.filter(action => action[0] === 'remove' && action[1] === 'om_refused').length, 2);
});

test('no-output success and other outcomes keep status but never quote assistant replies', async t => {
  const f = fixture(t);
  const prior = message('a', 2, 'assistant', 'prior answer');
  f.observe('a', { progress: [prior] });
  await f.topics.flush();
  f.observe('a', { results: [result(1, 3)] });
  await f.topics.flush();
  assert.deepEqual(f.resultCards, []);
  f.observe('a', { results: [result(4, 5)] });
  f.observe('a', { cause: 'replacement', progress: [message('a', 6, 'assistant', 'snapshot answer')], results: [result(6, 7)] });
  f.observe('a', { results: [result(6, 7), result(11, 12, 'unverifiable'), result(8, 9, 'failure'), result(10, 11, 'cancellation')] });
  for (let i = 0; i < 8; i++) await f.topics.flush();
  assert.deepEqual(f.notes, [['om_a', 'prior answer']]);
  assert.deepEqual(f.resultCards.map(card => (card as { body: { elements: { text: { content: string } }[] } }).body.elements.map(e => e.text.content)),
    [['已完成'], ['已完成'], ['执行失败'], ['已停止'], ['结果未确认']]);
  assert.doesNotMatch(JSON.stringify(f.resultCards), /prior answer|snapshot answer/);
});

test('upgrade discards old success previews and standalone accepted receipts before they can post', async t => {
  const f = fixture(t);
  await f.topics.flush();
  const topic = f.db.db.prepare("SELECT id FROM feishu_topics WHERE session_id='a'").get() as { id: string };
  f.db.db.prepare('UPDATE feishu_topics SET receipt=? WHERE id=?').run('设备已接受消息。', topic.id);
  const enqueue = f.db.db.prepare('INSERT INTO feishu_posts(topic_id,seq,content,uuid,kind) VALUES (?,?,?,?,?)');
  enqueue.run(topic.id, null, '设备已将消息排队。', 'legacy-ack', 'text');
  enqueue.run(topic.id, 2, JSON.stringify(sessionResultCard('a', '已完成', 'already posted')), 'legacy-success', 'result');
  f.restart();
  await f.topics.flush();
  assert.deepEqual(f.notes, []);
  assert.deepEqual(f.resultCards, []);
  assert.doesNotMatch(JSON.stringify(f.rootCards), /已接受消息|已将消息排队|already posted/);
});

test('same-scope restart clears only tracked bot reaction IDs and retries asynchronously', async t => {
  const attempt = Promise.withResolvers<void>();
  let failOnce = true;
  const f = fixture(t, { async remove(message, reaction) {
    if (message === 'om_old' && reaction.endsWith('/OnIt') && failOnce) {
      failOnce = false;
      await attempt.promise;
      throw new Error('temporary failure');
    }
  } });
  await f.topics.flush();
  await f.topics.dispatch(f.event('a', 'old', 'body must not be saved for cleanup'));
  await setImmediate();
  const rows = () => f.db.db.prepare('SELECT * FROM feishu_reaction_cleanup').all();
  assert.deepEqual(rows(), [{ scope: 'dm:cli_fixture::ou_owner', message_id: 'om_old', reaction_id: 'om_old/OnIt' }]);
  const beforeRestart = f.actions.length;

  f.restart({ ...scope, owner: 'ou_other' });
  await f.topics.flush();
  await setImmediate();
  assert.equal(f.actions.length, beforeRestart, 'a different scope does not access the pending reaction');
  assert.equal(rows().length, 1);

  f.restart();
  await f.topics.flush();
  assert.deepEqual(f.actions.slice(beforeRestart), [['remove', 'om_old', 'om_old/OnIt']]);
  f.observe('a', { progress: [message('a', 3, 'assistant', 'replies do not wait for cleanup')] });
  await f.topics.flush();
  assert.deepEqual(f.notes, [['om_a', 'replies do not wait for cleanup']]);
  assert.equal(rows().length, 1);

  attempt.resolve();
  await setImmediate();
  await f.topics.flush(Date.now() + 2000);
  await setImmediate();
  assert.deepEqual(f.actions.slice(beforeRestart), [
    ['remove', 'om_old', 'om_old/OnIt'], ['remove', 'om_old', 'om_old/OnIt'],
  ]);
  assert.deepEqual(rows(), []);
  assert.equal(f.shown.size, 0);
  f.restart();
  await f.topics.flush();
  assert.equal(f.actions.length, beforeRestart + 2);
});

test('history rewind permits new terminal status and reaction cleanup at reused sequences', async t => {
  for (const mode of ['active', 'paused', 'unbound'] as const) {
    await t.test(mode, async t => {
      const f = fixture(t);
      f.observe('a', { results: [result(2, 4, 'failure')] });
      await f.topics.flush();
      const baseline = message('a', 1, 'user', 'opening prompt');
      f.db.replaceMessages('a', [baseline], 88);
      f.observe('a', { results: [result(87, 88, 'unverifiable')] });
      f.topics.setMode('a', mode);
      f.db.replaceMessages('a', [baseline], 1);
      f.topics.observe({ id: 'a', cause: 'replacement', results: [result(87, 88, 'unverifiable')] });
      if (mode !== 'active') {
        const updates = f.rootCards.length;
        await f.topics.flush();
        assert.equal(f.rootCards.length, updates);
        assert.equal(f.resultCards.length, 1);
        assert.deepEqual(f.notes, []);
        f.topics.setMode('a', 'active');
      }

      const request = f.event('a', 'rewound', 'new user prompt');
      await f.topics.dispatch(request);
      await setImmediate();
      assert.equal(f.shown.get(request.message), 'OnIt');
      const newResult = result(2, 4, 'failure');
      f.observe('a', { prompts: [message('a', 2, 'user', request.text)], results: [newResult] });
      f.observe('a', { results: [newResult] });
      await f.topics.flush();
      await f.topics.flush();
      await setImmediate();
      assert.equal(f.shown.size, 0);
      assert.equal(f.resultCards.length, 2, 'the old queued status is discarded but the fresh status is delivered once');
      assert.match(JSON.stringify(f.resultCards[1]), /执行失败/);
      assert.notEqual(f.resultKeys[0], f.resultKeys[1], 'the new result cannot reuse the provider key from a prior timeline');
    });
  }
});

test('reconnect keeps exact live answer evidence, not changed or missing snapshot content', async t => {
  for (const scenario of ['same answer', 'changed hidden suffix', 'removed answer'] as const) {
    await t.test(scenario, async t => {
      const f = fixture(t);
      const answer = message('a', 2, 'assistant', `real live answer ${'x'.repeat(1300)} end`);
      f.observe('a', { progress: [answer] });
      await f.topics.flush();
      f.restart();
      const replacement = scenario === 'same answer' ? [answer] : scenario === 'changed hidden suffix'
        ? [{ ...answer, text: `${answer.text} new snapshot-only text` }] : [];
      f.db.replaceMessages('a', replacement, 2);
      f.topics.observe({ id: 'a', cause: 'replacement', progress: replacement });
      await f.topics.flush();
      const root = f.rootCards.at(-1);
      if (scenario === 'same answer') assert.match(JSON.stringify(root), /real live answer/);
      else assert.doesNotMatch(JSON.stringify(root), /real live answer|new snapshot-only text/);
      f.observe('a', { results: [result(1, 4)] });
      await f.topics.flush();
      assert.deepEqual(f.notes, [['om_a', answer.text]]);
      assert.equal(f.resultCards.length, scenario === 'same answer' ? 0 : 1);
      if (scenario !== 'same answer') assert.doesNotMatch(JSON.stringify(f.resultCards), /real live answer|new snapshot-only text/);
    });
  }
});
