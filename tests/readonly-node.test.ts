import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HubDB } from '../server/src/db.ts';
import { Hub } from '../server/src/hub.ts';
import { envelope, type Envelope } from '../shared/types.ts';

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const stamp = '2026-01-01T00:00:00Z';
const claude = (role: 'user' | 'assistant', content: unknown) => ({
  type: role, message: { role, content }, cwd: '/fixture/claude', timestamp: stamp,
});
const texts = (rows: { text: string }[]) => rows.map(row => row.text);
const expectedAgents = ['dsh', 'claude-code', 'hermes'];
const entry = new URL('../agent/src/index.ts', import.meta.url);
const readOnly = { send: false, stop: false, model: false };

test('a selected Node pairs with the requested adapters and reads Claude Code and Hermes without writes', { timeout: 20_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-readonly-'));
  const config = path.join(dir, 'config');
  const dshRoot = path.join(dir, 'dsh');
  const claudeFile = path.join(dir, '.claude', 'projects', '-fixture-claude', 'claude-fixture.jsonl');
  const hermesFile = path.join(dir, '.hermes', 'state.db');
  const dshFile = path.join(dshRoot, 'project', 'dsh-fixture', 'session.v4.jsonl');
  const codexHome = path.join(dir, 'codex');
  const codexId = '00000000-0000-4000-8000-000000000002';
  const codexFile = path.join(codexHome, 'sessions', `rollout-2026-01-01T00-00-00-${codexId}.jsonl`);
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await Promise.all([claudeFile, hermesFile, dshFile, codexFile].map(file => fs.mkdir(path.dirname(file), { recursive: true })));
  await Promise.all([
    fs.writeFile(claudeFile, jsonl(claude('user', 'Claude prompt'), claude('assistant', 'Claude response'))),
    fs.writeFile(dshFile, jsonl({ type: 'session', version: 4, id: 'dsh-fixture', cwd: '/fixture/dsh', createdAt: 1 },
      { type: 'user/message', time: 2, data: { role: 'user', content: 'DSH prompt' } })),
    fs.writeFile(codexFile, jsonl({ type: 'session_meta', payload: { id: codexId, originator: 'codex_exec', cwd: '/fixture/codex' } })),
  ]);
  {
    const store = new DatabaseSync(hermesFile);
    try {
      store.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, title TEXT, started_at REAL,
          ended_at REAL, archived INTEGER, git_repo_root TEXT, model TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER);
        CREATE INDEX messages_session_id ON messages(session_id,id);
        INSERT INTO sessions VALUES ('hermes-fixture','cli','/fixture/hermes','Hermes fixture',100,101,0,NULL,'fixture');
        INSERT INTO messages VALUES (1,'hermes-fixture','user','Hermes prompt',100,1),
          (2,'hermes-fixture','assistant','Hermes response',101,1);
      `);
    } finally { store.close(); }
  }

  const db = new HubDB(path.join(dir, 'hub.db'));
  let paired: { deviceId: string; token: string } | null = null;
  let pairingAdapters: string[] = [];
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/pair/exchange') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { code, name, platform, adapters } = JSON.parse(Buffer.concat(chunks).toString());
    pairingAdapters = adapters;
    paired = db.exchangePairCode(code, { name, platform, adapters });
    res.writeHead(paired ? 200 : 400, { 'Content-Type': 'application/json' }).end(JSON.stringify(paired));
  });
  const hub = new Hub(db, http);
  const children = new Set<{ child: ReturnType<typeof spawn>; done: Promise<number | null> }>();
  stop = async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled([...children].map(({ done }) => done));
    for (const ws of hub.wssNodes.clients) ws.terminate();
    await Promise.all([hub.wssNodes, hub.wssClients].map(wss => new Promise<void>(resolve => wss.close(() => resolve()))));
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    db.db.close();
  };
  const listen = once(http, 'listening');
  http.listen(0, '127.0.0.1');
  await listen;
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const base = `ws://127.0.0.1:${address.port}`;
  const code = db.createPairCode();
  const env = { SystemRoot: process.env.SystemRoot, PATH: '', HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome,
    DSH_SESSIONS_ROOT: dshRoot, AGENTHUB_NODE_CONFIG_DIR: config, AGENTHUB_POLL_MS: '100',
    AGENTHUB_ADAPTERS: ' dsh , claude-code, hermes, claude-code ' };
  let output = '';
  const launch = (args: string[]) => {
    const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', chunk => { output += chunk; });
    child.stderr?.on('data', chunk => { output += chunk; });
    const proc = { child, done: once(child, 'close').then(([status]) => status as number | null) };
    children.add(proc);
    return proc;
  };
  const pair = launch(['--input-type=module', '--eval',
    `import {main} from ${JSON.stringify(entry.href)}; await main({hub:process.argv[1],code:process.argv[2],pairOnly:true});`,
    base, code]);
  assert.equal(await pair.done, 0, output);
  assert.deepEqual(pairingAdapters, expectedAgents);
  const deviceId = db.listDevices()[0]?.id;
  assert.ok(deviceId);
  assert.equal(hub.nodes.size, 0, 'pair only must not connect the Node');
  const running = launch([fileURLToPath(entry)]);
  async function until<T>(label: string, fn: () => T | false | null | undefined): Promise<T> {
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      const result = fn();
      if (result) return result as T;
      if (running.child.exitCode !== null) break;
      await delay(15);
    }
    assert.fail(`Timed out waiting for ${label}\n${output}`);
  }
  const claudeId = await until('Claude session', () => db.resolveNodeSession(deviceId, 'claude-fixture', 'claude-code'));
  const hermesId = await until('Hermes session', () => db.resolveNodeSession(deviceId, 'hermes-fixture', 'hermes'));
  await until('DSH session', () => db.resolveNodeSession(deviceId, 'dsh-fixture', 'dsh'));
  assert.deepEqual(db.listDevices()[0].adapters, expectedAgents);
  assert.equal(db.resolveNodeSession(deviceId, codexId, 'codex'), undefined);
  assert.deepEqual(db.getSession(claudeId)?.controls, readOnly);
  assert.deepEqual(db.getSession(hermesId)?.controls, readOnly);
  assert.deepEqual(db.readMessages(claudeId), []);
  assert.deepEqual(db.readMessages(hermesId), []);
  assert.deepEqual(texts((await hub.readHistory(claudeId)).messages), ['Claude prompt', 'Claude response']);
  assert.deepEqual(texts((await hub.readHistory(hermesId)).messages), ['Hermes prompt', 'Hermes response']);
  assert.deepEqual(db.readMessages(claudeId), [], 'an on-demand read without a watch must not cache dialogue');

  type Frame = Envelope<any>;
  const ws = hub.nodes.get(deviceId)!.ws;
  const frames: Frame[] = [];
  ws.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
  const originalSeq = db.getSession(claudeId)!.lastSeq;
  await fs.appendFile(claudeFile, jsonl(claude('user', 'While unwatched')));
  await until('unwatched metadata', () => db.getSession(claudeId)!.lastSeq > originalSeq);
  hub.watchTopic(claudeId, true);
  assert.deepEqual(texts((await hub.readHistory(claudeId)).messages), ['Claude prompt', 'Claude response', 'While unwatched']);
  await fs.appendFile(claudeFile, jsonl(claude('assistant', [{ type: 'thinking', thinking: 'PRIVATE' }]),
    claude('assistant', 'Watched only')));
  const append = await until('watched append', () => frames.find(f => f.name === 'session.append'));
  assert.deepEqual(texts(append.payload.messages), ['Watched only']);
  await until('Hub accepted read-only append', () => db.readMessages(claudeId).some(row => row.text === 'Watched only'));

  async function denied(command: string, payload: unknown, error: RegExp) {
    const request = envelope(command, payload, 'command');
    ws.send(JSON.stringify(request));
    const reply = await until(command, () => frames.find(f => f.payload.for === request.id));
    assert.equal(reply.type, 'error');
    assert.match(reply.payload.error, error);
  }
  for (const [agent, sessionId] of [['claude-code', 'claude-fixture'], ['hermes', 'hermes-fixture']]) {
    await denied('session.send', { agent, sessionId, text: 'Must not be submitted' }, /\u53ea\u8bfb/);
    await denied('session.cancel', { agent, sessionId }, /\u53ea\u8bfb/);
    await denied('session.create', { agent, cwd: '/fixture' }, /\u4e0d\u652f\u6301/);
  }
  await denied('session.create', { agent: 'codex', cwd: '/fixture' }, /\u4e0d\u652f\u6301/);
  assert.doesNotMatch(output, new RegExp(code));
});
