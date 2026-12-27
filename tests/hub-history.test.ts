import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { Hub, type SessionChange } from '../server/src/hub.ts';
import { envelope, type SessionMessage, type SessionMeta } from '../shared/types.ts';

type Frame = { id: string; name: string; payload: any };
const token = process.env.AGENTHUB_USER_TOKEN ?? 'dev-token';
const message = (sessionId: string, seq: number, role = 'assistant', text = `dialogue ${seq}`): SessionMessage =>
  ({ sessionId, seq, time: seq, kind: role, role, text });

async function fixture(t: TestContext) {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  const sockets: WebSocket[] = [];
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `ws://127.0.0.1:${addr.port}`;
  const pair = () => db.exchangePairCode(db.createPairCode(), { name: 'test', platform: 'fixture', adapters: ['codex', 'dsh'] })!;
  t.after(async () => {
    await Promise.all(sockets.map(async ws => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = once(ws, 'close');
      ws.terminate();
      await closed;
    }));
    await Promise.all([hub.wssNodes, hub.wssClients].map(wss => new Promise<void>(resolve => wss.close(() => resolve()))));
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  async function socket(url: string, ackWatch = false) {
    const ws = new WebSocket(base + url);
    const frames: Frame[] = [];
    sockets.push(ws);
    const send = (name: string, payload: unknown, type?: 'event' | 'command' | 'ack') => {
      const frame = envelope(name, payload, type);
      ws.send(JSON.stringify(frame));
      return frame.id;
    };
    ws.on('message', data => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      if (ackWatch && frame.name === 'session.watch') send('ack', { for: frame.id, ok: true }, 'ack');
    });
    await once(ws, 'open');
    const wait = async (match: (frame: Frame) => boolean): Promise<Frame> => {
      const index = frames.findIndex(match);
      if (index >= 0) return frames.splice(index, 1)[0];
      return new Promise<Frame>((resolve, reject) => {
        const check = () => {
          const index = frames.findIndex(match);
          if (index >= 0) {
            ws.off('message', check).off('close', closed);
            resolve(frames.splice(index, 1)[0]);
          }
        };
        const closed = () => { ws.off('message', check); reject(new Error('socket closed before expected frame')); };
        ws.on('message', check).once('close', closed);
      });
    };
    const barrier = async () => { const pong = once(ws, 'pong'); ws.ping(); await pong; };
    const reply = (forId: string, result: unknown) => send('ack', { for: forId, ok: true, result }, 'ack');
    const rpc = async (name: string, payload: unknown) => {
      const id = send(name, payload, 'command');
      return wait(frame => frame.payload.for === id);
    };
    return { ws, wait, frames, send, barrier, reply, rpc };
  }
  const attach = async ({ deviceId, token }: ReturnType<typeof pair>, ackWatch = true) => {
    const node = await socket(`/ws/node?deviceId=${deviceId}&token=${token}`, ackWatch);
    node.send('hello', { history: true, device: { name: 'node', platform: 'fixture', adapters: ['codex', 'dsh'] } });
    return node;
  };
  const attachClient = () => socket(`/ws/client?token=${encodeURIComponent(token)}`);
  const meta = (deviceId: string, lastSeq = 100, agent = 'codex', localId = 'local'): SessionMeta => ({
    id: `${deviceId}:${localId}`, deviceId, localId, agent, title: 'example', cwd: 'fixture',
    status: 'idle', createdAt: 1, updatedAt: 1, lastSeq,
  });
  const watch = async (node: Awaited<ReturnType<typeof attach>>, sessions: { agent: string; sessionId: string }[]) => {
    assert.deepEqual((await node.wait(frame => frame.name === 'session.watch')).payload, { sessions });
  };
  return { db, hub, pair, attach, attachClient, meta, watch };
}

test('Hub unions scoped watches, sends local IDs, and removes subscriptions on close and topic release', { timeout: 10000 }, async t => {
  const { db, hub, pair, attach, attachClient, meta, watch } = await fixture(t);
  const device = pair();
  const session = meta(device.deviceId);
  db.upsertSession(session, { generation: 'stable', baseline: true });
  const cached = message(session.id, 1);
  db.cacheDialogue([cached]);
  hub.watchTopic(session.id, true);
  const node = await attach(device);
  await watch(node, [{ agent: 'codex', sessionId: 'local' }]);
  // The same native session can simultaneously be open in two DMs and a group.
  hub.watchTopic(session.id, true, 'company');
  hub.watchTopic(session.id, true, 'group');
  hub.watchTopic(session.id, false, 'company');
  hub.watchTopic(session.id, false, 'group');
  await node.barrier();
  assert.equal(node.frames.filter(frame => frame.name === 'session.watch').length, 0);
  assert.deepEqual(db.readMessages(session.id), [cached]);
  const webA = await attachClient();
  const webB = await attachClient();
  assert.equal((await webA.rpc('session.subscribe', { sessionId: session.id })).name, 'ack');
  assert.equal((await webB.rpc('session.subscribe', { sessionId: session.id })).name, 'ack');
  hub.watchTopic(session.id, false);
  assert.equal((await webA.rpc('session.unsubscribe', { sessionId: session.id })).name, 'ack');
  await node.barrier();
  assert.equal(node.frames.filter(frame => frame.name === 'session.watch').length, 0);
  assert.deepEqual(db.readMessages(session.id), [cached]);
  webB.ws.close();
  await watch(node, []);
  assert.deepEqual(db.readMessages(session.id), []);

  assert.equal((await webA.rpc('session.subscribe', { sessionId: session.id })).name, 'ack');
  await watch(node, [{ agent: 'codex', sessionId: 'local' }]);
  db.cacheDialogue([cached]);
  assert.equal((await webA.rpc('session.unsubscribe', { sessionId: session.id })).name, 'ack');
  await watch(node, []);
  assert.deepEqual(db.readMessages(session.id), []);

  hub.watchTopic(session.id, true);
  await watch(node, [{ agent: 'codex', sessionId: 'local' }]);
  db.cacheDialogue([cached]);
  hub.watchTopic(session.id, false);
  await watch(node, []);
  assert.deepEqual(db.readMessages(session.id), []);

  hub.watchTopic(session.id, true);
  await watch(node, [{ agent: 'codex', sessionId: 'local' }]);
  node.send('session.prune', { agent: 'codex', keepLocalIds: [] });
  await watch(node, []);
  assert.equal(db.getSession(session.id), null);
});

test('a failed watch update is retried at the next heartbeat without disturbing the desired set', { timeout: 10000 }, async t => {
  const { db, hub, pair, attach, meta } = await fixture(t);
  const device = pair();
  const session = meta(device.deviceId);
  db.upsertSession(session);
  hub.watchTopic(session.id, true);
  const node = await attach(device, false);
  const initial = await node.wait(frame => frame.name === 'session.watch');
  node.send('error', { for: initial.id, error: 'transient test refusal' });
  await node.barrier();
  node.send('device.heartbeat', {});
  const retry = await node.wait(frame => frame.name === 'session.watch');
  assert.notEqual(retry.id, initial.id);
  assert.deepEqual(retry.payload, initial.payload);
  node.reply(retry.id, {});
  await node.barrier();
  node.send('device.heartbeat', {});
  await node.barrier();
  assert.equal(node.frames.filter(frame => frame.name === 'session.watch').length, 0);
});

test('startup sweep preserves restored topics, legacy rows, and outstanding post evidence', { timeout: 10000 }, async t => {
  const { db, hub, pair, meta } = await fixture(t);
  const { deviceId } = pair();
  const modern = { generation: 'stable', baseline: true };
  const restored = meta(deviceId, 30, 'codex', 'restored');
  const stranded = meta(deviceId, 30, 'codex', 'stranded');
  const legacy = meta(deviceId, 30, 'codex', 'legacy');
  for (const session of [restored, stranded, legacy]) {
    db.upsertSession(session, session === legacy ? undefined : modern);
    db.cacheDialogue([message(session.id, 1), message(session.id, 30)]);
  }
  db.db.exec(`CREATE TABLE feishu_topics(id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE feishu_posts(topic_id TEXT, seq INTEGER, content TEXT, kind TEXT);`);
  db.db.prepare('INSERT INTO feishu_topics VALUES (?, ?)').run('topic', stranded.id);
  db.db.prepare('INSERT INTO feishu_posts VALUES (?, ?, ?, ?)').run('topic', null,
    JSON.stringify({ sources: [{ seq: 1 }] }), 'replay');
  hub.watchTopic(restored.id, true);
  hub.sweepInactiveHistory();
  assert.deepEqual(db.readMessages(stranded.id), [message(stranded.id, 1)]);
  for (const session of [restored, legacy]) {
    assert.deepEqual(db.readMessages(session.id), [message(session.id, 1), message(session.id, 30)]);
  }
  db.db.exec('DELETE FROM feishu_posts');
  hub.trimHistory(stranded.id);
  assert.deepEqual(db.readMessages(stranded.id), []);
});

test('first modern baseline drops stale legacy cache, preserves pending evidence, and lets verified history supersede it', { timeout: 10000 }, async t => {
  const { db, hub, pair, attach, attachClient, meta, watch } = await fixture(t);
  const device = pair();
  const legacy = meta(device.deviceId, 4);
  const unrelated = meta(device.deviceId, 4, 'codex', 'unrelated');
  for (const s of [legacy, unrelated]) {
    db.upsertSession(s);
    db.appendMessages([
      message(s.id, 1, 'user', 'legacy pinned older source'),
      message(s.id, 2, 'assistant', 'legacy pinned wrong answer'),
      message(s.id, 4, 'assistant', 'legacy stale cache'),
    ]);
  }
  const untouched = db.readMessages(unrelated.id);
  db.db.exec(`CREATE TABLE feishu_topics(id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE feishu_posts(topic_id TEXT, seq INTEGER, content TEXT, kind TEXT);`);
  db.db.prepare('INSERT INTO feishu_topics VALUES (?, ?)').run('topic', legacy.id);
  db.db.prepare('INSERT INTO feishu_posts VALUES (?, ?, ?, ?)').run('topic', null,
    JSON.stringify({ sources: [{ seq: 1 }, { seq: 2 }] }), 'replay');
  hub.watchTopic(legacy.id, true);
  const node = await attach(device);
  await watch(node, [{ agent: 'codex', sessionId: legacy.localId }]);
  const web = await attachClient();
  await web.rpc('session.subscribe', { sessionId: legacy.id });
  node.send('session.upsert', { session: { ...legacy, lastSeq: 5 }, generation: 'modern', baseline: true });
  assert.deepEqual((await web.wait(frame => frame.name === 'session.append')).payload,
    { sessionId: legacy.id, messages: [], replace: true });
  assert.deepEqual(db.readMessages(legacy.id).map(row => row.seq), [1, 2]);
  assert.deepEqual(db.recentDialogue(legacy.id, 4, 24), []);
  assert.deepEqual(db.readMessages(unrelated.id), untouched);

  const read = web.rpc('session.read', { sessionId: legacy.id });
  const command = await node.wait(frame => frame.name === 'session.history');
  const corrected = [message(legacy.localId, 2, 'assistant', 'corrected pinned answer'),
    message(legacy.localId, 4, 'assistant', 'corrected cached answer')];
  node.reply(command.id, { messages: corrected, generation: 'modern', throughSeq: 5, hasMore: true });
  const verified = corrected.map(row => ({ ...row, sessionId: legacy.id }));
  assert.deepEqual((await read).payload.result.messages, verified);
  assert.equal(db.readMessages(legacy.id, 0, 1)[0].text, 'legacy pinned older source');
  assert.equal(db.readMessages(legacy.id, 1, 1)[0].text, 'corrected pinned answer');
  const disconnected = web.wait(frame => frame.name === 'device.list' && !frame.payload.devices[0].online);
  node.ws.close();
  await disconnected;
  assert.deepEqual((await hub.readHistory(legacy.id)).messages, verified);
});

test('a proven legacy-to-modern rewind drops Feishu posts and lets lower-sequence results publish', { timeout: 10000 }, async t => {
  const { db, hub, pair, attach, meta, watch } = await fixture(t);
  const device = pair();
  const session = meta(device.deviceId, 100);
  db.upsertSession(session);
  const replies: string[] = [];
  const resultCards: unknown[] = [];
  const topics = new FeishuTopics(db, hub, {
    async createRoot() { return { root: 'fixture-root', chat: 'fixture-chat' }; },
    async updateRoot() {},
    async reply(_root, text) { replies.push(text); },
    async replyCard(_root, card) { resultCards.push(card); },
  }, { appId: 'fixture-app', owner: 'fixture-owner' });
  hub.observeSessions(change => topics.observe(change));
  topics.setMode(session.id, 'active');
  const old = message(session.id, 99, 'assistant', 'old queued assistant reply');
  db.appendMessages([old]);
  topics.observe({ id: session.id, cause: 'update', progress: [old],
    results: [{ seq: 100, startSeq: 98, outcome: 'failure' }] });
  assert.equal((db.db.prepare('SELECT last_result_seq FROM feishu_topics').get() as { last_result_seq: number }).last_result_seq, 100);
  assert.equal(db.db.prepare('SELECT seq FROM feishu_posts WHERE seq=99').all().length, 1);

  const node = await attach(device);
  await watch(node, [{ agent: session.agent, sessionId: session.localId }]);
  node.send('session.upsert', { session: { ...session, lastSeq: 2 }, generation: 'modern', baseline: true });
  await node.barrier();
  assert.equal(db.getSession(session.id)?.lastSeq, 2);
  assert.deepEqual(db.readMessages(session.id), []);
  assert.deepEqual(db.db.prepare('SELECT last_result_seq FROM feishu_topics').get(), { last_result_seq: 2 });
  assert.deepEqual(db.db.prepare('SELECT kind FROM feishu_posts').all(), []);

  node.send('session.append', { generation: 'modern', sessionId: session.localId, agent: session.agent,
    messages: [], lastSeq: 4, results: [{ seq: 4, startSeq: 3, outcome: 'failure' }] });
  await node.barrier();
  assert.deepEqual(db.db.prepare('SELECT last_result_seq FROM feishu_topics').get(), { last_result_seq: 4 });
  await topics.flush();
  assert.deepEqual(replies, []);
  assert.equal(resultCards.length, 1);
  assert.ok(JSON.stringify(resultCards[0]).includes('\u6267\u884c\u5931\u8d25'));
});

test('result-only live updates carry a Web cursor without exposing result content or notifying unsubscribed clients', { timeout: 10000 }, async t => {
  const { attach, attachClient, pair, meta, watch } = await fixture(t);
  const device = pair();
  const session = meta(device.deviceId, 11);
  const node = await attach(device);
  await watch(node, []);
  node.send('session.upsert', { session, generation: 'one', baseline: true });
  await node.barrier();
  const watched = await attachClient();
  const unwatched = await attachClient();
  await watched.rpc('session.subscribe', { sessionId: session.id });
  await watch(node, [{ agent: 'codex', sessionId: session.localId }]);
  const event = { sessionId: session.localId, agent: session.agent, generation: 'one', messages: [], lastSeq: 12,
    results: [{ startSeq: 10, seq: 12, outcome: 'success' }] };
  node.send('session.append', event);
  assert.deepEqual((await watched.wait(frame => frame.name === 'session.append')).payload,
    { sessionId: session.id, messages: [], replace: false, throughSeq: 12 });
  node.send('session.append', event);
  await node.barrier();
  await Promise.all([watched.barrier(), unwatched.barrier()]);
  for (const socket of [watched, unwatched]) {
    assert.equal(socket.frames.filter(frame => frame.name === 'session.append').length, 0);
  }
});

test('Hub history pages are independent of live dedup, only latest watched dialogue is persisted, and rewrites invalidate stale reads', { timeout: 10000 }, async t => {
  const { db, hub, pair, attach, attachClient, meta, watch } = await fixture(t);
  const device = pair();
  const session = meta(device.deviceId);
  const node = await attach(device);
  await watch(node, []);
  const subscribed = await attachClient();
  const other = await attachClient();
  const seen: SessionChange[] = [];
  hub.observeSessions(change => seen.push(change));
  const baseline = (generation: string, lastSeq: number) => node.send('session.upsert', {
    session: { ...session, lastSeq }, generation, baseline: true,
  });
  const append = (generation: string, lastSeq: number, messages: SessionMessage[]) => node.send('session.append', {
    generation, sessionId: session.localId, agent: session.agent, lastSeq, messages,
  });
  baseline('first', 100);
  await node.barrier();
  assert.equal(db.getSession(session.id)?.lastSeq, 100);
  assert.equal(db.lastSeq(session.id), 0);
  append('first', 101, [message(session.localId, 101)]);
  await node.barrier();
  assert.equal(db.lastSeq(session.id), 0);
  assert.equal(seen.length, 0);
  assert.equal((await subscribed.rpc('session.subscribe', { sessionId: session.id })).name, 'ack');
  await watch(node, [{ agent: 'codex', sessionId: 'local' }]);
  const read = subscribed.rpc('session.read', { sessionId: session.id });
  const query = await node.wait(frame => frame.name === 'session.history');
  assert.deepEqual(query.payload, { agent: 'codex', sessionId: session.localId });
  node.reply(query.id, {
    messages: [message(session.localId, 91, 'user'), message(session.localId, 103)],
    generation: 'first', throughSeq: 103, hasMore: true, nextBeforeSeq: 91,
  });
  const firstPage = (await read).payload.result;
  assert.deepEqual(firstPage.messages.map((m: SessionMessage) => [m.sessionId, m.seq]), [[session.id, 91], [session.id, 103]]);
  assert.equal(firstPage.offline, false);
  assert.equal(seen.length, 0);
  assert.equal(db.getSession(session.id)?.lastSeq, 100);
  const older = subscribed.rpc('session.read', { sessionId: session.id, beforeSeq: 91, limit: 1 });
  const olderQuery = await node.wait(frame => frame.name === 'session.history');
  assert.deepEqual(olderQuery.payload, { agent: 'codex', sessionId: session.localId, beforeSeq: 91, limit: 1 });
  node.reply(olderQuery.id, { messages: [message(session.localId, 77)], generation: 'first', throughSeq: 103, hasMore: false });
  assert.equal((await older).payload.result.messages[0].seq, 77);
  assert.deepEqual(db.readMessages(session.id).map(row => row.seq), [91, 103]);

  const liveRows = [message(session.localId, 102, 'tool', '\u5de5\u5177\u8c03\u7528'), message(session.localId, 103)];
  append('first', 103, liveRows);
  const live = await subscribed.wait(frame => frame.name === 'session.append');
  assert.deepEqual(live.payload.messages.map((m: SessionMessage) => [m.sessionId, m.seq]), [[session.id, 102], [session.id, 103]]);
  assert.equal(live.payload.throughSeq, 103);
  assert.deepEqual(seen[0].progress?.map(row => row.seq), [103]);
  append('first', 103, liveRows);
  await node.barrier();
  await other.barrier();
  assert.equal(seen.length, 1);
  assert.equal(other.frames.filter(frame => frame.name === 'session.append').length, 0);
  assert.deepEqual(db.readMessages(session.id).map(row => row.seq), [91, 103]);
  assert.equal(db.getSession(session.id)?.lastSeq, 103);

  const stale = subscribed.rpc('session.read', { sessionId: session.id });
  const staleQuery = await node.wait(frame => frame.name === 'session.history');
  baseline('rewritten', 11);
  node.reply(staleQuery.id, { messages: [message(session.localId, 103)], generation: 'first', throughSeq: 103, hasMore: false });
  assert.deepEqual((await subscribed.wait(frame => frame.name === 'session.append')).payload,
    { sessionId: session.id, messages: [], replace: true });
  assert.equal((await stale).name, 'error');
  assert.equal(db.getSession(session.id)?.lastSeq, 11);
  assert.deepEqual(db.readMessages(session.id), []);
  assert.deepEqual(seen[1], { id: session.id, cause: 'replacement', rewritten: true, generationChanged: true });
  append('first', 104, [message(session.localId, 104)]);
  append('rewritten', 12, [message(session.localId, 12)]);
  await subscribed.wait(frame => frame.name === 'session.append');
  await other.barrier();
  assert.equal(other.frames.filter(frame => frame.name === 'session.append').length, 0);

  const topic = { root: 'om_fixture', chat: 'oc_fixture', thread: 'omt_fixture' };
  const topics = new FeishuTopics(db, hub, {
    async createRoot() { return topic; },
    async updateRoot() {},
    async reply() {},
    async uploadFile() { assert.fail('Unexpected file upload'); },
    async replyFile() { assert.fail('Unexpected file reply'); },
  }, { appId: 'fixture-app', owner: 'fixture-owner' });
  const unobserve = hub.observeSessions(change => topics.observe(change));
  t.after(unobserve);
  topics.setMode(session.id, 'active');
  await topics.flush();
  await topics.dispatch({ kind: 'text', eventId: 'fixture-export', ...topic, message: 'om_export',
    text: '/file pending.bin', related: true });
  const pendingFiles = db.db.prepare("SELECT content FROM feishu_posts WHERE kind='file'");
  assert.deepEqual(pendingFiles.all(), [{ content: 'pending.bin' }]);

  const disconnected = subscribed.wait(frame => frame.name === 'device.list' && !frame.payload.devices[0].online);
  node.ws.close();
  await disconnected;
  const offline = await hub.readHistory(session.id);
  assert.deepEqual(offline, { messages: [message(session.id, 12)], generation: 'rewritten', throughSeq: 12,
    hasMore: false, nextBeforeSeq: undefined, offline: true, cached: true });
  const next = await attach(device);
  await watch(next, [{ agent: 'codex', sessionId: session.localId }]);
  next.send('session.upsert', { session: { ...session, lastSeq: 16 }, generation: 'rewritten', baseline: true });
  assert.equal((await subscribed.wait(frame => frame.name === 'session.append')).payload.replace, true);
  assert.deepEqual(db.readMessages(session.id), [message(session.id, 12)]);
  assert.equal(seen.length, 3);
  assert.deepEqual(pendingFiles.all(), [{ content: 'pending.bin' }], 'Same-generation reconnect preserves queued file jobs');
});
