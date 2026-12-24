import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubDB } from '../server/src/db.ts';
import type { HubHistoryPage } from '../server/src/history.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import type { FeishuTransport } from '../server/src/feishu.ts';
import type { SessionMessage } from '../shared/types.ts';

const time = Date.UTC(2026, 0, 1);
const id = 'device:session', root = 'om_root', chat = 'oc_fixture';
const config = { appId: 'cli_fixture', owner: 'ou_owner' };
const hub = { async sendToSession() { return 'accepted' as const; }, async stopSession() {} };
const text = (seq: number) => {
  const start = `#${seq}# <x> " \\ \n🙂 `;
  return start + '汉'.repeat(11_999 - start.length) + '🙂 hidden past the per-message limit';
};
function message(seq: number, role: 'user' | 'assistant' = seq === 1 ? 'user' : 'assistant'): SessionMessage {
  return { sessionId: id, seq, role, kind: role, text: text(seq), time };
}

function fixture(t: TestContext, size: number, reply: FeishuTransport['reply'],
  history: Partial<ConstructorParameters<typeof FeishuTopics>[1]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-replay-'));
  const file = join(dir, 'db');
  const transport: FeishuTransport = {
    async createRoot() { return { root, chat }; },
    async updateRoot() {},
    reply,
  };
  let db = new HubDB(file);
  t.after(() => { db.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  db.upsertSession({ id, deviceId: 'device', localId: 'session', agent: 'codex', title: id, cwd: '/fixture',
    status: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 });
  const messages = Array.from({ length: size }, (_, index) => message(index + 1));
  db.appendMessages(messages);
  const topicHub = { ...hub, ...history };
  const topics = new FeishuTopics(db, topicHub, transport, config);
  const dm = new FeishuDM(db, {
    nodes: new Map(), async createSession() { assert.fail('Unexpected session creation'); },
  }, topics, transport, config);
  return {
    messages,
    get db() { return db; },
    topics,
    dm,
    restart() {
      db.db.close();
      db = new HubDB(file);
      return new FeishuTopics(db, topicHub, transport, config);
    },
  };
}

function sequence(text: string) {
  return [...text.matchAll(/#(\d+)#/g)].map(match => Number(match[1]));
}

test('large replay chunks preserve order, UTF-8, roles and escaping in bounded sequential bursts', async t => {
  const replies: { root: string; text: string; uuid: string }[] = [];
  let inFlight = 0;
  const { topics, messages } = fixture(t, 12, async (root, text, uuid) => {
    assert.equal(++inFlight, 1, 'a topic never sends replay chunks concurrently');
    await Promise.resolve();
    replies.push({ root, text, uuid });
    inFlight--;
  });

  await topics.open(id);
  await Promise.all([topics.flush(time), topics.flush(time)]);
  assert.equal(replies.length, 4);
  assert.deepEqual(replies.flatMap(reply => sequence(reply.text)), [1, 2, 3, 4, 5, 6, 7, 8]);
  await topics.flush(time + 1000);
  assert.equal(replies.length, 6);
  assert.ok(replies.every(reply => reply.root === root));
  assert.equal(new Set(replies.map(reply => reply.uuid)).size, replies.length);
  for (const reply of replies) {
    const content = JSON.stringify({ text: reply.text });
    assert.ok(Buffer.byteLength(JSON.stringify({ content })) <= 90 * 1024);
    assert.ok(reply.text.isWellFormed());
  }
  assert.equal(replies.map(reply => reply.text).join('\n\n'), messages.map(message => {
    const label = message.role === 'user' ? '用户' : '助手';
    const preview = message.text.slice(0, 11_999).replaceAll('<', '＜').replaceAll('>', '＞');
    return `[最近对话 · ${label}]\n${preview}`;
  }).join('\n\n'));
});

test('replay stops at a failed chunk and resumes in order with the same reply after restart', async t => {
  const attempts: string[][] = [];
  const replay = fixture(t, 4, async (root, text, uuid) => {
    attempts.push([root, text, uuid]);
    if (attempts.length === 1) throw new Error('lost reply response');
  });
  await replay.topics.open(id);
  await replay.topics.flush(time);
  assert.deepEqual(attempts.flatMap(([, text]) => sequence(text)), [1, 2]);
  const restarted = replay.restart();
  await restarted.flush(time + 999);
  assert.equal(attempts.length, 1);
  await restarted.flush(time + 1000);
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.deepEqual(sequence(attempts[2][1]), [3, 4]);
  assert.notEqual(attempts[2][2], attempts[1][2]);
});

test('queued replay rechecks the full text and role against replaced history before retry', async t => {
  for (const changed of ['role', 'unshown suffix', 'hidden'] as const) {
    await t.test(changed, async t => {
      const attempts: string[] = [];
      const replay = fixture(t, 4, async (_root, text) => {
        attempts.push(text);
        if (attempts.length === 1) throw new Error('lost reply response');
      });
      await replay.topics.open(id);
      await replay.topics.flush(time);
      const [first, second, ...rest] = replay.messages;
      const displaced = changed === 'role' ? message(2, 'user') : {
        ...second, text: changed === 'hidden' ? '<system-reminder>private</system-reminder>' : `${second.text} replaced`,
      };
      replay.db.replaceMessages(id, [first, displaced, ...rest]);
      const restarted = replay.restart();
      await restarted.flush(time + 1000);
      assert.deepEqual(attempts.map(sequence), [[1, 2], [3, 4]]);
    });
  }
});

test('a pause and reopen during an in-flight replay prevents the old flush from draining the new epoch', async t => {
  const attempts: number[][] = [];
  const replay = fixture(t, 4, async (_root, text) => {
    attempts.push(sequence(text));
    if (attempts.length === 1) {
      replay.topics.setMode(id, 'paused');
      await replay.topics.open(id);
    }
  });
  await replay.topics.open(id);
  await replay.topics.flush(time);
  assert.deepEqual(attempts, [[1, 2]]);
  await replay.topics.flush(time + 1000);
  assert.deepEqual(attempts, [[1, 2], [1, 2], [3, 4]]);
});

function smallMessage(seq: number, role: 'user' | 'assistant' = seq % 2 ? 'user' : 'assistant'): SessionMessage {
  return { ...message(seq, role), text: `#${seq}#` };
}

function page(messages: SessionMessage[], fields: Partial<HubHistoryPage> = {}): HubHistoryPage {
  return { generation: 'fixture-generation', messages, throughSeq: messages.at(-1)?.seq ?? 0,
    hasMore: false, offline: false, ...fields };
}

test('device replay is ordered ahead of overlapping live replies, with sources pinned only until delivery', async t => {
  const response = Promise.withResolvers<HubHistoryPage>();
  const requested = Promise.withResolvers<void>();
  const replies: string[] = [];
  const watches: [string, boolean][] = [];
  const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
    watchTopic(sessionId, active) { watches.push([sessionId, active]); },
    trimHistory(sessionId) { f.db.trimHistory(sessionId); },
    readHistory(sessionId) {
      assert.equal(sessionId, id);
      assert.equal(f.db.db.inTransaction, false);
      assert.deepEqual(watches, [[id, true]]);
      requested.resolve();
      return response.promise;
    },
  });
  const opening = f.topics.open(id);
  await requested.promise;
  await f.topics.flush(time);
  assert.equal(f.topics.info(id).rootMessageId, root, 'history fetch does not hold the root transaction');

  const archive = [smallMessage(1), smallMessage(2)];
  const live = Array.from({ length: 8 }, (_, index) => smallMessage(index + 3));
  f.db.cacheDialogue(live);
  f.topics.observe({ id, cause: 'update', progress: [live.at(-1)!] });
  await f.topics.flush(time + 1);
  assert.deepEqual(replies, [], 'the newer answer waits for history already requested');

  response.resolve(page([...archive, live.at(-1)!]));
  await opening;
  assert.deepEqual(f.db.readMessages(id).map(m => m.seq), [1, 2, ...live.map(m => m.seq)], 'queued replay pins nonrecent sources');
  await f.topics.flush(time + 2);
  assert.deepEqual(replies.map(sequence), [[1, 2]]);
  assert.deepEqual(f.db.readMessages(id).map(m => m.seq), live.map(m => m.seq), 'only recent rows remain after replay');
  await f.topics.flush(time + 3);
  assert.deepEqual(replies.map(sequence), [[1, 2], [10]], 'the overlapping answer appears only as live output');
});

test('a delayed replay interleaves history with multiple live answers and suppresses reverse overlap', async t => {
  const response = Promise.withResolvers<HubHistoryPage>();
  const requested = Promise.withResolvers<void>();
  const replies: string[] = [];
  const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
    async readHistory() { requested.resolve(); return response.promise; },
  });
  const messages = Array.from({ length: 6 }, (_, index) => smallMessage(index + 1));
  const opening = f.topics.open(id);
  await requested.promise;
  for (const answer of [messages[1], messages[3]]) {
    f.db.cacheDialogue([answer]);
    f.db.advanceSessionCursor(id, answer.seq, time);
    f.topics.observe({ id, cause: 'update', progress: [answer] });
    await f.topics.flush(time);
  }
  assert.deepEqual(replies, []);
  response.resolve(page(messages));
  await opening;
  f.db.advanceSessionCursor(id, 6, time);
  f.topics.observe({ id, cause: 'update', progress: [messages[5]] });

  for (let tick = 1; tick <= 6; tick++) await f.topics.flush(time + tick);
  assert.deepEqual(replies.map(sequence), [[1], [2], [3], [4], [5, 6]]);
  assert.match(replies[0], /^\[最近对话 · 用户\]/);
  assert.equal(replies[1], '#2#');
  assert.match(replies[2], /^\[最近对话 · 用户\]/);
  assert.equal(replies[3], '#4#');
});

test('large delayed replay chunks do not cross fresh live answer positions', async t => {
  const response = Promise.withResolvers<HubHistoryPage>();
  const requested = Promise.withResolvers<void>();
  const replies: string[] = [];
  const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
    async readHistory() { requested.resolve(); return response.promise; },
  });
  const messages = Array.from({ length: 11 }, (_, index) =>
    [5, 10].includes(index + 1) ? smallMessage(index + 1, 'assistant') : message(index + 1));
  const opening = f.topics.open(id);
  await requested.promise;
  const live = [messages[4], messages[9]];
  f.db.cacheDialogue(live);
  f.db.advanceSessionCursor(id, 10, time);
  f.topics.observe({ id, cause: 'update', progress: live });
  response.resolve(page(messages));
  await opening;

  for (let tick = 0; tick <= 6; tick++) await f.topics.flush(time + tick);
  assert.deepEqual(replies.map(sequence), [[1, 2], [3, 4], [5], [6, 7], [8, 9], [10], [11]]);
  for (const reply of replies) {
    const content = JSON.stringify({ text: reply });
    assert.ok(Buffer.byteLength(JSON.stringify({ content })) <= 90 * 1024);
  }
});

test('an attempted live retry retains its original place and UUID ahead of a delayed replay', async t => {
  const response = Promise.withResolvers<HubHistoryPage>();
  const requested = Promise.withResolvers<void>();
  const replies: { text: string; uuid: string }[] = [];
  const f = fixture(t, 0, async (_root, text, uuid) => {
    replies.push({ text, uuid });
    if (replies.length === 1) throw new Error('lost reply response');
  }, {
    async readHistory() { requested.resolve(); return response.promise; },
  });
  const messages = Array.from({ length: 4 }, (_, index) => smallMessage(index + 1));
  const prior = messages[1], fresh = messages[3];
  f.topics.setMode(id, 'active');
  f.db.cacheDialogue([prior]);
  f.db.advanceSessionCursor(id, 2, time);
  f.topics.observe({ id, cause: 'update', progress: [prior] });
  await f.topics.flush(time);
  assert.deepEqual(replies.map(({ text }) => sequence(text)), [[2]]);

  const opening = f.topics.open(id);
  await requested.promise;
  f.db.cacheDialogue([fresh]);
  f.db.advanceSessionCursor(id, 4, time);
  f.topics.observe({ id, cause: 'update', progress: [fresh] });
  response.resolve(page(messages));
  await opening;

  await f.topics.flush(time + 999);
  assert.equal(replies.length, 1);
  for (let tick = 1000; tick <= 1003; tick++) await f.topics.flush(time + tick);
  assert.deepEqual(replies[0], replies[1]);
  assert.deepEqual(replies.map(({ text }) => sequence(text)), [[2], [2], [1, 3], [4]]);
});

test('legacy queued text suppresses device replay only when its full assistant source matches', async t => {
  for (const [change, typed] of [
    ['different answer', false], ['different suffix', false], ['unchanged', false], ['different suffix', true],
  ] as const) {
    await t.test(typed ? 'different suffix from typed DM /open' : change, async t => {
      const legacy = { ...smallMessage(2), text: change === 'different suffix' ? `#2#${'x'.repeat(12_000)}` : '#2# old' };
      const answer = change === 'unchanged' ? legacy : {
        ...legacy, text: change === 'different suffix' ? `${legacy.text} corrected` : '#2# corrected',
      };
      const attempts: { text: string; uuid: string }[] = [];
      const f = fixture(t, 0, async (_root, text, uuid) => {
        attempts.push({ text, uuid });
        if (attempts.length === 1) throw new Error('lost reply response');
      }, {
        async readHistory() {
          // Simulate Hub's real modern-page cache write over a pinned legacy row.
          f.db.cacheDialogue([answer]);
          return page([answer]);
        },
      });
      f.topics.setMode(id, 'active');
      f.db.appendMessages([legacy]);
      f.topics.observe({ id, cause: 'update', progress: [legacy] });
      await f.topics.flush(time);
      assert.equal(attempts.length, 1);
      f.db.retainLegacySources(id);
      f.db.upsertSession(f.db.getSession(id)!, { generation: 'fixture-generation', baseline: true });

      if (typed) {
        await f.dm.dispatch({ kind: 'text', eventId: 'message:om_open', chat, message: 'om_open', text: `/open ${id}`, related: false });
      } else await f.topics.open(id);
      await f.topics.flush(time + 999);
      await f.topics.flush(time + 1000);
      await f.topics.flush(time + 1001);
      assert.equal(attempts.length, 2);
      if (change === 'unchanged') {
        assert.deepEqual(attempts[1], attempts[0], 'unchanged legacy text keeps its original retry and UUID');
      } else {
        assert.equal(attempts[1].text, `[最近对话 · 助手]\n${answer.text.slice(0, 12_000)}`);
        assert.notEqual(attempts[1].uuid, attempts[0].uuid, 'corrected text is a distinct replay job');
      }
    });
  }
});

test('a late live poll does not repost replayed assistant text or replace a replay retry', async t => {
  for (const delivery of ['queued', 'sent', 'retrying'] as const) {
    await t.test(delivery, async t => {
      const answer = smallMessage(11, 'assistant');
      const replies: { text: string; uuid: string }[] = [];
      const f = fixture(t, 0, async (_root, text, uuid) => {
        replies.push({ text, uuid });
        if (delivery === 'retrying' && replies.length === 1) throw new Error('lost reply response');
      }, {
        async readHistory() { return page([answer]); },
      });
      f.db.upsertSession({ ...f.db.getSession(id)!, lastSeq: 10 }, { generation: 'fixture-generation', baseline: true });
      await f.topics.open(id);
      if (delivery !== 'queued') await f.topics.flush(time);

      f.db.advanceSessionCursor(id, 12, time);
      f.topics.observe({ id, cause: 'update', progress: [answer],
        results: [{ seq: 12, startSeq: 10, outcome: 'failure' }] });
      await f.topics.flush(time + 1000);
      await f.topics.flush(time + 1001);

      const history = '[最近对话 · 助手]\n#11#';
      if (delivery === 'retrying') assert.deepEqual(replies[0], replies[1], 'retry keeps its original replay UUID');
      assert.deepEqual(replies.map(reply => reply.text),
        delivery === 'retrying' ? [history, history, '执行失败'] : [history, '执行失败']);
      assert.deepEqual(f.db.db.prepare('SELECT preview,last_result_seq AS result FROM feishu_topics').get(),
        { preview: '#11#', result: 12 }, 'live progress and completion are still recorded');

      await f.topics.dispatch({ kind: 'action', eventId: 'manual-after-live', chat, root, action: 'replay' }, time + 1002);
      await f.topics.flush(time + 1002);
      assert.equal(replies.at(-1)?.text, history, 'an explicit later replay still posts the requested history');
    });
  }
});

test('a durable replay retry covers exact overlapping user and assistant appends after restart', async t => {
  const prompt = smallMessage(11, 'user');
  const answer = smallMessage(12, 'assistant');
  const attempts: { text: string; uuid: string }[] = [];
  const f = fixture(t, 0, async (_root, text, uuid) => {
    attempts.push({ text, uuid });
    if (attempts.length === 1) throw new Error('lost replay response');
  }, {
    async readHistory() { return page([prompt, answer]); },
  });
  f.db.upsertSession({ ...f.db.getSession(id)!, lastSeq: 10 }, { generation: 'fixture-generation', baseline: true });
  await f.topics.open(id);
  await f.topics.flush(time);
  const restarted = f.restart();

  const fresh = smallMessage(13, 'user');
  f.db.cacheDialogue([prompt, answer, fresh]);
  f.db.advanceSessionCursor(id, 13, time);
  restarted.observe({ id, cause: 'update', prompts: [prompt, fresh], progress: [answer] });
  await restarted.flush(time + 999);
  assert.equal(attempts.length, 1);
  await restarted.flush(time + 1_000);
  await restarted.flush(time + 1_001);
  await restarted.flush(time + 1_002);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.deepEqual(attempts.map(({ text }) => text), [
    '[最近对话 · 用户]\n#11#\n\n[最近对话 · 助手]\n#12#',
    '[最近对话 · 用户]\n#11#\n\n[最近对话 · 助手]\n#12#',
    '[用户]\n#13#',
  ]);
});

test('a delayed replay skips stale conflicts without losing valid live user and assistant jobs or neighboring history', async t => {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<HubHistoryPage>();
  const attempts: { text: string; uuid: string }[] = [];
  const f = fixture(t, 0, async (_root, text, uuid) => {
    attempts.push({ text, uuid });
    if (attempts.length === 1) throw new Error('lost live response');
  }, {
    async readHistory() { entered.resolve(); return response.promise; },
  });
  const first = { ...smallMessage(2, 'user'), text: '#2# attempted live prompt' };
  const second = { ...smallMessage(4, 'assistant'), text: '#4# live answer' };
  f.topics.setMode(id, 'active');
  f.db.cacheDialogue([first]);
  f.db.advanceSessionCursor(id, 2, time);
  f.topics.observe({ id, cause: 'update', prompts: [first] });
  await f.topics.flush(time);
  assert.equal(attempts.length, 1);

  const opening = f.topics.open(id);
  await entered.promise;
  f.db.cacheDialogue([second]);
  f.db.advanceSessionCursor(id, 4, time);
  f.topics.observe({ id, cause: 'update', progress: [second] });
  const stalePage = [smallMessage(1), { ...first, text: '#2# stale prompt' }, smallMessage(3),
    { ...second, text: '#4# stale answer' }, smallMessage(5)];
  f.db.cacheDialogue(stalePage); // Real Hub attempts this cache merge before returning the page.
  response.resolve(page(stalePage));
  await opening;

  await f.topics.flush(time + 999);
  assert.equal(attempts.length, 1);
  for (let tick = 1_000; tick < 1_004; tick++) await f.topics.flush(time + tick);
  assert.deepEqual(attempts[1], attempts[0], 'the queued live retry keeps its original UUID and place');
  assert.deepEqual(attempts.map(({ text }) => text), [
    `[用户]\n${first.text}`,
    `[用户]\n${first.text}`,
    '[最近对话 · 用户]\n#1#\n\n[最近对话 · 用户]\n#3#',
    second.text,
    '[最近对话 · 用户]\n#5#',
  ]);
});

test('a late live reply with the same sequence but different full text is not suppressed', async t => {
  const replayed = { ...smallMessage(11, 'assistant'), text: `#11#${'a'.repeat(12_000)}` };
  const replies: string[] = [];
  const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
    async readHistory() { return page([replayed]); },
  });
  f.db.upsertSession({ ...f.db.getSession(id)!, lastSeq: 10 }, { generation: 'fixture-generation', baseline: true });
  await f.topics.open(id);
  await f.topics.flush(time);

  const changed = { ...replayed, text: `${replayed.text} corrected outside the posted prefix` };
  f.db.replaceMessages(id, [changed]);
  f.topics.observe({ id, cause: 'update', progress: [changed] });
  await f.topics.flush(time + 1);
  assert.equal(replies.length, 2);
  assert.match(replies[0], /^\[最近对话/);
  assert.match(replies[1], /^#11#/);
});

test('pause, unbind and rewrite clear late live suppression', async t => {
  for (const invalidate of ['paused', 'unbound', 'rewrite'] as const) {
    await t.test(invalidate, async t => {
      const answer = smallMessage(11, 'assistant');
      const replies: string[] = [];
      const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
        async readHistory() { return page([answer]); },
      });
      f.db.upsertSession({ ...f.db.getSession(id)!, lastSeq: 10 }, { generation: 'fixture-generation', baseline: true });
      await f.topics.open(id);
      await f.topics.flush(time);
      if (invalidate === 'rewrite') {
        f.db.upsertSession({ ...f.db.getSession(id)!, lastSeq: 10 }, { generation: 'replacement', baseline: true });
        f.db.clearHistory(id);
        f.topics.observe({ id, cause: 'replacement', rewritten: true });
      } else {
        f.topics.setMode(id, invalidate);
        f.topics.setMode(id, 'active');
      }
      f.db.cacheDialogue([answer]);
      f.db.advanceSessionCursor(id, 11, time);
      f.topics.observe({ id, cause: 'update', progress: [answer] });
      await f.topics.flush(time + 1);
      assert.deepEqual(replies, ['[最近对话 · 助手]\n#11#', '#11#']);
    });
  }
});

test('slow device replay cannot publish after a pause or corrected history', async t => {
  for (const invalidate of ['pause', 'rewrite'] as const) {
    await t.test(invalidate, async t => {
      const response = Promise.withResolvers<HubHistoryPage>();
      const requested = Promise.withResolvers<void>();
      const replies: string[] = [];
      const watches: [string, boolean][] = [];
      const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
        watchTopic(sessionId, active) { watches.push([sessionId, active]); },
        async readHistory() { requested.resolve(); return response.promise; },
      });
      f.db.upsertSession(f.db.getSession(id)!, { generation: 'fixture-generation', baseline: true });
      const opening = f.topics.open(id);
      await requested.promise;
      if (invalidate === 'pause') {
        f.topics.setMode(id, 'paused');
        assert.deepEqual(watches, [[id, true], [id, false]]);
        f.topics.setMode(id, 'active');
      } else {
        f.db.upsertSession(f.db.getSession(id)!, { generation: 'replacement', baseline: true });
        f.db.clearHistory(id);
        f.topics.observe({ id, cause: 'replacement', rewritten: true });
      }
      response.resolve(page([smallMessage(1), smallMessage(2)]));
      await opening;
      await f.topics.flush(time);
      assert.deepEqual(replies, []);
      assert.deepEqual(f.db.readMessages(id), [], 'stale rows are not even cached by Feishu');
    });
  }
});

test('corrected history drops queued replay retries even when the new cache has identical text at the same sequence', async t => {
  const archive = [smallMessage(1), smallMessage(2)];
  const attempts: string[] = [];
  const f = fixture(t, 0, async (_root, text) => {
    attempts.push(text);
    throw new Error('lost reply response');
  }, {
    async readHistory() { return page(archive); },
  });
  await f.topics.open(id);
  await f.topics.flush(time);
  assert.deepEqual(attempts.map(sequence), [[1, 2]]);
  f.db.clearHistory(id);
  f.topics.observe({ id, cause: 'replacement', rewritten: true });
  f.db.cacheDialogue(archive);
  await f.topics.flush(time + 1000);
  assert.deepEqual(attempts.map(sequence), [[1, 2]]);
});

test('restart re-registers scoped active watches without reading history', async t => {
  const watches: [string, boolean][] = [];
  let reads = 0;
  const f = fixture(t, 0, async () => {}, {
    watchTopic(sessionId, active) { watches.push([sessionId, active]); },
    async readHistory() { reads++; return page([]); },
  });
  const session = f.db.getSession(id)!;
  const paused = 'device:paused', foreign = 'device:foreign';
  f.db.upsertSession({ ...session, id: paused, localId: 'paused' });
  f.db.upsertSession({ ...session, id: foreign, localId: 'foreign' });
  f.topics.setMode(id, 'active');
  f.topics.setMode(paused, 'active');
  f.topics.setMode(paused, 'paused');
  const other = new FeishuTopics(f.db, hub, {
    async createRoot() { return { root, chat }; }, async updateRoot() {}, async reply() {},
  }, { ...config, owner: 'ou_other' });
  other.setMode(foreign, 'active');
  watches.length = 0;
  const restarted = f.restart();
  assert.deepEqual(watches, [[id, true]]);
  assert.equal(reads, 0);
  restarted.setMode(id, 'unbound');
  assert.deepEqual(watches, [[id, true], [id, false]]);
});

test('offline replay labels cached history and reports when there is no cache', async t => {
  for (const cached of [true, false]) {
    await t.test(cached ? 'with cache' : 'without cache', async t => {
      const replies: string[] = [];
      const f = fixture(t, 0, async (_root, text) => { replies.push(text); }, {
        async readHistory() { return page(cached ? [smallMessage(1)] : [], { offline: true, cached }); },
      });
      await f.topics.open(id);
      await f.topics.flush(time);
      await f.topics.flush(time + 1);
      assert.match(replies[0], /设备离线/);
      if (cached) assert.deepEqual(replies.slice(1).map(sequence), [[1]]);
      else assert.deepEqual(replies, ['设备离线，暂无已缓存的公开对话。']);
    });
  }
});
