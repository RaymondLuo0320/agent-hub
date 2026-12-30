import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer, type Server, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { feishuDispatcher, type FeishuConfig, type FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';
import { FEISHU_CHUNK_BYTES } from '../shared/feishu-export.ts';
import { envelope, type Envelope, type HistoryPage, type SessionAppendPayload } from '../shared/types.ts';
import { assertAttachmentsNotStored, expectImportedFile, fileFingerprint, fixturePng } from './fixtures/feishu-loopback.ts';

const cfg: FeishuConfig = {
  appId: 'cli_fixture', appSecret: 'fixture_secret', owner: 'ou_fixture', tenant: 'fixture_tenant',
};
const chat = 'oc_fixture';
const stamp = '2026-01-01T00:00:00Z';
const localId = '00000000-0000-4000-8000-000000000001';
const fileKey = 'file_v2_fixture_desktop_input';
const abortedKey = 'file_v2_fixture_desktop_aborted';
const imageKey = 'img_v2_fixture_desktop_inline';
const videoKey = 'file_v2_fixture_desktop_video';
const videoCoverKey = 'img_v2_fixture_desktop_video_cover';
const voiceKey = 'file_v2_fixture_desktop_voice';
const videoName = 'Meeting clip.mp4';
const inputName = 'input fixture.bin';
const outputName = 'desktop result.bin';
const inlinePrompt = 'FIXTURE_INLINE_IMAGE_PROMPT';
const inputSize = 80 * 1024 * 1024 + 13;
const outputSize = 9 * 1024 * 1024 + 17;
const inputPattern = Buffer.from('\0FIXTURE-INBOUND-BINARY\xff', 'latin1');
const outputPattern = Buffer.from('\0FIXTURE-OUTBOUND-BINARY\xfe', 'latin1');
const videoBytes = Buffer.from('\0FIXTURE-NATIVE-VIDEO\xfd', 'latin1');
const voiceBytes = Buffer.from('\0FIXTURE-NATIVE-VOICE\xfc', 'latin1');

function* fixtureBytes(size: number, pattern: Buffer) {
  const lengths = [19, 1019, 71_125, 2_176_001];
  for (let left = size, n = 0; left > 0; n++) {
    const length = Math.min(left, lengths[n % lengths.length]);
    const bytes = Buffer.alloc(length, pattern);
    bytes[0] = n % 256;
    yield bytes;
    left -= length;
  }
}

function fingerprint(size: number, pattern: Buffer) {
  const hash = createHash('sha256');
  for (const chunk of fixtureBytes(size, pattern)) hash.update(chunk);
  return { size, digest: hash.digest('hex') };
}
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const event = (type: string, payload: unknown) => ({ timestamp: stamp, type, payload });
const message = (role: 'user' | 'assistant', text: string) => event('response_item', {
  type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
});
const delegated = (text: string) => `<codex_delegation>\n<source_thread_id>fixture-source</source_thread_id>\n` +
  `<input>${text}</input>\n</codex_delegation>`;
const turn = (id: string, prompt: string, answer: string) => [
  event('event_msg', { type: 'task_started', turn_id: id }),
  message('user', prompt),
  event('response_item', { type: 'function_call_output', output: 'FIXTURE_RAW_TOOL' }),
  message('assistant', answer),
  event('event_msg', { type: 'task_complete', turn_id: id }),
];

function incoming(id: string, text: string, topic?: { root: string; thread: string }, retry = false,
  type = 'text', content: unknown = { text }) {
  return {
    schema: '2.0',
    header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_id: `evt_${id}${retry ? '_retry' : ''}`,
      event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', tenant_key: cfg.tenant, sender_id: { open_id: cfg.owner } },
      message: { chat_id: chat, chat_type: 'p2p', message_id: `om_${id}`, message_type: type,
        content: JSON.stringify(content), root_id: topic?.root, thread_id: topic?.thread },
    },
  };
}

function recalled(message: string, eventId: string) {
  return {
    schema: '2.0',
    header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_id: eventId, event_type: 'im.message.recalled_v1' },
    event: { chat_id: chat, message_id: message },
  };
}

async function closeServer(server: Server) {
  if (server.listening) await new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()));
}

test('The original Desktop topic survives a Hub restart, streams files and mirrors real session input', { timeout: 55_000 }, async t => {
  t.mock.method(console, 'log', () => {}); // The Hub logs even synthetic device identifiers.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-continuity-'));
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\agenthub-feishu-fixture-${randomUUID()}` : path.join(dir, 'desktop.sock');
  const config = path.join(dir, 'config');
  const codexHome = path.join(dir, 'codex');
  const cwd = path.join(dir, 'fixture project');
  const exportRoot = path.join(dir, 'fixture exports');
  const exportDir = path.join(exportRoot, 'codex', localId);
  const rollout = path.join(codexHome, 'sessions', `rollout-2026-01-01T00-00-00-${localId}.jsonl`);
  const database = path.join(dir, 'fixture.db');
  const desktopSockets = new Set<Socket>();
  type DesktopRequest = { id: number; method: string; params: {
    namespace: string; tool: string; threadId: string; arguments: { threadId: string; prompt: string };
  } };
  const desktopCalls: DesktopRequest[] = [];
  let artifactError: unknown;
  const desktop = createSocketServer(socket => {
    desktopSockets.add(socket);
    socket.once('close', () => desktopSockets.delete(socket));
    socket.on('error', () => socket.destroy());
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4) {
        // App-tools frames are length-prefixed JSON-RPC, not newline-delimited.
        const size = buffered.readUInt32LE(0);
        if (buffered.length < size + 4) return;
        const request = JSON.parse(buffered.subarray(4, size + 4).toString('utf8')) as DesktopRequest;
        buffered = buffered.subarray(size + 4);
        const reading = request.params.tool === 'read_thread';
        if (reading) assert.deepEqual(request.params.arguments, { threadId: localId, includeTurns: false });
        else desktopCalls.push(request);
        if (!reading && request.params.arguments.prompt.includes(inlinePrompt)) {
          // The fixture Agent writes an independent artifact to the directory provided by the import.
          try {
            const fd = openSync(path.join(exportDir, outputName), 'wx');
            try { for (const chunk of fixtureBytes(outputSize, outputPattern)) writeFileSync(fd, chunk); }
            finally { closeSync(fd); }
          }
          catch (error) { artifactError = error; }
        }
        const thread = { id: localId, hostId: 'local', status: { type: 'active', activeFlags: ['waitingOnApproval'] } };
        const result = reading ? { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ thread }) }] }
          : { success: true };
        const response = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(response.length);
        socket.write(Buffer.concat([header, response]));
      }
    });
  });

  const roots: { root: string; thread: string; card: unknown }[] = [];
  const patches: { root: string; card: unknown }[] = [];
  const replies: { root: string; body: unknown }[] = [];
  const downloads: { message: string; type: string; key: string }[] = [];
  const uploads: { name: string; payload: string; fingerprint: Awaited<ReturnType<typeof fileFingerprint>> }[] = [];
  const outgoingFiles: { root: string; key: string }[] = [];
  const outgoingKey = 'file_v2_fixture_desktop_output';
  let abortedStreamClosed = false;
  let legacyCalls = 0;
  const transport: FeishuTransport = {
    async createRoot(card) {
      const n = roots.length + 1;
      const binding = { root: `om_fixture_${n}`, thread: `omt_fixture_${n}` };
      roots.push({ ...binding, card });
      return { ...binding, chat };
    },
    async updateRoot(root, card) { patches.push({ root, card }); },
    async reply(root, body) { replies.push({ root, body }); },
    async replyCard(root, body) { replies.push({ root, body }); return { message: `om_reply_${replies.length}` }; },
    async *streamResource(message, { type, key }) {
      downloads.push({ message, type, key });
      if (key === fileKey) yield* fixtureBytes(inputSize, inputPattern);
      else if (key === videoKey) yield videoBytes;
      else if (key === voiceKey) yield voiceBytes;
      else if (key === imageKey) {
        for (const byte of fixturePng) yield Buffer.from([byte]);
      } else if (key === abortedKey) {
        try {
          yield Buffer.alloc(FEISHU_CHUNK_BYTES + 31, 0xf5);
          throw new Error('Fixture resource stream interrupted');
        } finally {
          abortedStreamClosed = true;
        }
      } else throw new Error('Unexpected fixture resource');
    },
    async uploadFilePath(name, payload) {
      uploads.push({ name, payload, fingerprint: await fileFingerprint(payload) });
      if (uploads.length === 1) throw new Error('Fixture upload unavailable');
      return outgoingKey;
    },
    async downloadResource() { legacyCalls++; throw new Error('Unexpected legacy download'); },
    async uploadFile() { legacyCalls++; throw new Error('Unexpected legacy upload'); },
    async replyFile(root, key) { outgoingFiles.push({ root, key }); },
  };

  let child: ChildProcess | undefined;
  let childClosed: Promise<unknown> | undefined;
  let childError: Error | undefined;
  let stopHub: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await childClosed;
      await stopHub?.();
    } finally {
      for (const socket of desktopSockets) socket.destroy();
      await closeServer(desktop);
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  async function bootHub(port = 0) {
    const db = new HubDB(database);
    const server = createHttpServer();
    const hub = new Hub(db, server);
    const topics = new FeishuTopics(db, hub, transport, cfg);
    const dm = new FeishuDM(db, hub, topics, transport, cfg);
    const unobserve = hub.observeSessions(change => topics.observe(change));
    let done: Promise<void> | undefined;
    const dispatcher = feishuDispatcher(cfg, received => { done = dm.dispatch(received); });
    stopHub = async () => {
      unobserve();
      for (const wss of [hub.wssNodes, hub.wssClients]) for (const socket of wss.clients) socket.terminate();
      await Promise.all([hub.wssNodes, hub.wssClients].map(wss =>
        new Promise<void>(resolve => wss.close(() => resolve()))));
      await closeServer(server);
      db.db.close();
      stopHub = undefined;
    };
    await once(server.listen(port, '127.0.0.1'), 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return { db, hub, topics, dm, port: address.port, async receive(data: ReturnType<typeof incoming> | ReturnType<typeof recalled>) {
      done = undefined;
      await dispatcher.invoke(data, { needCheck: false });
      await done;
    } };
  }

  async function waitFor(label: string, ready: () => boolean, timeout = 5_000) {
    const end = Date.now() + timeout;
    while (!ready()) {
      assert.ok(!childError && child?.exitCode === null && child.signalCode === null, 'Fixture Node stopped');
      assert.ok(Date.now() < end, `Timed out: ${label}`);
      await delay(20, undefined, { signal: t.signal });
    }
  }

  await once(desktop.listen(pipe), 'listening');
  let live = await bootHub();
  const deviceName = 'Continuity Fixture';
  const paired = live.db.exchangePairCode(live.db.createPairCode(), { name: deviceName, platform: process.platform,
    adapters: ['codex'] });
  assert.ok(paired);
  const hubUrl = `ws://127.0.0.1:${live.port}`;
  const sessionId = `${paired.deviceId}:${localId}`;
  await Promise.all([fs.mkdir(config), fs.mkdir(cwd), fs.mkdir(exportRoot), fs.mkdir(path.dirname(rollout), { recursive: true })]);
  await Promise.all([
    fs.writeFile(path.join(config, 'node.json'), JSON.stringify({ ...paired, deviceName, hub: hubUrl })),
    fs.writeFile(path.join(codexHome, 'session_index.jsonl'), jsonl([{ id: localId, thread_name: 'Fixture Desktop session' }])),
    fs.writeFile(rollout, jsonl([event('session_meta', { id: localId, originator: 'Codex Desktop', cwd }),
      ...turn('historical', 'HISTORICAL_PROMPT', 'HISTORICAL_ANSWER')])),
  ]);
  child = spawn(process.execPath, [fileURLToPath(new URL('../agent/src/index.ts', import.meta.url))], {
    cwd: dir, stdio: 'ignore',
    env: { PATH: '', SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome,
      CODEX_APP_TOOLS_PIPE_PATH: pipe, AGENTHUB_NODE_CONFIG_DIR: config, AGENTHUB_ADAPTERS: 'codex',
      AGENTHUB_FEISHU_EXPORT_DIR: exportRoot,
      AGENTHUB_POLL_MS: '50' },
  });
  childClosed = new Promise(resolve => child!.once('close', resolve));
  child.once('error', error => { childError = error; });
  await waitFor('mock Desktop session discovery', () => live.db.getSession(sessionId)?.controls?.send === true);
  const originalNode = live.hub.nodes.get(paired.deviceId);
  assert.ok(originalNode);

  await live.receive(incoming('devices', '/devices'));
  await live.receive(incoming('devices', '/devices', undefined, true));
  assert.equal(roots.length, 1);
  assert.match(JSON.stringify(roots[0].card), /Continuity Fixture - Codex.*\u5728\u7ebf/);

  assert.equal(live.topics.setMode(sessionId, 'active')?.state, 'pending');
  await live.topics.flush();
  assert.equal(roots.length, 2);
  const { root, thread } = roots[1];
  const binding = () => live.db.db.prepare('SELECT id,scope,session_id,root,dm_chat,thread,mode FROM feishu_topics WHERE session_id=?')
    .get(sessionId);
  const originalBinding = binding();
  assert.ok(originalBinding);
  assert.deepEqual(live.topics.info(sessionId), { state: 'active', rootMessageId: root, chatId: chat });
  const topic = { root, thread };

  const sent = () => desktopCalls.map(({ method, params }) => ({
    method, namespace: params.namespace, tool: params.tool, threadId: params.threadId, arguments: params.arguments,
  }));
  const expected = (prompt: string) => ({
    method: 'tools/call', namespace: 'codex_app', tool: 'send_message_to_thread', threadId: localId,
    arguments: { threadId: localId, prompt },
  });
  await live.receive(incoming('wrong_thread', 'WRONG_THREAD', { root, thread: roots[0].thread }));
  await live.receive(incoming('wrong_root', 'WRONG_ROOT', { root: roots[0].root, thread }));
  assert.deepEqual(sent(), []);
  assert.equal(replies.length, 0);
  await live.receive(incoming('first', 'FIRST_PROMPT', topic));
  await live.receive(incoming('first', 'FIRST_PROMPT', topic, true));
  assert.deepEqual(sent(), [expected('FIRST_PROMPT')]);
  await fs.appendFile(rollout, jsonl(turn('first', 'FIRST_PROMPT', 'FIRST_ANSWER')));
  await waitFor('first turn ingested', () => live.db.getSession(sessionId)?.lastSeq === 10);
  await live.topics.flush();
  assert.deepEqual(replies, [{ root, body: 'FIRST_ANSWER' }]);

  const originalPort = live.port;
  await stopHub!();
  await fs.appendFile(rollout, jsonl(turn('offline', 'OFFLINE_PROMPT', 'OFFLINE_ANSWER')));
  live = await bootHub(originalPort);
  assert.deepEqual(binding(), originalBinding);
  assert.equal(live.topics.info(sessionId).rootMessageId, root);
  await waitFor('same Node reconnected and scanned offline history',
    () => live.hub.nodes.has(paired.deviceId) && live.db.getSession(sessionId)?.lastSeq === 15, 12_000);
  assert.notEqual(live.hub.nodes.get(paired.deviceId), originalNode);
  assert.equal(live.hub.nodes.size, 1);
  assert.equal(live.db.getSession(sessionId)?.controls?.send, true);
  const connection = live.hub.nodes.get(paired.deviceId)!;
  assert.equal(connection.feishuChunks, true);
  const pendingFrames = new Map<string, string>();
  const frames = new Map<string, number>();
  let largestFrame = 0;
  let maxPending = 0;
  const trackFrame = (size: number) => { largestFrame = Math.max(largestFrame, size); };
  const send = connection.ws.send.bind(connection.ws);
  connection.ws.send = ((data: Parameters<WebSocket['send']>[0], ...args: unknown[]) => {
    const { id, name } = JSON.parse(String(data));
    if (typeof name === 'string' && name.startsWith('session.feishu')) {
      pendingFrames.set(id, name);
      frames.set(name, (frames.get(name) ?? 0) + 1);
      maxPending = Math.max(maxPending, pendingFrames.size);
      trackFrame(Buffer.byteLength(String(data)));
    }
    return Reflect.apply(send, connection.ws, [data, ...args]);
  }) as WebSocket['send'];
  connection.ws.prependListener('message', raw => {
    const envelope = JSON.parse(raw.toString());
    if (pendingFrames.delete(envelope.payload?.for)) trackFrame(Buffer.byteLength(raw.toString()));
  });
  await live.receive(incoming('devices', '/devices', undefined, true));
  await live.receive(incoming('first', 'FIRST_PROMPT', topic, true));
  await live.topics.flush();
  assert.equal(roots.length, 2, 'one DM menu and one original topic');
  assert.deepEqual(sent(), [expected('FIRST_PROMPT')]);
  assert.deepEqual(replies, [{ root, body: 'FIRST_ANSWER' }]);

  await live.receive(incoming('second', 'SECOND_PROMPT', topic));
  await live.receive(incoming('second', 'SECOND_PROMPT', topic, true));
  assert.deepEqual(sent(), [expected('FIRST_PROMPT'), expected('SECOND_PROMPT')]);
  await fs.appendFile(rollout, jsonl(turn('second', 'SECOND_PROMPT', 'SECOND_ANSWER')));
  await waitFor('second turn ingested', () => live.db.getSession(sessionId)?.lastSeq === 20);
  await live.topics.flush();
  await live.topics.flush();
  assert.deepEqual(replies, [{ root, body: 'FIRST_ANSWER' }, { root, body: 'SECOND_ANSWER' }]);
  assert.deepEqual(binding(), originalBinding);
  assert.doesNotMatch(JSON.stringify({ roots, patches, replies }), /HISTORICAL_|OFFLINE_|FIXTURE_RAW_TOOL/);

  const fileEvent = (retry = false) => incoming('attachment', '', topic, retry, 'file',
    { file_key: fileKey, file_name: inputName });
  await live.receive(fileEvent());
  await live.receive(fileEvent(true));
  const filePrompt = desktopCalls.at(-1)!.params.arguments.prompt;
  assert.equal(desktopCalls.length, 3, 'The attachment-only event sends one new prompt');
  assert.deepEqual(sent().at(-1), expected(filePrompt));
  await expectImportedFile(cwd, filePrompt, inputName, fingerprint(inputSize, inputPattern));
  assert.ok(filePrompt.includes(await fs.realpath(exportDir)));

  const postEvent = (retry = false) => incoming('inline', '', topic, retry, 'post', {
    en_us: { title: 'Fixture inline image', content: [[{ tag: 'text', text: inlinePrompt }], [
      { tag: 'text', text: 'Read this image' }, { tag: 'img', image_key: imageKey },
    ]] },
  });
  await live.receive(postEvent());
  await live.receive(postEvent(true));
  const imagePrompt = desktopCalls.at(-1)!.params.arguments.prompt;
  assert.equal(desktopCalls.length, 4, 'A localized post with an image sends one prompt');
  assert.deepEqual(sent().at(-1), expected(imagePrompt));
  assert.ok(imagePrompt.includes(`Fixture inline image\n${inlinePrompt}\nRead this image`));
  await expectImportedFile(cwd, imagePrompt, /\.png$/i, fixturePng);
  for (const [index, media] of [
    { id: 'video', type: 'media', content: { file_key: videoKey, image_key: videoCoverKey, file_name: videoName },
      name: videoName, data: videoBytes },
    { id: 'voice', type: 'audio', content: { file_key: voiceKey }, name: 'audio.opus', data: voiceBytes },
  ].entries()) {
    await live.receive(incoming(media.id, '', topic, false, media.type, media.content));
    await live.receive(incoming(media.id, '', topic, true, media.type, media.content));
    assert.equal(desktopCalls.length, 5 + index, `Each native ${media.id} sends one prompt to the original Agent`);
    const prompt = desktopCalls.at(-1)!.params.arguments.prompt;
    assert.deepEqual(sent().at(-1), expected(prompt));
    await expectImportedFile(cwd, prompt, media.name, media.data);
  }
  assert.deepEqual(downloads, [
    { message: 'om_attachment', type: 'file', key: fileKey },
    { message: 'om_inline', type: 'image', key: imageKey },
    { message: 'om_video', type: 'file', key: videoKey },
    { message: 'om_voice', type: 'file', key: voiceKey },
  ]);
  assert.equal(artifactError, undefined);
  const inboundKeys = [fileKey, imageKey, videoKey, videoCoverKey, voiceKey];
  const inboundBytes = [inputPattern, fixturePng, videoBytes, voiceBytes];
  assertAttachmentsNotStored(live.db.db, inboundKeys, inboundBytes);

  await live.receive(incoming('export', `/file ${outputName}`, topic));
  await live.receive(incoming('export', `/file ${outputName}`, topic, true));
  const firstAttempt = Date.now();
  await live.topics.flush(firstAttempt);
  assert.equal(uploads.length, 1);
  await assert.rejects(fs.stat(path.dirname(uploads[0].payload)), { code: 'ENOENT' });
  assert.deepEqual(outgoingFiles, []);
  const job = live.db.db.prepare("SELECT file_digest, file_key FROM feishu_posts WHERE kind='file'");
  const exported = fingerprint(outputSize, outputPattern);
  assert.deepEqual(job.get(), { file_digest: exported.digest, file_key: null });
  await live.topics.flush(firstAttempt + 1000);
  assert.equal(uploads.length, 2);
  for (const attempt of uploads) {
    assert.equal(attempt.name, outputName);
    assert.deepEqual(attempt.fingerprint, exported);
    await assert.rejects(fs.stat(path.dirname(attempt.payload)), { code: 'ENOENT' });
  }
  assert.deepEqual(outgoingFiles, [{ root, key: outgoingKey }]);
  assert.equal(desktopCalls.length, 6, 'Export commands do not become Agent prompts');
  assert.deepEqual(binding(), originalBinding);

  await live.receive(incoming('aborted', '', topic, false, 'file', { file_key: abortedKey, file_name: 'aborted.bin' }));
  await live.topics.flush();
  assert.equal(abortedStreamClosed, true);
  assert.equal(desktopCalls.length, 6, 'Incomplete input does not send a prompt');
  assert.match(String(replies.at(-1)?.body), /未能导入完整附件/);
  const inbox = await fs.readdir(path.join(cwd, '.agenthub', 'inbox'), { recursive: true, withFileTypes: true });
  assert.equal(inbox.filter(entry => entry.isFile()).length, 4, 'The partial file was removed');
  assert.equal(legacyCalls, 0, 'Do not fall back to large Buffer APIs after selecting chunked transfer');
  assert.deepEqual(Object.fromEntries(frames), {
    'session.feishuImport.open': 5,
    'session.feishuImport.write': Math.ceil(inputSize / FEISHU_CHUNK_BYTES) + 4,
    'session.feishuImport.finish': 4,
    'session.feishuExport.open': 2,
    'session.feishuExport.read': Math.ceil(outputSize / FEISHU_CHUNK_BYTES) * 2,
    'session.feishuTransfer.abort': 1,
  });
  assert.equal(pendingFrames.size, 0);
  assert.equal(maxPending, 1, 'Each chunk is acknowledged before the next one');
  assert.ok(largestFrame <= Math.ceil(FEISHU_CHUNK_BYTES / 3) * 4 + 512, 'No attachment frame holds a whole file');
  assertAttachmentsNotStored(live.db.db, [...inboundKeys, abortedKey], [...inboundBytes, outputPattern]);

  const token = process.env.AGENTHUB_USER_TOKEN ?? 'dev-token';
  const web = new WebSocket(`${hubUrl}/ws/client?token=${encodeURIComponent(token)}`);
  t.after(() => web.terminate());
  const appends: SessionAppendPayload[] = [];
  type WebReply = { for: string; result?: HistoryPage };
  const responses = new Map<string, Envelope<WebReply>>();
  web.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as Envelope<SessionAppendPayload | WebReply>;
    if (frame.name === 'session.append') appends.push(frame.payload as SessionAppendPayload);
    else if (frame.type === 'ack' || frame.type === 'error') {
      const payload = frame.payload as WebReply;
      responses.set(payload.for, { ...frame, payload });
    }
  });
  await once(web, 'open');
  async function webRpc(name: string, payload: unknown) {
    const command = envelope(name, payload, 'command');
    web.send(JSON.stringify(command));
    await waitFor(name, () => responses.has(command.id));
    const response = responses.get(command.id)!;
    assert.equal(response.type, 'ack', JSON.stringify(response.payload));
    return response.payload.result;
  }
  await webRpc('session.subscribe', { sessionId });
  const beforeRecall = (await webRpc('session.read', { sessionId }))!;
  const previousCalls = desktopCalls.length;
  const previousReplies = replies.length;
  const originalText = 'FIXTURE_RECALLED_PROMPT_DO_NOT_QUOTE';
  await live.receive(incoming('recall_fixture', originalText, topic));
  await live.receive(recalled('om_recall_fixture', 'evt_recall'));
  assert.equal(desktopCalls.length, previousCalls + 2, 'One original send and one automatic notice');
  const notice = desktopCalls.at(-1)!.params.arguments.prompt;
  assert.deepEqual(sent().slice(previousCalls), [expected(originalText), expected(notice)]);
  assert.ok(notice.startsWith('[\u98de\u4e66\u64a4\u56de\u901a\u77e5]'));
  assert.ok(!notice.includes(originalText));

  await live.topics.flush();
  assert.equal(replies.length, previousReplies, 'A delivery ACK does not mirror the notice');
  assert.deepEqual(await webRpc('session.read', { sessionId }), beforeRecall, 'ACK alone creates no history');
  assert.equal(appends.length, 0, 'ACK alone creates no live append');
  // Let the mock Desktop now record real user entries, with a hidden row before the notice.
  await fs.appendFile(rollout, jsonl([message('user', delegated(filePrompt)), message('user', delegated(originalText)),
    event('event_msg', { type: 'fixture_hidden' }), message('user', delegated(notice))]));
  const seq = beforeRecall.throughSeq + 4;
  await waitFor('real notice projected to the live Web feed', () =>
    appends.some(append => append.sessionId === sessionId && append.throughSeq === seq));
  await waitFor('desktop-owned approval', () => live.db.getSession(sessionId)?.status === 'waiting_input');
  assert.equal(live.db.getSession(sessionId)?.controls?.stop, false);
  const expectedNotice = { sessionId, seq, role: 'user', kind: 'user', time: Date.parse(stamp), text: delegated(notice) };
  const afterRecall = (await webRpc('session.read', { sessionId }))!;
  assert.equal(afterRecall.throughSeq, seq);
  assert.deepEqual(afterRecall.messages.filter(message => message.seq === seq), [expectedNotice]);
  assert.deepEqual(appends.flatMap(append => append.messages).filter(message => message.seq === seq), [expectedNotice]);
  assert.ok(afterRecall.messages.some(message => message.seq === seq - 2 && message.text === delegated(originalText)),
    'Recall does not delete the original entry from real history');
  const mirror = { root, body: `[\u7528\u6237]\n${notice}` };
  await live.topics.flush();
  assert.deepEqual(replies.slice(previousReplies), [mirror],
    'Only the recorded notice is mirrored, not the original Feishu prompts, paths, or Desktop envelope');
  await live.receive(recalled('om_recall_fixture', 'evt_recall_duplicate'));
  await live.topics.flush();
  assert.deepEqual(replies.slice(previousReplies), [mirror], 'A callback retry does not post another mirror');
  assert.equal(desktopCalls.length, previousCalls + 2);

  const localPrompt = 'FIXTURE_DESKTOP_PROMPT';
  const localAnswer = 'FIXTURE_DESKTOP_ANSWER';
  await fs.appendFile(rollout, jsonl(turn('local', localPrompt, localAnswer)));
  await waitFor('local Desktop turn ingested', () => live.db.getSession(sessionId)?.lastSeq === seq + 5);
  assert.equal(live.db.getSession(sessionId)?.status, 'idle', 'terminal history supersedes a Desktop wait');
  await live.topics.flush();
  await live.topics.flush();
  const expectedReplies = [mirror, { root, body: `[\u7528\u6237]\n${localPrompt}` }, { root, body: localAnswer }];
  assert.deepEqual(replies.slice(previousReplies), expectedReplies, 'The local prompt is mirrored before its reply');

  await stopHub!();
  live = await bootHub(originalPort);
  await waitFor('Node reconnected after mirroring', () => live.hub.nodes.has(paired.deviceId)
    && live.db.getSession(sessionId)?.controls?.send === true, 12_000);
  await live.receive(recalled('om_recall_fixture', 'evt_recall_after_restart'));
  await live.topics.flush();
  assert.deepEqual(replies.slice(previousReplies), expectedReplies, 'Restart does not replay the notice or recent Desktop turn');
  assert.equal(desktopCalls.length, previousCalls + 2, 'Restart does not resend the notice to the Agent');

  const lastSeq = live.db.getSession(sessionId)!.lastSeq;
  await fs.appendFile(rollout, jsonl([
    event('event_msg', { type: 'task_started', turn_id: 'ask' }),
    event('response_item', { type: 'function_call', name: 'request_user_input_async', arguments: 'PRIVATE', call_id: 'call_1' }),
    event('event_msg', { type: 'item_completed', turn_id: 'ask', thread_id: localId, item: {
      type: 'AgentMessage', delivery: 'async', id: 'call_1', questions: [{ title: '颜色？', options: ['红', '蓝'] }],
    } }),
    event('event_msg', { type: 'task_complete', turn_id: 'ask' }),
  ]));
  await waitFor('completed Desktop question', () => live.db.getSession(sessionId)?.lastSeq === lastSeq + 4);
  await live.topics.flush();
  const question = replies.at(-1)!;
  assert.equal(question.root, root);
  assert.match(JSON.stringify(question.body), /颜色？/);
  assert.doesNotMatch(JSON.stringify(question.body), /PRIVATE/);
  const choice = (question.body as any).body.elements.find((e: any) => e.tag === 'button' && e.text.content === '蓝');
  const { command: action, token: answerToken } = choice.behaviors[0].value;
  await live.dm.dispatch({ kind: 'action', action, token: answerToken, chat, root: `om_reply_${replies.length}`, eventId: 'action:choose' });
  const answer = `<send_user_message_question_reply>\n${JSON.stringify([{
    questionItemId: JSON.stringify(['request_user_input_async', 'call_1', 0]), question: '颜色？', answer: '蓝',
  }])}\n</send_user_message_question_reply>`;
  assert.deepEqual(sent().at(-1), expected(answer));
  assert.equal(desktopCalls.length, previousCalls + 3);
  await fs.appendFile(rollout, jsonl([message('user', delegated(answer))]));
  await waitFor('Desktop answer consumed', () => live.db.getSession(sessionId)?.lastSeq === lastSeq + 5);
  const history = await live.hub.readHistory(sessionId);
  assert.doesNotMatch(JSON.stringify(history), /questionItemId|send_user_message_question_reply/);
});

test('Hub sends partial chunks while a slow download is actively progressing', { timeout: 5_000 }, async t => {
  t.mock.method(console, 'log', () => {});
  const db = new HubDB(':memory:');
  const server = createHttpServer();
  const hub = new Hub(db, server);
  const device = { name: 'Slow file fixture', platform: process.platform, adapters: ['codex'] };
  const paired = db.exchangePairCode(db.createPairCode(), device)!;
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const node = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${paired.deviceId}&token=${paired.token}`);
  t.after(async () => {
    node.terminate();
    for (const wss of [hub.wssNodes, hub.wssClients]) for (const socket of wss.clients) socket.terminate();
    await Promise.all([hub.wssNodes, hub.wssClients].map(wss =>
      new Promise<void>(resolve => wss.close(() => resolve()))));
    await closeServer(server);
    db.db.close();
  });
  const send = (name: string, payload: unknown) => node.send(JSON.stringify(envelope(name, payload)));
  const writes: Buffer[] = [];
  const size = 32 * 1024;
  const now = Date.now();
  let elapsed = 0;
  let lastActivity = now;
  t.mock.method(Date, 'now', () => now + elapsed);
  node.on('message', raw => {
    const request = JSON.parse(raw.toString());
    let result: unknown = {};
    if (request.name === 'session.feishuImport.open') {
      lastActivity = Date.now();
      result = { transferId: 'slow-file' };
    } else if (request.name === 'session.feishuImport.write') {
      assert.ok(Date.now() - lastActivity < 120_000, 'Each write must arrive before the Node idle limit');
      lastActivity = Date.now();
      writes.push(Buffer.from(request.payload.content, 'base64'));
    } else if (request.name === 'session.feishuImport.finish') {
      result = { path: '/fixture/slow.bin' };
    }
    send('ack', { for: request.id, ok: true, result });
  });
  await once(node, 'open');
  const generation = 'slow-fixture';
  send('hello', { history: true, feishuChunks: true, device });
  send('session.upsert', { session: { localId, agent: 'codex', title: 'Slow', cwd: '/fixture', status: 'idle',
    createdAt: now, updatedAt: now, lastSeq: 0 }, generation });
  const updated = once(node, 'pong'); node.ping(); await updated;
  const id = db.resolveNodeSession(paired.deviceId, localId, 'codex')!;
  const chunks: Buffer[] = [];
  async function* slowFile() {
    for (let i = 1; i <= 13; i++) {
      elapsed = i * 10_000;
      const chunk = Buffer.alloc(size, i);
      chunks.push(chunk);
      yield chunk;
      assert.equal(writes.length, Math.floor(i / 3), 'The stream has not ended, but the Hub should flush every 30 seconds');
    }
  }
  const result = await hub.writeFeishuImportStream(id, generation, 'slow.bin', 'file', slowFile());
  assert.equal(result.path, '/fixture/slow.bin');
  assert.deepEqual(writes.map(chunk => chunk.length), [3 * size, 3 * size, 3 * size, 3 * size, size]);
  assert.deepEqual(Buffer.concat(writes), Buffer.concat(chunks));
});
