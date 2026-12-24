import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { feishuDispatcher, type FeishuConfig, type FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';
import { FEISHU_CHUNK_BYTES } from '../shared/feishu-export.ts';
import type { Envelope } from '../shared/types.ts';
import { assertAttachmentsNotStored, expectImportedFile } from './fixtures/feishu-loopback.ts';

const config: FeishuConfig = {
  appId: 'hermes_fixture', appSecret: 'fixture_secret', owner: 'ou_fixture', tenant: 'fixture_tenant',
};
const chat = 'oc_fixture_hermes';
const original = '20261220_100000_beef00';
const compressed = '20261220_100001_beef01';
const continuation = '20261220_100002_beef02';
const unexpected = '20261220_100003_beef03';
const otherBot = '20261220_100004_beef04';
const history = ['FIXTURE_HERMES_EXISTING_PROMPT', 'FIXTURE_HERMES_EXISTING_ANSWER'];
const goodInput = { key: 'file_v2_fixture_hermes_input', name: 'hermes attachment.bin',
  bytes: Buffer.concat([Buffer.alloc(FEISHU_CHUNK_BYTES, 0xe3), Buffer.from([0, 0xff, 0x25])]) };
const redirectedInput = { key: 'file_v2_fixture_hermes_redirect', name: 'hermes redirect.bin', bytes: Buffer.from([0, 0xe0, 0xdd, 0x2e]) };
const outputName = 'hermes result.bin';
const unverifiedName = 'hermes unverified.bin';
const outputBytes = Buffer.concat([Buffer.from([0xf2, 0, 0x13]), goodInput.bytes]);
const outgoingKey = 'file_v2_fixture_hermes_output';
const pollMs = 75;
const entry = fileURLToPath(new URL('../agent/src/index.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/hermes-loopback.mjs', import.meta.url));

type Topic = { root: string; thread: string; chat: string };
type Call = { id: string; cwd: string; prompt: string };
type Attachment = typeof goodInput;
type Finished = { sessionId: string; agent: string; generation: string; startSeq: number; seq: number; outcome: string; exportId?: string };

function outputDirectory(prompt: string, sessionDirectory: string) {
  const directory = prompt.split('\n').at(-1)?.split('\uff1a').at(-1);
  assert.ok(directory && path.isAbsolute(directory), 'The prompt provides an absolute export directory');
  assert.equal(path.dirname(directory), sessionDirectory, 'The export directory is scoped to the original session');
  return directory;
}

function messageEvent(id: string, input: string | Attachment, topic?: Topic, retried = false) {
  const message = typeof input === 'string'
    ? { message_type: 'text', content: { text: input } }
    : { message_type: 'file', content: { file_key: input.key, file_name: input.name } };
  return {
    schema: '2.0',
    header: { app_id: config.appId, tenant_key: config.tenant, event_type: 'im.message.receive_v1',
      event_id: `evt_${id}${retried ? '_retry' : ''}` },
    event: { sender: { sender_type: 'user', tenant_key: config.tenant, sender_id: { open_id: config.owner } },
      message: { chat_type: 'p2p', chat_id: chat, message_id: `om_${id}`, message_type: message.message_type,
        content: JSON.stringify(message.content), root_id: topic?.root, thread_id: topic?.thread } },
  };
}

function withState<T>(file: string, action: (db: DatabaseSync) => T, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly });
  try { return action(db); }
  finally { db.close(); }
}

test('Hermes Feishu continuation isolates redirects, recovers after interruption and exchanges files in the original topic', {
  timeout: 30_000,
}, async t => {
  t.mock.method(console, 'log', () => {});
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-hermes-loop-'));
  let child: ChildProcess | undefined;
  let stopped: Promise<void> | undefined;
  let stopHub: (() => Promise<void>) | undefined;
  let childLogs = '';
  const stopNode = async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
  };
  t.after(async () => {
    try {
      await stopNode();
      await stopHub?.();
    } finally { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }); }
  });

  const home = await fs.realpath(tmp);
  const profile = path.join(home, '.hermes');
  const cwd = path.join(home, 'fixture project');
  const nodeConfig = path.join(home, 'node-config');
  const exportRoot = path.join(nodeConfig, 'feishu-exports');
  const exportDir = path.join(exportRoot, 'hermes', original);
  await Promise.all([profile, cwd, exportRoot].map(dir => fs.mkdir(dir, { recursive: true })));
  const stateFile = path.join(profile, 'state.db');
  withState(stateFile, state => {
    state.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT, cwd TEXT, git_repo_root TEXT, title TEXT,
      started_at REAL, ended_at REAL, archived INTEGER, parent_session_id TEXT, end_reason TEXT, model_config TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER
    );
    CREATE INDEX messages_lookup ON messages (session_id, active, id);
    CREATE INDEX lineage_lookup ON sessions (parent_session_id);`);
    const time = Date.now() / 1000 - 60;
    const add = state.prepare(`INSERT INTO sessions
      (id, source, cwd, title, started_at, ended_at, archived, parent_session_id, end_reason)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`);
    const message = state.prepare(`INSERT INTO messages(session_id, role, content, timestamp, active) VALUES (?, ?, ?, ?, 1)`);
    add.run(original, 'cli', cwd, 'Original Hermes topic', time, time, null, null);
    add.run(compressed, 'cli', cwd, 'Compressed parent', time + 1, time + 1, null, 'compression');
    add.run(continuation, 'cli', cwd, 'Actual continuation', time + 2, time + 2, compressed, null);
    add.run(unexpected, 'cli', cwd, 'Unrelated session', time, time, null, null);
    add.run(otherBot, 'feishu', cwd, 'Other Hermes bot', time, time, null, null);
    message.run(original, 'user', history[0], time);
    message.run(original, 'assistant', history[1], time);
    for (const id of [compressed, continuation, unexpected, otherBot]) {
      message.run(id, 'assistant', `Existing answer for ${id}`, time);
    }
  }, false);
  const rows = (id: string) => withState(stateFile, db =>
    db.prepare('SELECT id,role,content,active FROM messages WHERE session_id=? ORDER BY id').all(id));
  const appendAssistant = (id: string, text: string) => withState(stateFile, state =>
    Number(state.prepare(`INSERT INTO messages(session_id, role, content, timestamp, active)
      VALUES (?, 'assistant', ?, ?, 1)`).run(id, text, Date.now() / 1000).lastInsertRowid), false);
  const getCalls = async (): Promise<Call[]> => {
    const body = await fs.readFile(path.join(home, 'hermes-calls.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return body.split('\n').filter(Boolean).map(line => JSON.parse(line));
  };

  const roots: Topic[] = [];
  const patches: { root: string; card: unknown }[] = [];
  const replies: { root: string; body: string }[] = [];
  const receipts: { root: string; card: unknown }[] = [];
  const downloads: { message: string; key: string; type: string }[] = [];
  const uploads: { name: string; bytes: Buffer }[] = [];
  const outgoingFiles: { root: string; key: string }[] = [];
  const transport: FeishuTransport = {
    async createRoot() {
      const n = roots.length + 1;
      const topic = { root: `om_hermes_root_${n}`, thread: `omt_hermes_topic_${n}`, chat };
      roots.push(topic);
      return topic;
    },
    async updateRoot(root, card) { patches.push({ root, card }); },
    async reply(root, body) { replies.push({ root, body }); },
    async replyCard(root, card) { receipts.push({ root, card }); },
    async *streamResource(message, { key, type }) {
      downloads.push({ message, key, type });
      const input = [goodInput, redirectedInput].find(item => item.key === key);
      assert.ok(input, 'Unexpected fixture resource');
      yield input.bytes.subarray(0, FEISHU_CHUNK_BYTES);
      if (input.bytes.length > FEISHU_CHUNK_BYTES) yield input.bytes.subarray(FEISHU_CHUNK_BYTES);
    },
    async uploadFilePath(name, file) {
      uploads.push({ name, bytes: await fs.readFile(file) });
      return outgoingKey;
    },
    async replyFile(root, key) { outgoingFiles.push({ root, key }); },
  };
  const db = new HubDB(':memory:');
  const http = createServer();
  const hub = new Hub(db, http);
  const topics = new FeishuTopics(db, hub, transport, config);
  const dm = new FeishuDM(db, hub, topics, transport, config);
  const unobserve = hub.observeSessions(change => topics.observe(change));
  stopHub = async () => {
    unobserve();
    const servers = [hub.wssNodes, hub.wssClients];
    for (const wss of servers) for (const socket of wss.clients) socket.terminate();
    await Promise.all(servers.map(wss => new Promise<void>(resolve => wss.close(() => resolve()))));
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    db.db.close();
  };
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const deviceName = 'Hermes Fixture';
  const paired = db.exchangePairCode(db.createPairCode(), { name: deviceName, platform: process.platform, adapters: ['hermes'] });
  assert.ok(paired);
  const startNode = () => {
    childLogs = '';
    child = spawn(process.execPath, [entry], {
      cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '', SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        AGENTHUB_NODE_CONFIG_DIR: nodeConfig, AGENTHUB_ADAPTERS: 'hermes', AGENTHUB_POLL_MS: String(pollMs),
        AGENTHUB_HERMES_BIN: fixture },
    });
    child.stdout!.on('data', bytes => { childLogs += bytes.toString(); });
    child.stderr!.on('data', bytes => { childLogs += bytes.toString(); });
    child.once('error', error => { childLogs += String(error); });
    stopped = new Promise(resolve => child!.once('close', () => resolve()));
  };
  await fs.writeFile(path.join(nodeConfig, 'node.json'),
    JSON.stringify({ ...paired, deviceName, hub: `ws://127.0.0.1:${address.port}` }));
  startNode();

  let task: Promise<void> | undefined;
  const dispatcher = feishuDispatcher(config, received => { task = dm.dispatch(received); });
  const receive = async (id: string, input: string | Attachment, topic?: Topic, retried?: boolean) => {
    task = undefined;
    await dispatcher.invoke(messageEvent(id, input, topic, retried), { needCheck: false });
    await task;
  };
  async function until<T>(label: string, get: () => T | undefined | false): Promise<T> {
    const deadline = Date.now() + 7_000;
    for (;;) {
      const result = get();
      if (result) return result;
      assert.ok(child?.pid && child.exitCode === null && child.signalCode === null, `Fixture Node stopped\n${childLogs}`);
      assert.ok(Date.now() < deadline, `Timed out waiting for ${label}\n${childLogs}`);
      await delay(20, undefined, { signal: t.signal });
    }
  }
  const resolve = (localId: string) => db.resolveNodeSession(paired.deviceId, localId, 'hermes');
  const open = async (key: string, id: string) => {
    await receive(key, `/open ${id}`);
    await topics.flush();
    const topic = roots.find(root => root.root === topics.info(id).rootMessageId);
    assert.ok(topic, `Missing topic for ${id}`);
    return topic;
  };
  const id = await until('the original CLI session to be writable', () => {
    const globalId = resolve(original);
    return globalId && db.getSession(globalId)?.controls?.send ? globalId : undefined;
  });
  const generation = db.historyGeneration(id);
  assert.ok(generation);
  const compressedId = await until('the compressed parent to be announced', () => resolve(compressed));
  const otherBotId = await until('the other-bot session to be announced', () => resolve(otherBot));
  assert.notEqual(db.getSession(compressedId)?.controls?.send, true);
  assert.notEqual(db.getSession(otherBotId)?.controls?.send, true);
  assert.equal(db.getSession(id)?.controls?.stop, false);
  assert.equal(db.getSession(id)?.controls?.model, false);
  assert.notEqual(db.getSession(id)?.controls?.create, true);
  await assert.rejects(hub.sendToSession(id, 'FIXTURE_HERMES_DO_NOT_SEND', 'web'), /\u53ea\u8bfb/);
  const topic = await open('open_original', id);
  assert.deepEqual(await getCalls(), [], 'Opening older dialogue does not start Hermes');
  assert.ok(replies.some(reply => reply.root === topic.root && reply.body.includes(history[1])));
  const expectedReplies = [...replies];
  const expectedCalls: Call[] = [];
  const expectedHistory = [...history];

  const restartNode = async (beforeStart?: () => Promise<void>) => {
    const oldNode = hub.nodes.get(paired.deviceId);
    await stopNode();
    await beforeStart?.();
    startNode();
    await until('same Node to reconnect and announce the original session', () => {
      const current = hub.nodes.get(paired.deviceId);
      return current && current !== oldNode && current.live.get(id)?.generation === generation ? current : undefined;
    });
  };
  const send = async (key: string, input: string | Attachment, outcome: 'success' | 'unverifiable', whileRunning?: () => Promise<void>) => {
    const node = hub.nodes.get(paired.deviceId);
    assert.ok(node);
    const before = db.getSession(id)!.lastSeq;
    const terminalFrames: Finished[] = [];
    const capture = (bytes: { toString(): string }) => {
      const frame = JSON.parse(bytes.toString()) as Envelope<Finished>;
      if (frame.name === 'session.hermesFinished' && frame.payload.sessionId === original) terminalFrames.push(frame.payload);
    };
    node.ws.on('message', capture);
    let prompt: string;
    try {
      await receive(key, input, topic);
      await receive(key, input, topic, true);
      await whileRunning?.();
      const result = await until(`Hermes ${outcome} completion`, () =>
        db.getSession(id)?.outcome === outcome && terminalFrames[0]);
      await topics.flush();
      await topics.flush();
      assert.deepEqual(terminalFrames, [result]);
      assert.equal(result.agent, 'hermes');
      assert.equal(result.generation, generation);
      assert.ok(result.startSeq > before);
      assert.ok(result.seq >= result.startSeq);
      if (typeof input === 'string') {
        prompt = input;
      } else {
        const call = (await getCalls())[expectedCalls.length];
        assert.ok(call, 'The attachment reached the CLI');
        prompt = call.prompt;
        const inbox = path.join(cwd, '.agenthub', 'inbox', 'hermes', original);
        assert.ok(prompt.includes(path.join(inbox, path.sep)), 'The prompt names the original session inbox');
        const directory = outputDirectory(prompt, exportDir);
        assert.equal(result.exportId, outcome === 'success' ? path.basename(directory) : undefined);
        await expectImportedFile(cwd, prompt, input.name, input.bytes);
      }
      if (outcome === 'success') {
        const persisted = rows(original);
        assert.ok(result.startSeq <= Number(persisted.find(row => row.role === 'user' && row.content === prompt)?.id));
        assert.equal(result.seq, Number(persisted.at(-1)?.id));
      }
    } finally { node.ws.off('message', capture); }
    expectedCalls.push({ id: original, cwd, prompt });
    assert.deepEqual(await getCalls(), expectedCalls);
    assert.equal(topics.info(id).rootMessageId, topic.root);
    return prompt;
  };

  const first = 'FIXTURE_HERMES_FIRST \u4f60\u597d';
  for (const [key, prompt] of [['first', first], ['second', 'FIXTURE_HERMES_SECOND']]) {
    await send(key, prompt, 'success');
    expectedReplies.push({ root: topic.root, body: `answer to ${prompt}` });
    expectedHistory.push(prompt, `answer to ${prompt}`);
    assert.deepEqual(replies, expectedReplies);
    assert.deepEqual(receipts, [], 'A normal reply must not be followed by a duplicate success card');
    assert.deepEqual((await hub.readHistory(id)).messages.map(row => row.text), expectedHistory);
    if (key === 'first') {
      await restartNode();
      await receive(key, prompt, topic, true);
      await topics.flush();
      assert.deepEqual(await getCalls(), expectedCalls, 'Redelivery after restart must not relaunch Hermes');
      assert.deepEqual(replies, expectedReplies, 'Restart must not replay an already delivered reply');
    }
  }

  const unexpectedId = await until('the alternate session to be announced', () => resolve(unexpected));
  const unexpectedTopic = await open('open_unexpected', unexpectedId);
  assert.notEqual(unexpectedTopic.root, topic.root);
  assert.ok(replies.some(reply => reply.root === unexpectedTopic.root && reply.body.includes(`Existing answer for ${unexpected}`)));
  const confirmedAlternate = await hub.readHistory(unexpectedId);
  const resubscribedId = await until('the third session to be announced', () => resolve(continuation));
  const resubscribedTopic = await open('open_resubscribed', resubscribedId);
  assert.ok(![topic.root, unexpectedTopic.root].includes(resubscribedTopic.root));
  const normalAfterResubscribe = 'FIXTURE_HERMES_AFTER_RESUBSCRIBE';
  let resubscribedSeq = 0;
  const originalRows = rows(original);
  const beforeRedirect = replies.length;
  const assertNoLeakedMessage = () => {
    const matches = Object.entries({ replies, patches, receipts }).flatMap(([channel, entries]) =>
      entries.flatMap(entry => {
        const token = JSON.stringify(entry).match(/FIXTURE_HERMES_(?:WRONG_ANSWER|PRIVATE_\w+|STDOUT_\w+|LATE_\w+|DURING_PAUSE)/)?.[0];
        return token ? [{ channel, root: entry.root, token }] : [];
      }));
    assert.deepEqual(matches, [], 'Unverified, internal, or unsubscribed text must not reach a topic');
  };
  const fetchFile = async (key: string, name: string, from: Topic, retried = false) => {
    await receive(key, `/file ${name}`, from, retried);
    await topics.flush();
    await topics.flush();
  };
  const redirectedPrompt = await send('runtime_redirect', redirectedInput, 'unverifiable', async () => {
    try {
      await until('the alternate transcript write before the receipt', () => existsSync(path.join(home, 'redirect-written')));
      assert.equal(rows(unexpected).at(-1)?.content, 'FIXTURE_HERMES_WRONG_ANSWER');
      const beforeReplay = replies.length;
      assert.equal((await topics.open(unexpectedId))?.rootMessageId, unexpectedTopic.root);
      await topics.flush();
      const replayed = replies.slice(beforeReplay).filter(reply => reply.root === unexpectedTopic.root);
      assert.ok(replayed.some(reply => reply.body.includes(`Existing answer for ${unexpected}`)),
        'Reopening while a turn is pending can still replay confirmed history');
      assertNoLeakedMessage();
      const pendingHistory = await hub.readHistory(unexpectedId);
      assert.deepEqual(pendingHistory.messages, confirmedAlternate.messages, 'Direct history must stop at the confirmed boundary');
      const pendingDelta = await hub.readHistory(unexpectedId, { fromSeq: confirmedAlternate.throughSeq });
      assert.deepEqual(pendingDelta.messages, [], 'Forward pagination must not reveal unconfirmed writes');
      // An acknowledged history RPC follows each watch change on the same Node connection.
      assert.equal(topics.setMode(resubscribedId, 'paused')?.state, 'paused');
      await hub.readHistory(id);
      appendAssistant(continuation, 'FIXTURE_HERMES_DURING_PAUSE');
      assert.equal(topics.setMode(resubscribedId, 'active')?.rootMessageId, resubscribedTopic.root);
      await hub.readHistory(id);
      resubscribedSeq = appendAssistant(continuation, normalAfterResubscribe);
      await delay(pollMs * 6, undefined, { signal: t.signal });
      assert.equal(db.getSession(id)?.status, 'running');
      const pendingExport = outputDirectory((await getCalls()).at(-1)!.prompt, exportDir);
      assert.ok(existsSync(path.join(pendingExport, unverifiedName)), 'A redirect can leave a file before its CLI receipt');
      await fetchFile('export_running', unverifiedName, topic);
      assert.deepEqual(uploads, [], 'Do not stage the file in Feishu while the Hermes turn is still running');
      await topics.flush();
      assert.ok(!replies.slice(beforeRedirect).some(reply => reply.root === resubscribedTopic.root),
        'A resubscribed Hermes topic must still wait until receipt verification');
      assertNoLeakedMessage();
    } finally { await fs.writeFile(path.join(home, 'redirect-receipt'), ''); }
  });
  assert.deepEqual(rows(original), originalRows);
  assert.equal(rows(unexpected).at(-1)?.content, 'FIXTURE_HERMES_WRONG_ANSWER');
  assert.match(JSON.stringify({ replies: replies.slice(beforeRedirect), receipts }), /\/recent/);
  assert.ok(receipts.every(receipt => receipt.root === topic.root));
  assert.ok(resubscribedSeq > 0);
  await fetchFile('export_redirected', unverifiedName, topic);
  await fetchFile('export_redirected_alternate', unverifiedName, unexpectedTopic);
  assert.deepEqual(uploads, [], 'A redirected artifact must not be uploaded');
  assert.deepEqual(outgoingFiles, []);
  await until('the third session to resume normal delivery', () =>
    (db.getSession(resubscribedId)?.lastSeq ?? 0) >= resubscribedSeq);
  await delay(pollMs * 3, undefined, { signal: t.signal });
  await topics.flush();
  await topics.flush();
  assert.deepEqual(replies.slice(beforeRedirect).filter(reply => reply.root === resubscribedTopic.root),
    [{ root: resubscribedTopic.root, body: normalAfterResubscribe }]);
  assertNoLeakedMessage();
  const alternateDelta = await hub.readHistory(unexpectedId, { fromSeq: confirmedAlternate.throughSeq });
  assert.deepEqual(alternateDelta.messages.map(row => row.text),
    [redirectedPrompt, 'FIXTURE_HERMES_WRONG_ANSWER'],
    'After the receipt settles, the actual session history is available on explicit request');

  const parentRows = rows(compressed);
  const tipRows = rows(continuation);
  const compressedTopic = await open('open_compressed', compressedId);
  await receive('known_redirect', 'FIXTURE_HERMES_DO_NOT_SEND', compressedTopic);
  await topics.flush();
  assert.deepEqual(await getCalls(), expectedCalls, 'Known compression redirect must not launch Hermes');
  assert.deepEqual(rows(compressed), parentRows);
  assert.deepEqual(rows(continuation), tipRows);
  assert.ok(replies.some(reply => reply.root === compressedTopic.root && /\u53ea\u8bfb/.test(reply.body)));

  const journal = path.join(nodeConfig, 'hermes-writers.json');
  await restartNode(() => fs.writeFile(
    journal, JSON.stringify({ deviceId: paired.deviceId, attempts: [{ id: original, generation }] }),
  ));
  assert.equal(db.getSession(id)?.outcome, 'unverifiable');
  assert.equal(topics.info(id).rootMessageId, topic.root);
  await fetchFile('export_interrupted', unverifiedName, topic);
  assert.deepEqual(uploads, [], 'An interrupted turn has not verified its artifact');
  assert.deepEqual(outgoingFiles, []);
  const lateSeq = withState(stateFile, state => {
    const time = Date.now() / 1000;
    return Number(state.prepare(`INSERT INTO messages(session_id, role, content, timestamp, active)
      VALUES (?, 'user', ?, ?, 1), (?, 'assistant', ?, ?, 1)`).run(
      original, 'FIXTURE_HERMES_LATE_PROMPT', time, original, 'FIXTURE_HERMES_LATE_ANSWER', time).lastInsertRowid);
  }, false);
  await until('Node to baseline the late interrupted write', () => (db.getSession(id)?.lastSeq ?? 0) >= lateSeq);
  await topics.flush();
  assertNoLeakedMessage();
  assert.deepEqual(await getCalls(), expectedCalls, 'Restart must not relaunch the interrupted turn');

  const beforeRecovery = { replies: replies.length, receipts: receipts.length };
  const recovery = 'FIXTURE_HERMES_RECOVERY';
  await send('recovery', recovery, 'success', async () => {
    try {
      await until('the recovery CLI to wait before writing', () => existsSync(path.join(home, 'recovery-ready')));
      assert.equal(db.getSession(id)?.status, 'running');
      assert.ok(!rows(original).some(row => row.content === recovery), 'The matching prompt must not be written yet');
      appendAssistant(original, 'FIXTURE_HERMES_LATE_AFTER_ACK');
    } finally { await fs.writeFile(path.join(home, 'recovery-write'), ''); }
  });
  assert.deepEqual(replies.slice(beforeRecovery.replies), [{ root: topic.root, body: `answer to ${recovery}` }]);
  assert.equal(receipts.length, beforeRecovery.receipts, 'The recovery reply must not have a duplicate card');
  assertNoLeakedMessage();

  const beforeAttachment = replies.length;
  const beforeAttachmentReceipts = receipts.length;
  const attachmentPrompt = await send('attachment', goodInput, 'success');
  assert.deepEqual(replies.slice(beforeAttachment), [{ root: topic.root, body: 'FIXTURE_HERMES_ATTACHMENT_ANSWER' }]);
  assert.equal(receipts.length, beforeAttachmentReceipts, 'A verified attachment reply must not have a duplicate card');
  assert.deepEqual((await hub.readHistory(id)).messages.slice(-2).map(row => row.text),
    [attachmentPrompt, 'FIXTURE_HERMES_ATTACHMENT_ANSWER']);
  assert.deepEqual(downloads, [
    { message: 'om_runtime_redirect', type: 'file', key: redirectedInput.key },
    { message: 'om_attachment', type: 'file', key: goodInput.key },
  ]);
  await fetchFile('export_cross_topic', outputName, unexpectedTopic);
  await fetchFile('export_redirected_after_success', unverifiedName, topic);
  assert.deepEqual(uploads, [], 'The same name in another topic cannot access the original session directory');
  assert.deepEqual(outgoingFiles, []);
  await fetchFile('export_verified', outputName, topic);
  await fetchFile('export_verified', outputName, topic, true);
  await restartNode();
  await receive('attachment', goodInput, topic, true);
  await fetchFile('export_verified', outputName, topic, true);
  assert.equal(downloads.length, 2, 'Redelivery after reconnect must not import the attachment again');
  assert.deepEqual(uploads, [{ name: outputName, bytes: outputBytes }]);
  assert.deepEqual(outgoingFiles, [{ root: topic.root, key: outgoingKey }]);
  assert.deepEqual(await getCalls(), expectedCalls, 'A file export never becomes a Hermes prompt');
  assertAttachmentsNotStored(db.db, [goodInput.key, redirectedInput.key], [goodInput.bytes, redirectedInput.bytes, outputBytes]);
  assertNoLeakedMessage();
  const beforeManualReplay = replies.length;
  assert.equal((await topics.open(unexpectedId))?.rootMessageId, unexpectedTopic.root);
  await topics.flush();
  assert.ok(replies.slice(beforeManualReplay).some(reply =>
    reply.root === unexpectedTopic.root && reply.body.includes('FIXTURE_HERMES_WRONG_ANSWER')),
    'After the receipt settles, the original alternate topic can replay its own actual history on request');
});
