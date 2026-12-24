import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchHistory, sendMessage, connectWs, wsRpc, createSession, fetchModelCatalog, subscribeSession, unsubscribeSession } from '../src/api.ts';
import { acceptsLiveState, mergeMessages, deliveryNotice, rewindReadMarks, sessionBadge, terminalStatus } from '../src/conversation.ts';
import { SessionHistory } from '../src/sessionHistory.ts';

import { fetchSessions } from '../src/api.ts';

test('session list drains all pages beyond the former 200-session default', async t => {
  const offsets = [];
  t.mock.method(globalThis, 'fetch', async path => {
    const q = new URL(path, 'https://fixture.invalid').searchParams;
    const offset = Number(q.get('offset'));
    assert.equal(q.get('limit'), '500');
    offsets.push(offset);
    return Response.json({ sessions: Array.from({ length: Math.min(500, 1007 - offset) }, (_, i) => ({ id: String(offset + i) })) });
  });
  const sessions = await fetchSessions();
  assert.deepEqual(offsets, [0, 500, 1000]);
  assert.equal(sessions.length, 1007);
  assert.equal(sessions.at(-1).id, '1006');
});

// All transports in this suite are in-memory fixtures.
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'fixture' } });
const message = (seq, id = 'A', text = String(seq)) => ({ sessionId: id, seq, text, time: seq, role: 'user', kind: 'user' });
const page = (seqs, patch = {}) => ({
  messages: seqs.map(seq => message(seq)), generation: 'fixture-gen', throughSeq: seqs.at(-1) ?? 0,
  hasMore: false, offline: false, ...patch,
});
const flush = () => new Promise(resolve => setImmediate(resolve));

function historyFixture(optimistic = [], echoes) {
  const sync = [];
  const requests = [];
  const changes = [];
  const history = new SessionHistory('A', optimistic, (view, change) => changes.push({ view, change }), {
    read: (id, before, signal) => {
      const request = Promise.withResolvers();
      requests.push({ ...request, id, before, signal });
      return request.promise;
    },
    subscribe: id => {
      const subscription = Promise.withResolvers();
      sync.push({ ...subscription, subscribe: id });
      return subscription.promise;
    },
    unsubscribe: id => { sync.push({ unsubscribe: id }); return Promise.resolve(); },
  }, echoes);
  return { history, sync, requests, changes };
}

test('history requests default to the recent page, then explicitly ask for an older page', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async path => {
    const q = new URL(path, 'https://fixture.invalid').searchParams;
    calls.push(Object.fromEntries(q));
    return Response.json(page([12, 20]));
  });
  await fetchHistory('host:agent:/I D');
  await fetchHistory('host:agent:/I D', 12);
  assert.deepEqual(calls, [{ id: 'host:agent:/I D' }, { id: 'host:agent:/I D', before: '12' }]);
});

test('subscription ack precedes latest read; a live echo survives the snapshot and older reads are manual', async () => {
  const optimistic = { ...message(-1, 'A', 'sent'), time: 18 };
  const { history, sync, requests, changes } = historyFixture([optimistic]);
  history.connect();
  assert.equal(sync[0].subscribe, 'A');
  assert.equal(requests.length, 0);
  sync[0].resolve();
  await flush();
  assert.equal(requests[0].before, undefined);
  history.receive([message(22, 'B'), message(20, 'A', 'sent'), message(31, 'A', 'live')]);
  requests[0].resolve(page([12, 20], { throughSeq: 25, hasMore: true, nextBeforeSeq: 12 }));
  await flush();
  assert.deepEqual(history.snapshot().messages.map(m => [m.seq, m.text]), [[12, '12'], [20, 'sent'], [31, 'live']]);
  assert.equal(requests.length, 1);
  const older = history.older();
  assert.equal(requests[1].before, 12);
  requests[1].resolve(page([2, 8], { throughSeq: 31 }));
  await older;
  assert.deepEqual(history.snapshot().messages.map(m => m.seq), [2, 8, 12, 20, 31]);
  assert.equal(history.snapshot().beforeSeq, undefined);
  assert.equal(changes.at(-1).change, 'older');
});

test('switching away unsubscribes, aborts and ignores a stale reply even from an abort-insensitive transport', async () => {
  const { history, sync, requests, changes } = historyFixture();
  history.connect();
  sync[0].resolve();
  await flush();
  const count = changes.length;
  history.close();
  assert.equal(sync[1].unsubscribe, 'A');
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve(page([52]));
  history.receive([message(53)]);
  await flush();
  assert.equal(changes.length, count);
  assert.deepEqual(history.snapshot().messages, []);
});

test('replace cancels an older page and reconnect resubscribes before refreshing an offline cache', async () => {
  const { history, sync, requests, changes } = historyFixture();
  history.connect();
  sync[0].resolve();
  await flush();
  requests[0].resolve(page([20], { hasMore: true, nextBeforeSeq: 20 }));
  await flush();
  const oldPage = history.older();
  history.receive([], true);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].before, undefined);
  assert.ok(changes.some(r => r.change === 'reset'));
  requests[1].resolve(page([10]));
  requests[2].resolve(page([2], { generation: 'new' }));
  await oldPage;
  await flush();
  assert.deepEqual(history.snapshot().messages.map(m => m.seq), [2]);

  history.disconnect();
  assert.equal(history.snapshot().status, 'disconnected');
  history.connect();
  assert.equal(sync[1].subscribe, 'A');
  assert.equal(requests.length, 3);
  sync[1].resolve();
  await flush();
  requests[3].resolve(page([2], { generation: 'new', offline: true, cached: true }));
  await flush();
  assert.equal(history.snapshot().offline, true);
  assert.equal(history.snapshot().cached, true);
  const refresh = history.refresh(); // The selected device comes online.
  requests[4].resolve(page([2, 5], { generation: 'new' }));
  await refresh;
  assert.equal(history.snapshot().offline, false);
  assert.deepEqual(history.snapshot().messages.map(m => m.seq), [2, 5]);
});

test('each new server echo replaces one optimistic copy, replay replaces none', () => {
  const p = { ...message(-1, 'A', 'same'), time: 5 };
  const echo = message(6, 'A', 'same');
  const merged = mergeMessages('A', [p, { ...p, seq: -2 }], [message(1, 'A', 'same'), echo, echo]);
  assert.deepEqual(merged.map(m => m.seq), [1, 6, -2]);
});

test('a live echo and overlapping snapshots acknowledge exactly one of two identical sends', async () => {
  const pending = [-1, -2].map(seq => ({ ...message(seq, 'A', 'same'), time: 1 }));
  const first = historyFixture(pending);
  first.history.connect();
  first.sync[0].resolve();
  await flush();
  const echo = message(3, 'A', 'same');
  first.history.receive([echo]);
  assert.deepEqual(first.history.snapshot().messages.map(m => m.seq), [3, -2]);
  first.requests[0].resolve(page([3], { messages: [echo] }));
  await flush();
  assert.deepEqual(first.history.snapshot().messages.map(m => m.seq), [3, -2]);
  const left = first.history.pending();
  first.history.close();

  const next = historyFixture(left.messages, left.echoes);
  next.history.connect();
  next.sync[0].resolve();
  await flush();
  next.requests[0].resolve(page([3], { messages: [echo] }));
  await flush();
  assert.deepEqual(next.history.snapshot().messages.map(m => m.seq), [3, -2]);
  next.history.receive([message(4, 'A', 'same')]);
  assert.deepEqual(next.history.snapshot().messages.map(m => m.seq), [3, 4]);
});

test('source cursor from an invisible terminal record survives a delayed recent page and resets on rewrite', async () => {
  const { history, sync, requests } = historyFixture();
  history.connect();
  sync[0].resolve();
  await flush();
  history.receive([], false, 12);
  assert.equal(history.snapshot().throughSeq, 12);
  assert.deepEqual(history.snapshot().messages, []);
  requests[0].resolve(page([9]));
  await flush();
  const before = history.snapshot();
  assert.equal(before.throughSeq, 12);
  history.receive([], false, 15);
  assert.equal(history.snapshot().throughSeq, 15);
  assert.equal(history.snapshot().messages, before.messages);
  const refresh = history.refresh();
  requests[1].resolve(page([2], { generation: 'new' }));
  await refresh;
  assert.equal(history.snapshot().throughSeq, 2);
});

test('inactive rewinds evict read marks without clearing active cursors ahead of metadata', () => {
  const marks = new Map([['A', 18], ['B', 14], ['C', 70], ['D', 7]]);
  const previous = new Map([['A', { lastSeq: 16 }], ['B', { lastSeq: 14 }]]);
  const next = rewindReadMarks(marks, previous, [
    { id: 'A', lastSeq: 17 }, { id: 'B', lastSeq: 3 }, { id: 'C', lastSeq: 5 }, { id: 'D', lastSeq: 7 },
  ], 'A');
  assert.deepEqual([...next], [['A', 18], ['D', 7]]);
  assert.equal(sessionBadge({ status: 'idle', lastSeq: 3 }, next.get('B') ?? 0).cls, 'unread');
});

test('live state is only relevant for the selected online device and terminal metadata clears it', () => {
  const session = { id: 'A', deviceId: 'fixture', status: 'idle', lastSeq: 2, outcome: 'success' };
  const devices = [{ id: 'fixture', online: true }];
  const live = { running: true, active: true, pendingInput: [] };
  assert.equal(acceptsLiveState('A', session, devices), true);
  assert.equal(acceptsLiveState('B', session, devices), false);
  assert.equal(acceptsLiveState('A', session, [{ ...devices[0], online: false }]), false);
  assert.equal(terminalStatus('running'), false);
  assert.equal(terminalStatus('waiting_input'), false);
  assert.equal(terminalStatus('idle'), true);
  assert.equal(sessionBadge(session, 2, terminalStatus(session.status) ? undefined : live).cls, 'success');
});

test('queued feedback survives ack, accepted and non-2xx are distinguishable', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, delivery: 'queued' }));
  const ack = await sendMessage('A', 'hello');
  const hint = { kind: 'queued', text: 'fixture hint' };
  assert.equal(deliveryNotice(ack.delivery, hint), hint);
  assert.equal(deliveryNotice(ack.delivery).kind, 'queued');
  assert.equal(deliveryNotice('accepted').kind, 'accepted');
  fetch.mock.mockImplementation(async () => Response.json({ error: 'offline' }, { status: 409 }));
  await assert.rejects(sendMessage('A', 'hello'), /409.*offline/);
});

test('turn outcome remains distinct from unread and live activity', () => {
  const base = { id: 'A', status: 'idle', lastSeq: 2 };
  assert.equal(sessionBadge({ ...base, outcome: 'success' }, 1).label, '已完成未读');
  assert.equal(sessionBadge({ ...base, outcome: 'success' }, 2).label, '执行完成');
  assert.equal(sessionBadge({ ...base, outcome: 'failure' }, 2).label, '执行失败');
  assert.equal(sessionBadge({ ...base, outcome: 'cancellation' }, 1).label, '执行已中断');
  assert.equal(sessionBadge({ ...base, outcome: 'unverifiable' }, 2).label, '空闲 · 上次结果未确认');
  assert.equal(sessionBadge({ ...base, outcome: 'success' }, 1, { active: true, running: true, pendingInput: [] }).label, '活跃中');
});

test('reconnect opens once, rejects abandoned RPCs and uses the selected device', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); }
    send(raw) { this.sent = JSON.parse(raw); }
    ack(result) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ payload: { for: this.sent.id, result } }) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); this.onclose(); }
  }
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'fixture.invalid' } });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  let opened = 0;
  let disconnected = 0;
  const events = [];
  const dispose = connectWs(e => events.push(e.name), () => opened++, () => disconnected++);
  sockets[0].onopen();
  const pending = wsRpc('example', {});
  sockets[0].close();
  await assert.rejects(pending, /断开/);
  assert.equal(disconnected, 1);
  t.mock.timers.tick(3000);
  assert.equal(sockets.length, 2);
  const ws = sockets[1];
  ws.onopen();
  sockets[0].onmessage({ data: '{"name":"old"}' });
  ws.onmessage({ data: '{"name":"live"}' });
  assert.deepEqual(events, ['live']);
  assert.equal(opened, 2);
  const creating = createSession('chosen', 'codex', 'cwd', 'prompt', 'codex-cli');
  assert.deepEqual(ws.sent.payload, { deviceId: 'chosen', agent: 'codex', cwd: 'cwd', prompt: 'prompt', group: 'codex-cli' });
  ws.ack({ localId: 'fixture' });
  await creating;
  const models = fetchModelCatalog('chosen', 'dsh');
  assert.deepEqual(ws.sent.payload, { deviceId: 'chosen', agent: 'dsh' });
  ws.ack({ catalog: {} });
  await models;
  const subscription = subscribeSession('chosen:dsh:A');
  assert.equal(ws.sent.name, 'session.subscribe');
  assert.deepEqual(ws.sent.payload, { sessionId: 'chosen:dsh:A' });
  ws.ack({});
  await subscription;
  const unsubscription = unsubscribeSession('chosen:dsh:A');
  assert.equal(ws.sent.name, 'session.unsubscribe');
  assert.deepEqual(ws.sent.payload, { sessionId: 'chosen:dsh:A' });
  ws.ack({});
  await unsubscription;
  dispose();
  t.mock.timers.tick(3000);
  assert.equal(sockets.length, 2);
});
