import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadPeers, PeerInbox } from '../agent/src/peer-inbox.ts';
import { HubDB } from '../server/src/db.ts';
import { Hub } from '../server/src/hub.ts';
import { openMailbox } from '../server/src/peer-mailbox.mjs';

const entry = fileURLToPath(new URL('../agent/src/index.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/peer-claude.mjs', import.meta.url));
const profile = { peerId: 'dev', project: 'Relay', agent: 'claude-code' as const, session: randomUUID(),
  addresses: ['192.0.2.17:8080'], description: 'API maintainer',
  cwd: '/local/work', model: 'claude-sonnet-5-5' };
const ask = { op: 'ask', from: 'prod', to: 'dev', caseId: 'compat', id: 'q', data: { text: 'B17?' } };

test('a partial card edit is distinct from removing all cards', t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'peer-edit-'));
  const file = join(home, 'peers.json');
  t.after(() => {
    fs.unlinkSync(file);
    fs.rmdirSync(home);
  });
  assert.deepEqual(loadPeers(home), []);
  fs.writeFileSync(file, '{"peers":[');
  assert.equal(loadPeers(home), undefined);
  fs.writeFileSync(file, '{"peers":[]}');
  assert.deepEqual(loadPeers(home), []);
});

test('one Node keeps separate mail slots for two owners with the same local name', t => {
  const inbox = new PeerInbox([{ ...profile, ownerId: 'alice' },
    { ...profile, peerId: 'bob/dev', ownerId: 'bob', session: randomUUID() }]);
  t.after(() => inbox.disconnect());
  assert.deepEqual(inbox.bindings().map(p => [p.peerId, p.ownerId]), [['alice/dev', 'alice'], ['bob/dev', 'bob']]);
  const sent: any[] = [];
  inbox.connect(message => sent.push(message.payload));
  assert.deepEqual(sent.map(p => p.peerId), ['alice/dev', 'bob/dev']);
  assert.notEqual(sent[0].requestId, sent[1].requestId);
});

test('a reconnect cannot reclaim a moved identity or reroute previously addressed mail', t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const mail = openMailbox(db.db);
  const original = { deviceId: 'one', agent: 'codex', nativeSessionId: 'first' };
  const replacement = { deviceId: 'two', agent: 'codex', nativeSessionId: 'second' };
  const attach = { op: 'attach', peer: { peerId: 'dev', endpoint: original } };
  mail({ op: 'register', peer: { peerId: 'prod' } });
  mail(attach);
  mail(ask);
  mail({ op: 'register', peer: { peerId: 'dev', endpoint: replacement } });
  assert.equal(mail(attach).status, 'moved');
  for (const endpoint of [original, replacement]) {
    assert.equal(mail({ op: 'take', from: 'dev', session: 'test', endpoint }).status, 'moved');
  }
  assert.equal(mail({ op: 'inbox', from: 'dev' }).messages.length, 1);
});

test('registering a second card while the first is answering keeps the same turn', async t => {
  const answer = Promise.withResolvers<void>();
  const inbox = new PeerInbox([profile], async job => {
    await answer.promise;
    return { turn: job.turn, caseId: 'compat', ref: 'q', answer: 'ok', todo: undefined };
  });
  t.after(() => inbox.disconnect());
  const sent: any[] = [];
  const connect = () => inbox.connect(message => sent.push(message.payload));
  connect();
  const pending = inbox.receive({ ...sent[0], result: { status: 'reserved', turn: 'first' } });
  inbox.update([{ ...profile, alias: 'New' }, { ...profile, peerId: 'qa', session: randomUUID() }]);
  connect();
  assert.deepEqual(sent.map(p => p.peerId), ['dev', 'qa']);
  answer.resolve();
  await pending;
  assert.equal(sent[2].finish.turn, 'first');
  assert.equal(sent[2].finish.answer, 'ok');
});

test('a live worker resends its claim and finished result, never a second model turn', async t => {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const mail = openMailbox(db.db);
  for (const peerId of ['prod', 'dev']) mail({ op: 'register', peer: { peerId } });
  mail(ask);
  let calls = 0;
  const inbox = new PeerInbox([profile], async job => {
    calls++;
    return { turn: job.turn, caseId: 'compat', ref: 'q', answer: 'Keep status', todo: 'B17' };
  });
  t.after(() => inbox.disconnect());
  assert.ok(!JSON.stringify(inbox.bindings()).includes(profile.cwd));
  const sent: any[] = [];
  const connect = () => inbox.connect(message => sent.push(message.payload));
  const identity = { from: 'dev', session: 'native' };
  connect();
  const claim = sent.at(-1).requestId;
  const first = mail({ op: 'take', ...identity, claim });
  assert.equal(mail({ op: 'take', ...identity, claim: randomUUID() }).status, 'pending');
  inbox.disconnect();
  connect();
  const repeated = mail({ op: 'take', ...identity, claim: sent.at(-1).requestId });
  assert.deepEqual(repeated, first);
  const delivery = { ...sent.at(-1), result: repeated };
  await Promise.all([inbox.receive(delivery), inbox.receive(delivery)]);
  const completed = sent.at(-1);
  assert.equal(mail({ op: 'finish', ...identity, ...completed.finish }).status, 'processed');
  inbox.disconnect();
  connect();
  assert.deepEqual(sent.at(-1), completed);
  assert.equal(mail({ op: 'finish', ...identity, ...sent.at(-1).finish }).status, 'stale');
  assert.equal(calls, 1);
  assert.equal(mail({ op: 'inbox', from: 'prod' }).messages.length, 1);
});

test('resident Nodes: offline delivery, automatic reply, takeover, separate pinned minutes', { timeout: 40000 }, async t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'ah-peer-nodes-'));
  const db = new HubDB(':memory:');
  const mail = openMailbox(db.db);
  const http = createServer();
  const hub = new Hub(db, http, mail);
  const stops: Array<() => Promise<void>> = [];
  t.after(async () => {
    const disconnected = Array.from(hub.nodes.values(), ({ ws }) => once(ws, 'close'));
    await Promise.all(stops.map(stop => stop()));
    await Promise.all(disconnected);
    await new Promise(resolve => http.close(resolve));
    db.db.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const start = (peerId: string) => {
    const cwd = join(home, peerId);
    fs.mkdirSync(cwd);
    const pair = db.exchangePairCode(db.createPairCode(), { name: peerId, platform: process.platform, adapters: ['claude-code'] })!;
    const session = randomUUID();
    fs.writeFileSync(join(cwd, 'node.json'), JSON.stringify({ ...pair, deviceName: peerId, hub: `ws://127.0.0.1:${address.port}` }));
    fs.writeFileSync(join(cwd, 'peers.json'), JSON.stringify({ peers: [{ ...profile, cwd, peerId, session }] }));
    const child = spawn(process.execPath, [entry], { cwd, windowsHide: true, stdio: 'ignore', env: {
      SystemRoot: process.env.SystemRoot, PATH: '', HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: cwd,
      AGENTHUB_NODE_CONFIG_DIR: cwd, AGENTHUB_ADAPTERS: 'claude-code', AGENTHUB_CLAUDE_BIN: fixture,
      TEST_SESSION: session, FEISHU_APP_SECRET: 'fixture',
    } });
    const closed = once(child, 'close');
    stops.push(async () => { child.kill(); await closed; });
    return pair.deviceId;
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 20000;
    while (!check()) {
      assert.ok(Date.now() < deadline, String(check));
      await delay(50);
    }
  };
  const peers = () => mail({ op: 'directory' }).directory;
  const received = (peerId: string) => fs.readFileSync(join(home, peerId, 'received.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const prod = start('prod');
  await until(() => peers().some(p => p.endpoint?.deviceId === prod));
  assert.equal(peers().find(p => p.peerId === 'prod').endpoint.ip, '127.0.0.1');
  assert.deepEqual(peers().find(p => p.peerId === 'prod').addresses, profile.addresses);
  assert.equal(peers().find(p => p.peerId === 'prod').description, profile.description);
  // Simulate a lost delivery after SQLite reserved the reply, before the worker saw it.
  const socket = hub.nodes.get(prod)!.ws;
  const send = socket.send.bind(socket);
  let dropped = false;
  t.mock.method(socket, 'send', (data: string) => {
    const msg = JSON.parse(data);
    if (msg.name === 'peer.result' && msg.payload.result.status === 'reserved') {
      dropped = true;
      socket.terminate();
    } else send(data);
  });
  mail({ op: 'register', peer: { peerId: 'dev', progress: 'retain me' } });
  assert.equal(mail(ask).status, 'queued');
  mail({ op: 'takeover', caseId: 'compat', id: 'manual' });
  const dev = start('dev');
  await until(() => peers().some(p => p.endpoint?.deviceId === dev));
  assert.equal(peers().find(p => p.peerId === 'dev').progress, 'retain me');
  assert.equal(hub.nodes.size, 2);
  assert.equal(mail({ op: 'inbox', from: 'dev' }).messages.length, 1);
  mail({ op: 'note', caseId: 'compat', from: '@human', id: 'note', data: { text: 'Retain two releases' } });
  mail({ op: 'release', caseId: 'compat', id: 'auto' });
  const history = () => mail({ op: 'history', caseId: 'compat' }).events;
  await until(() => history().filter(e => e.kind === 'ack').length === 2);
  assert.ok(dropped);
  assert.notEqual(hub.nodes.get(prod)?.ws, socket);
  assert.equal(history().find(e => e.kind === 'reply').text, 'Keep status');
  const shared = mail({ op: 'share', caseId: 'compat', from: 'prod', id: 'summary' });
  await until(() => history().filter(e => e.kind === 'ack').length === 4);
  for (const peerId of ['prod', 'dev']) {
    const calls = received(peerId);
    assert.deepEqual(calls.map(c => c.kind), [peerId === 'dev' ? 'ask' : 'reply', 'share']);
    assert.deepEqual(calls.map(c => c.notes), [['Retain two releases'], ['Retain two releases']]);
    assert.equal(calls[1].through, shared.event.through);
    assert.deepEqual(calls[1].mine, peerId === 'dev' ? ['Test B17'] : []);
    assert.deepEqual(mail({ op: 'inbox', from: peerId }).messages, []);
  }
});
