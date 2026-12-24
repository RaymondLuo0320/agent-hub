import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { Hub, type SessionChange } from '../server/src/hub.ts';
import { envelope, type Envelope, type SessionMessage } from '../shared/types.ts';

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const stamp = '2026-01-01T00:00:00Z';
const codex = (type: string, payload: unknown) => ({ type, payload, timestamp: stamp });
const cmsg = (role: 'user' | 'assistant', text: string) => codex('response_item', {
  type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
});
const cturn = (n: number, extra: unknown[] = []) => [
  codex('event_msg', { type: 'task_started', turn_id: `${n}` }),
  cmsg('user', `A prompt ${n}`),
  codex('response_item', { type: 'function_call_output', output: 'FIXTURE_RAW_TOOL' }),
  cmsg('assistant', `A answer ${n}`),
  ...extra,
  codex('event_msg', { type: 'task_complete', turn_id: `${n}` }),
];
const hidden = 'FIXTURE_PRIVATE_ASSISTANT';
const dsh = (type: string, data: unknown) => ({ type, data, time: 1 });
const dturn = (n: number) => [
  dsh('turn/start', { turn: n }),
  dsh('user/message', { role: 'user', content: `B prompt ${n}` }),
  dsh('assistant/message', { message: { content: [{ type: 'text', text: `B answer ${n}` }] } }),
  dsh('turn/end', { turn: n, reason: 'completed' }),
];
const texts = (rows: SessionMessage[]) => rows.map(row => row.text);

test('real Node and Hub read dialogue on demand, deliver watched increments, and release offline cache', { timeout: 15_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-e2e-history-'));
  const db = new HubDB(path.join(dir, 'fixture.db'));
  const http = createServer();
  const hub = new Hub(db, http);
  const clients: WebSocket[] = [];
  let stopNode: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopNode?.();
    for (const ws of [...clients, ...hub.wssNodes.clients, ...hub.wssClients.clients]) ws.terminate();
    await Promise.all([hub.wssNodes, hub.wssClients].map(wss => new Promise<void>(resolve => wss.close(() => resolve()))));
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const base = `ws://127.0.0.1:${address.port}`;
  const device = db.exchangePairCode(db.createPairCode(), { name: 'fixture', platform: 'fixture', adapters: ['codex', 'dsh'] })!;
  const config = path.join(dir, 'config');
  const codexHome = path.join(dir, 'codex');
  const dshRoot = path.join(dir, 'dsh');
  const localA = '00000000-0000-4000-8000-000000000001';
  const localB = 'dsh-history-fixture';
  const codexFile = path.join(codexHome, 'sessions', `rollout-2026-01-01T00-00-00-${localA}.jsonl`);
  const dshFile = path.join(dshRoot, 'project', localB, 'session.v4.jsonl');
  await Promise.all([
    fs.mkdir(config), fs.mkdir(path.dirname(codexFile), { recursive: true }), fs.mkdir(path.dirname(dshFile), { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(path.join(config, 'node.json'), JSON.stringify({ ...device, deviceName: 'fixture' })),
    fs.writeFile(path.join(codexHome, 'session_index.jsonl'), jsonl([{ id: localA, thread_name: 'Codex fixture' }])),
    fs.writeFile(codexFile, jsonl([
      codex('session_meta', { id: localA, originator: 'codex_exec', cwd: 'fixture' }),
      ...Array.from({ length: 6 }, (_, i) => cturn(i + 1)).flat(),
      ...Array.from({ length: 30 }, () => cmsg('assistant', `<think>${hidden}</think>`)),
    ])),
    fs.writeFile(dshFile, jsonl([{ type: 'session', version: 4, id: localB, cwd: 'fixture', createdAt: 1 },
      dsh('session/title', { title: 'DSH fixture' }), ...dturn(1)])),
  ]);

  const changes: SessionChange[] = [];
  hub.observeSessions(change => changes.push(change));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/src/index.ts', import.meta.url))], {
    cwd: dir,
    env: { PATH: '', SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome,
      DSH_SESSIONS_ROOT: dshRoot, CODEX_APP_TOOLS_PIPE_PATH: path.join(dir, 'nonexistent.sock'),
      AGENTHUB_NODE_CONFIG_DIR: config, AGENTHUB_HUB: base, AGENTHUB_POLL_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const ended = new Promise<void>(resolve => child.once('close', () => resolve()));
  let spawnError: Error | undefined;
  child.on('error', error => { spawnError = error; });
  stopNode = async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await ended; };

  async function waitFor<T>(label: string, read: () => T | undefined | null | false): Promise<T> {
    const until = Date.now() + 4_000;
    do {
      const result = read();
      if (result) return result as T;
      if (spawnError) throw spawnError;
      await delay(15);
    } while (Date.now() < until);
    assert.fail(`Timed out waiting for ${label}\n${output}`);
  }
  type Frame = Envelope<any>;
  async function browser() {
    const ws = new WebSocket(`${base}/ws/client?token=${encodeURIComponent(process.env.AGENTHUB_USER_TOKEN ?? 'dev-token')}`);
    clients.push(ws);
    const frames: Frame[] = [];
    ws.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(ws, 'open');
    async function rpc(name: string, payload: unknown) {
      const request = envelope(name, payload, 'command');
      ws.send(JSON.stringify(request));
      const reply = await waitFor(name, () => frames.find(frame => frame.payload.for === request.id));
      assert.equal(reply.type, 'ack', reply.payload.error);
      return reply.payload.result;
    }
    return { ws, rpc, frames };
  }

  const aid = await waitFor('Codex discovery', () => db.resolveNodeSession(device.deviceId, localA, 'codex'));
  const bid = await waitFor('DSH discovery', () => db.resolveNodeSession(device.deviceId, localB, 'dsh'));
  assert.equal(aid, `${device.deviceId}:${localA}`);
  assert.equal(bid, `${device.deviceId}:${localB}`);
  assert.equal(db.getSession(aid)?.title, 'Codex fixture');
  assert.equal(db.getSession(bid)?.title, 'DSH fixture');
  const rows = () => (db.db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;
  assert.equal(rows(), 0);
  const nodeFrames: Frame[] = [];
  hub.nodes.get(device.deviceId)!.ws.on('message', bytes => nodeFrames.push(JSON.parse(bytes.toString())));
  await fs.appendFile(dshFile, jsonl(dturn(2)));
  await waitFor('idle metadata update', () => db.getSession(bid)?.lastSeq === 9);
  assert.equal(rows(), 0);
  assert.ok(!nodeFrames.some(frame => frame.name === 'session.append'));
  assert.ok(changes.every(change => !change.progress?.length && !change.results?.length));

  const web = await browser();
  const unselected = await browser();
  await web.rpc('session.subscribe', { sessionId: aid });
  const recent = await web.rpc('session.read', { sessionId: aid });
  assert.equal(recent.offline, false);
  assert.equal(recent.hasMore, true);
  assert.equal(recent.throughSeq, 60);
  assert.deepEqual(texts(recent.messages), [3, 4, 5, 6].flatMap(n => [`A prompt ${n}`, `A answer ${n}`]));
  assert.ok(recent.messages.every((row: SessionMessage) => row.sessionId === aid));
  const older = await web.rpc('session.read', { sessionId: aid, beforeSeq: recent.nextBeforeSeq, limit: 2 });
  assert.deepEqual(texts(older.messages), ['A prompt 2', 'A answer 2']);
  const oldest = await web.rpc('session.read', { sessionId: aid, beforeSeq: older.nextBeforeSeq });
  assert.deepEqual(texts(oldest.messages), ['A prompt 1', 'A answer 1']);
  assert.equal(oldest.hasMore, false);
  assert.deepEqual(texts(db.readMessages(aid)), texts(recent.messages));
  assert.equal(rows(), 8);

  // Admit B while A has unread live events. B must not replay its idle turn.
  await fs.appendFile(codexFile, jsonl(cturn(7, [cmsg('assistant', `<think>${hidden}</think>`)])));
  await web.rpc('session.subscribe', { sessionId: bid });
  // The history command follows the watch update on the Node socket.
  const liveBHistory = await web.rpc('session.read', { sessionId: bid });
  assert.deepEqual(texts(liveBHistory.messages), ['B prompt 1', 'B answer 1', 'B prompt 2', 'B answer 2']);
  const liveA = web.frames.find(frame => frame.name === 'session.append' &&
    frame.payload.sessionId === aid && texts(frame.payload.messages).includes('A answer 7'));
  assert.ok(liveA, 'admitting B flushes pending live events for A as well');
  assert.deepEqual(texts(liveA.payload.messages.filter((row: SessionMessage) => row.role === 'assistant')), ['A answer 7']);
  assert.ok(!nodeFrames.some(frame => frame.name === 'session.append' && frame.payload.sessionId === localB));
  await fs.appendFile(dshFile, jsonl(dturn(3)));
  await waitFor('live B batch', () => web.frames.find(frame => frame.name === 'session.append' &&
    frame.payload.sessionId === bid && texts(frame.payload.messages).includes('B answer 3')));
  await web.rpc('session.unsubscribe', { sessionId: bid });
  assert.deepEqual(db.readMessages(bid), []);

  const many = Array.from({ length: 26 }, (_, i) => cmsg('assistant', `fragment ${i + 1}`));
  await fs.appendFile(codexFile, jsonl(cturn(8, many)));
  await waitFor('full live batch', () => web.frames.some(frame => frame.name === 'session.append' &&
    frame.payload.sessionId === aid && texts(frame.payload.messages).includes('fragment 26')));
  const cached = db.readMessages(aid);
  assert.equal(cached.length, 24);
  assert.equal(cached.at(-1)?.text, 'fragment 26');
  assert.equal(rows(), 24, 'tool and status markers are not persistent history');
  assert.ok(cached.every(row => row.kind === row.role && ['user', 'assistant'].includes(row.role)));
  assert.equal(web.frames.filter(frame => frame.name === 'session.append' && frame.payload.sessionId === aid &&
    texts(frame.payload.messages).includes('A answer 7')).length, 1);
  assert.equal(unselected.frames.filter(frame => frame.name === 'session.append').length, 0);
  assert.ok(!JSON.stringify(nodeFrames).includes(hidden));
  assert.ok(!JSON.stringify(nodeFrames).includes('FIXTURE_RAW_TOOL'));

  await stopNode();
  await waitFor('offline device', () => !hub.nodes.has(device.deviceId));
  const offline = await web.rpc('session.read', { sessionId: aid });
  assert.equal(offline.offline, true);
  assert.equal(offline.cached, true);
  assert.deepEqual(offline.messages, cached);
  web.ws.close();
  await waitFor('released offline cache', () => rows() === 0);
  const released = await unselected.rpc('session.read', { sessionId: aid });
  assert.equal(released.offline, true);
  assert.equal(released.cached, false);
  assert.deepEqual(released.messages, []);
  assert.equal(db.getSession(aid)?.title, 'Codex fixture');
});
