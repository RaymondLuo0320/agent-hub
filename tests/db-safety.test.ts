import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubDB } from '../server/src/db.ts';
import { ConnectorRouter, type Connector, type InboundMessage } from '../server/src/connector.ts';

function fixture(t: TestContext) {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  return db;
}
function session(db: HubDB, deviceId: string, localId: string, agent = 'dsh') {
  const id = `${deviceId}:${localId}`;
  db.upsertSession({ id, deviceId, localId, agent, title: localId, cwd: '', status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 0 });
  return id;
}
function message(sessionId: string, seq: number, text = `message ${seq}`) {
  return { sessionId, seq, time: seq + 1, kind: 'assistant', role: 'assistant', text };
}

test('existing paired devices retain identity and nickname across upgrades and restarts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nickname-'));
  const file = path.join(dir, 'hub.db');
  let db = new HubDB(file);
  t.after(() => {
    if (db.db.open) db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const device = { name: 'MacBook', platform: 'darwin', adapters: ['codex'] };
  const { deviceId, token } = db.exchangePairCode(db.createPairCode(), device)!;
  db.db.exec('ALTER TABLE devices DROP COLUMN nickname');
  db.db.close();
  db = new HubDB(file);
  assert.equal(db.listDevices()[0].name, 'MacBook');
  assert.equal(db.setDeviceNickname(deviceId, '我的 Mac'), true);
  db.db.close();
  db = new HubDB(file);
  assert.ok(db.verifyDeviceToken(deviceId, token));
  db.upsertDevice({ ...device, id: deviceId, name: 'NewHost' });
  assert.equal(db.listDevices()[0].name, '我的 Mac');
  assert.equal(db.listDevices()[0].reportedName, 'NewHost');
  db.setDeviceNickname(deviceId, null);
  assert.equal(db.listDevices()[0].name, 'NewHost');
  assert.equal(db.listDevices()[0].reportedName, undefined);
});

test('prune isolates devices and adapters, and removes stale content and bindings atomically', t => {
  const db = fixture(t);
  const keep = session(db, 'A', 'keep');
  const remove = session(db, 'A', 'shared');
  const otherDevice = session(db, 'B', 'shared');
  const otherAdapter = session(db, 'A', 'other', 'codex');
  for (const id of [keep, remove, otherDevice, otherAdapter]) {
    db.appendMessages([message(id, 1)]);
    db.setLink('test', id, id);
  }
  assert.equal(db.pruneSessions('A', 'dsh', new Set(['keep'])), 1);
  assert.equal(db.getSession(remove), null);
  assert.equal(db.getLink('test', remove), null);
  assert.deepEqual(db.readMessages(remove), []);
  assert.equal(db.appendMessages([message(remove, 2)]).inserted, 0);
  for (const id of [keep, otherDevice, otherAdapter]) {
    assert.ok(db.getSession(id));
    assert.equal(db.getLink('test', id), id);
    assert.equal(db.readMessages(id).length, 1);
  }
  assert.equal(db.pruneSessions('A', 'dsh', new Set()), 1);
  assert.equal(db.pruneSessions('A', 'dsh', new Set()), 0);
});

test('session pages break activity time ties by global id', t => {
  const db = fixture(t);
  const b = session(db, 'B', 'same');
  const z = session(db, 'A', 'z');
  const a = session(db, 'A', 'a');
  db.upsertSession({ ...db.getSession(b)!, updatedAt: 10 });
  assert.deepEqual(db.listSessions(2).map(s => s.id), [b, a]);
  assert.deepEqual(db.listSessions(2, 2).map(s => s.id), [z]);
  assert.deepEqual(db.listSessions(2, 3), []);
});

test('status replay preserves source activity time and metadata upsert refreshes cwd', t => {
  const db = fixture(t);
  const id = session(db, 'A', 'old');
  const original = db.getSession(id)!;
  db.setSessionStatus(id, 'running');
  db.setSessionStatus(id, 'running');
  assert.equal(db.getSession(id)?.status, 'running');
  assert.equal(db.getSession(id)?.updatedAt, original.updatedAt);
  db.upsertSession({ ...original, cwd: 'example/workspace', updatedAt: 42 });
  db.setSessionStatus(id, 'idle');
  assert.equal(db.getSession(id)?.cwd, 'example/workspace');
  assert.equal(db.getSession(id)?.updatedAt, 42);
});

test('overlapping batches return actual inserts and advance each cursor independently', t => {
  const db = fixture(t);
  const a = session(db, 'A', 'same');
  const b = session(db, 'B', 'same');
  const first = message(a, 1);
  db.appendMessages([first]);
  const addA = message(a, 3);
  const addB = message(b, 7);
  const mixed = [message(a, 1, 'conflicting replay'), addB, addA, addA];
  assert.deepEqual(db.appendMessages(mixed).insertedMessages, [addB, addA]);
  assert.equal(db.getSession(a)?.lastSeq, 3);
  assert.equal(db.getSession(b)?.lastSeq, 7);
  assert.deepEqual(db.appendMessages(mixed).insertedMessages, []);
  assert.deepEqual(db.readMessages(a), [first, addA]);
  assert.equal(db.getSession(a)?.updatedAt, addA.time);
  assert.equal(db.getSession(b)?.updatedAt, addB.time);
});

test('public rows, including legacy pages, omit raw, injected, reasoning and tool content', t => {
  const db = fixture(t);
  const id = session(db, 'A', 'history');
  const fresh = { ...message(id, 1), data: { private: 'RAW_SECRET' } };
  assert.deepEqual(db.appendMessages([fresh]).insertedMessages, [message(id, 1)]);
  assert.equal((db.db.prepare('SELECT data FROM messages WHERE seq=1').get() as { data: null }).data, null);
  const legacy = db.db.prepare('INSERT INTO messages(session_id,seq,kind,role,text,data,time) VALUES(?,?,?,?,?,?,0)');
  for (const [i, [kind, role, text]] of [
    ['assistant', 'assistant', '💭 PRIVATE_REASONING'], ['user', 'user', '📥 PRIVATE_INBOX'],
    ['tool', 'tool', 'PRIVATE_ARGUMENTS'], ['status', 'system', 'PRIVATE_APPROVAL'],
    ['user', 'user', '<system-reminder>PRIVATE_CONTEXT</system-reminder>'],
  ].entries()) legacy.run(id, i + 2, kind, role, text, '{invalid legacy blob');
  const page = db.readMessages(id, 1, 3);
  assert.deepEqual(page.map(m => m.seq), []);
  const next = db.readMessages(id, 4, 3);
  assert.deepEqual(next.map(m => m.seq), []);
  assert.doesNotMatch(JSON.stringify([...page, ...next]), /PRIVATE|legacy blob|"data"/);
  assert.deepEqual(db.appendMessages([{ ...message(id, 7, 'PRIVATE_RESULT'), kind: 'tool', role: 'tool' }]).insertedMessages, []);
});

test('replacement rebuilds a corrected public timeline without stale private placeholders', t => {
  const db = fixture(t);
  const id = session(db, 'A', 'continued');
  db.appendMessages([message(id, 1, 'wrong order'), message(id, 3, '（私有事件已隐藏）')]);
  const corrected = [message(id, 2, 'first'), message(id, 5, 'second')];
  assert.deepEqual(db.replaceMessages(id, corrected).insertedMessages, corrected);
  assert.deepEqual(db.readMessages(id), corrected);
  assert.equal(db.getSession(id)?.lastSeq, 5);
  const long = Array.from({ length: 250 }, (_, i) => message(id, i + 1));
  assert.equal(db.replaceMessages(id, long).inserted, 250);
  assert.equal(db.readMessages(id, 0, 500).length, 250);
  assert.equal(db.getSession(id)?.lastSeq, 250);
});

test('bounded history keeps pending Feishu sources intact without rewriting rows or touching other sessions', t => {
  const db = fixture(t);
  const id = session(db, 'A', 'active');
  const untouched = session(db, 'A', 'legacy');
  db.db.exec(`CREATE TABLE feishu_topics(id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE feishu_posts(topic_id TEXT, seq INTEGER, content TEXT, kind TEXT);`);
  db.db.prepare('INSERT INTO feishu_topics VALUES (?, ?)').run('topic', id);
  const post = db.db.prepare('INSERT INTO feishu_posts VALUES (?, ?, ?, ?)');
  post.run('topic', 1, 'pending answer', 'text');
  post.run('topic', null, JSON.stringify({ sources: [{ seq: 2 }, { seq: 3 }] }), 'replay');
  post.run('topic', null, '{broken JSON', 'replay');
  const long = Array.from({ length: 32 }, (_, i) => message(id, i + 1));
  db.appendMessages([...long, message(untouched, 1), {
    ...message(id, 33, '\u5de5\u5177\u8c03\u7528'), kind: 'tool', role: 'tool',
  }]);
  db.cacheDialogue([message(id, 1, 'conflicting source'), message(id, 35)]);
  db.trimHistory(id);
  const cached = db.readMessages(id);
  assert.deepEqual(cached.slice(0, 3), long.slice(0, 3));
  assert.equal(cached.length, 27);
  assert.equal(cached[3].seq, 10);
  assert.equal(cached.at(-1)?.seq, 35);
  assert.equal(db.getSession(id)?.lastSeq, 33);
  assert.deepEqual(db.readMessages(untouched), [message(untouched, 1)]);
  db.db.exec('DELETE FROM feishu_posts');
  db.trimHistory(id);
  assert.deepEqual(db.readMessages(id), cached.slice(3));

  const turns = Array.from({ length: 16 }, (_, i) => i % 2 ? message(id, i + 36) : {
    ...message(id, i + 36), kind: 'user', role: 'user',
  });
  db.cacheDialogue(turns);
  db.trimHistory(id);
  assert.deepEqual(db.readMessages(id), turns.slice(-8));
});

test('device lookup disambiguates equal local IDs while preserving the first global ID', t => {
  const db = fixture(t);
  const legacy = session(db, 'A', 'shared');
  const other = session(db, 'B', 'shared', 'codex');
  const qualified = db.allocateNodeSession('A', 'shared', 'codex');
  assert.notEqual(qualified, legacy);
  db.upsertSession({ ...db.getSession(other)!, id: qualified, deviceId: 'A' });
  assert.equal(db.resolveNodeSession('A', 'shared'), undefined);
  assert.equal(db.resolveNodeSession('A', 'shared', 'codex'), qualified);
  assert.equal(db.resolveNodeSession('A', 'shared', 'dsh'), legacy);
  assert.equal(db.resolveNodeSession('B', 'shared', 'codex'), other);
  db.appendMessages([message(legacy, 1), message(qualified, 1)]);
  db.replaceMessages(qualified, [], 2);
  assert.equal(db.getSession(qualified)?.lastSeq, 2);
  assert.deepEqual(db.readMessages(qualified), []);
  assert.deepEqual(db.readMessages(legacy), [message(legacy, 1)]);
});

test('pair codes are consumed once and expired codes cannot enroll a device', t => {
  const db = fixture(t);
  const options = { name: 'fixture', platform: 'darwin', adapters: ['codex'] };
  const code = db.createPairCode();
  const paired = db.exchangePairCode(code, options);
  assert.ok(paired && db.verifyDeviceToken(paired.deviceId, paired.token));
  assert.equal(db.exchangePairCode(code, options), null);
  assert.equal(db.exchangePairCode(db.createPairCode(-1000), options), null);
});

test('default connector has no history hook or credential-only route, including pre-existing links', async t => {
  const db = fixture(t);
  const id = session(db, 'A', 'private');
  db.setLink('feishu', 'room', id);
  const hub = { async sendToSession(): Promise<'accepted'> { assert.fail('unexpected command'); } };
  const router = new ConnectorRouter(hub, db);
  const connector: Connector = { source: 'feishu', parseInbound: async () => null, sendText: async () => assert.fail('unexpected send') };
  assert.equal(router.register(connector), false);
  assert.equal(router.get('feishu'), undefined);
  assert.equal('onAssistantMessage' in hub, false);
  await router.handleInbound({ source: 'feishu', externalId: 'room', userId: 'user', text: 'sessions', kind: 'text' });
});

test('scoped fake connector awaits accepted/queued/error and denies unauthorized senders and card actions', async t => {
  const db = fixture(t);
  const id = session(db, 'A', 'private');
  const sent: string[] = [];
  const replies: string[] = [];
  const router = new ConnectorRouter({ async sendToSession(sid, text): Promise<'accepted'|'queued'> {
    assert.equal(sid, id);
    sent.push(text);
    if (text === 'fail') throw new Error('PRIVATE_DETAIL');
    return text === 'busy' ? 'queued' : 'accepted';
  } }, db);
  const inbound: InboundMessage = { source: 'wechat', externalId: 'room', userId: 'user', text: 'ready', kind: 'text' };
  router.register({ source: 'wechat', parseInbound: async () => null, sendText: async (to, text) => { assert.equal(to, 'room'); replies.push(text); } },
    async msg => msg.externalId === 'room' && msg.userId === 'user' ? id : null);
  await router.handleInbound({ ...inbound, externalId: 'other' });
  await router.handleInbound({ ...inbound, userId: 'other' });
  await router.handleInbound({ ...inbound, kind: 'card_action' });
  for (const text of ['ready', 'busy', 'fail']) await router.handleInbound({ ...inbound, text });
  assert.deepEqual(sent, ['ready', 'busy', 'fail']);
  assert.deepEqual(replies, ['设备已接受消息。', '设备已将消息排队。', '未能确认消息状态。']);
});
