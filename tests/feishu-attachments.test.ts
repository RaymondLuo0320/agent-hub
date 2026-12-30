import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ReadStream } from 'node:fs';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet, globalAgent, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { feishuDispatcher, FeishuConnector, feishuFileAPI, feishuResourceAPI, type FeishuAttachment, type FeishuEvent, type FeishuTransport } from '../server/src/feishu.ts';
import { FeishuLegacyFrameError, Hub } from '../server/src/hub.ts';
import { envelope, OrcaWriterBusyError, type SessionMeta } from '../shared/types.ts';

const cfg = { appId: 'cli_fixture', owner: 'ou_fixture', appSecret: 'fixture', tenant: 'tenant_fixture' };
const chat = 'oc_fixture';
const root = 'om_root';
const thread = 'omt_root';
const generation = 'fixture-generation';
const file: FeishuAttachment = { type: 'file', name: 'Quarterly Report.zip', key: 'file_v2_fixture' };
const image: FeishuAttachment = { type: 'image', name: '', key: 'img_v2_test' };
const bytes = Buffer.from([0, 8, 127, 128, 255]);
const largeBytes = 9 * 1024 * 1024;
const now = Date.now();

function sdkMessage(messageType: string, content: unknown, messageId = 'om_input') {
  return { schema: '2.0', header: { app_id: cfg.appId, event_type: 'im.message.receive_v1', tenant_key: cfg.tenant },
    event: { sender: { sender_type: 'user', sender_id: { open_id: cfg.owner } },
      message: { message_type: messageType, content: JSON.stringify(content), message_id: messageId,
        chat_type: 'p2p', chat_id: chat, root_id: root, thread_id: thread } } };
}

function input(id: string, attachments = [file], text = ''): Extract<FeishuEvent, { kind: 'text' }> {
  return { kind: 'text', eventId: `message:${id}`, message: id, root, thread, related: true, chat, text, attachments };
}

test('SDK recognizes files, images and one locale of a rich post with original text', async () => {
  const events: FeishuEvent[] = [];
  const dispatcher = feishuDispatcher(cfg, event => events.push(event));
  const invoke = (event: ReturnType<typeof sdkMessage>) => dispatcher.invoke(event, { needCheck: false });
  await invoke(sdkMessage('file', { file_key: file.key, file_name: file.name }, 'om_file'));
  await invoke(sdkMessage('image', { image_key: image.key }, 'om_image'));
  await invoke(sdkMessage('post', { en_us: { title: 'Title', content: [
    [{ tag: 'text', text: '/file apparent-command ' }, { tag: 'a', text: 'link' }],
    [],
    [{ tag: 'img', image_key: image.key }, { tag: 'text', text: ' last' }],
  ] }, zh_cn: { title: 'Other locale', content: [[{ tag: 'img', image_key: 'img_unused' }]] } }, 'om_post'));
  await invoke(sdkMessage('post', { content: [[{ tag: 'img', image_key: image.key }]] }, 'om_inline_only'));
  for (const invalid of [
    sdkMessage('file', { file_key: 'img_wrong', file_name: file.name }),
    sdkMessage('image', { image_key: `${image.key}/wrong` }),
    sdkMessage('post', { content: [[{ tag: 'text', text: 'not partial' }, { tag: 'img' }]] }),
  ]) await invoke(invalid);
  const unrelated = sdkMessage('file', { file_key: file.key, file_name: file.name });
  await invoke({ ...unrelated, header: { ...unrelated.header, tenant_key: 'tenant_other' } });
  await invoke({ ...unrelated, event: { ...unrelated.event,
    sender: { ...unrelated.event.sender, sender_id: { open_id: 'ou_other' } } } });
  await invoke({ ...unrelated, event: { ...unrelated.event, message: { ...unrelated.event.message, chat_type: 'group' } } });
  assert.deepEqual(events, [
    input('om_file'), input('om_image', [image]), input('om_post', [image], 'Title\n/file apparent-command link\n\n last'),
    input('om_inline_only', [image]),
  ]);
});

test('SDK parses native video, voice and post media as files with safe names and no cover attachment', async () => {
  const events: FeishuEvent[] = [];
  const dispatcher = feishuDispatcher(cfg, event => events.push(event));
  const invoke = (type: string, content: unknown, id: string) =>
    dispatcher.invoke(sdkMessage(type, content, id), { needCheck: false });
  const videoKey = 'file_v2_fixture_movie';
  const audioKey = 'file_v2_fixture_voice';
  const video = (name: string, key = videoKey): FeishuAttachment => ({ type: 'file', name, key });
  const voice: FeishuAttachment = { type: 'file', name: 'audio.opus', key: audioKey };
  await invoke('media', { file_key: videoKey, file_name: 'Meeting Clip.mp4', image_key: image.key }, 'om_named_video');
  await invoke('media', { file_key: videoKey, image_key: image.key }, 'om_unnamed_video');
  await invoke('video', { file_key: videoKey, image_key: image.key }, 'om_video_alias');
  for (const [index, name] of ['', '   ', '../unsafe.mp4', null].entries()) {
    await invoke('media', { file_key: videoKey, file_name: name }, `om_invalid_name_${index}`);
  }
  await invoke('audio', { file_key: audioKey, duration: 1000 }, 'om_voice');
  await invoke('audio', { file_key: audioKey, file_name: 'Memo.opus' }, 'om_named_voice');
  const inline = { tag: 'media', file_key: 'file_v2_fixture_inline', image_key: 'ignored-cover' };
  await invoke('post', { content: [[inline]] }, 'om_media_only');
  await invoke('post', {
    en_us: { title: 'Clip', content: [[{ tag: 'img', image_key: image.key }, { tag: 'text', text: 'first' }],
      [], [inline, { tag: 'a', text: 'last' }]] },
    zh_cn: { content: [[{ tag: 'media', file_key: 'file_unused' }]] },
  }, 'om_mixed_media');
  await invoke('media', { image_key: image.key }, 'om_cover_only');
  await invoke('video', { file_key: image.key }, 'om_invalid_video');
  await invoke('audio', { file_key: `${audioKey}/bad` }, 'om_invalid_audio');
  await invoke('post', { content: [[{ tag: 'text', text: 'not partial' },
    { tag: 'img', image_key: image.key }, { ...inline, file_key: '' }]] }, 'om_invalid_post');
  assert.deepEqual(events, [
    input('om_named_video', [video('Meeting Clip.mp4')]), input('om_unnamed_video', [video('video.mp4')]),
    input('om_video_alias', [video('video.mp4')]),
    ...Array.from({ length: 4 }, (_, i) => input(`om_invalid_name_${i}`, [video('video.mp4')])),
    input('om_voice', [voice]), input('om_named_voice', [{ ...voice, name: 'Memo.opus' }]),
    input('om_media_only', [video('video.mp4', inline.file_key)]),
    input('om_mixed_media', [image, video('video.mp4', inline.file_key)], 'Clip\nfirst\n\nlast'),
  ]);
});

test('SDK downloads the original message resource without a local size ceiling and closes failed streams', async () => {
  const calls: unknown[] = [];
  let stream = Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]);
  let reject = false;
  const connector = new FeishuConnector(cfg, {
    async create() { throw new Error('Not used'); }, async patch() { throw new Error('Not used'); },
    async reply() { throw new Error('Not used'); },
  }, undefined, undefined, {
    async get(request) {
      calls.push(request);
      if (reject) throw new Error('Feishu resource scope missing');
      return { getReadableStream: () => stream, async writeFile() { assert.fail('Must not write any bytes on the Hub'); }, headers: {} };
    },
  });
  assert.deepEqual(await connector.downloadResource('om_input', file), bytes);
  assert.deepEqual(calls, [{ path: { message_id: 'om_input', file_key: file.key }, params: { type: 'file' } }]);
  stream = Readable.from([Buffer.alloc(largeBytes), bytes]);
  const large = await connector.downloadResource('om_input', image);
  assert.equal(large.length, largeBytes + bytes.length);
  assert.deepEqual(large.subarray(-bytes.length), bytes);
  assert.deepEqual(calls[1], { path: { message_id: 'om_input', file_key: image.key }, params: { type: 'image' } });
  assert.ok(stream.destroyed);
  stream = Readable.from([]);
  await assert.rejects(connector.downloadResource('om_input', image), /empty/);
  stream = Readable.from((async function* () { yield bytes; throw new Error('stream failed midway'); })());
  await assert.rejects(connector.downloadResource('om_input', file), /stream failed midway/);
  assert.ok(stream.destroyed);
  reject = true;
  await assert.rejects(connector.downloadResource('om_input', file), /scope missing/);
});

test('SDK resource yields progress without counting consumer backpressure as idle and closes on return', async () => {
  const stream = new PassThrough();
  const timeoutMs = 75;
  const connector = new FeishuConnector(cfg, unusedMessages, undefined, undefined, {
    async get() {
      return { getReadableStream: () => stream, async writeFile() { assert.fail('Must not write on the Hub'); }, headers: {} };
    },
  }, timeoutMs);
  const resource = connector.streamResource('om_input', file);
  const closed = once(stream, 'close');
  stream.write(bytes);
  assert.deepEqual(await resource.next(), { done: false, value: bytes });
  await delay(timeoutMs * 2);
  assert.equal(stream.destroyed, false);
  stream.write(Buffer.from('next'));
  assert.deepEqual(await resource.next(), { done: false, value: Buffer.from('next') });
  await resource.return(undefined);
  await closed;
  assert.equal(stream.destroyed, true);
});

test('SDK resource disposes a body that arrives after a timed-out request', async () => {
  const stream = new PassThrough();
  let deliver!: () => void;
  let signal: AbortSignal | undefined;
  const connector = new FeishuConnector(cfg, unusedMessages, undefined, undefined, {
    async get(_request, abort) {
      signal = abort;
      await new Promise<void>(resolve => { deliver = resolve; });
      return { getReadableStream: () => stream, async writeFile() { assert.fail('Must not write on the Hub'); }, headers: {} };
    },
  }, 10);
  await assert.rejects(connector.streamResource('om_input', file).next(), /timed out/);
  assert.equal(signal?.aborted, true);
  const closed = once(stream, 'close');
  deliver();
  await closed;
  assert.equal(stream.destroyed, true);
});

const unusedMessages = {
  async create() { throw new Error('Not used'); }, async patch() { throw new Error('Not used'); },
  async reply() { throw new Error('Not used'); },
};

test('real SDK uploads sized multipart from a Buffer and a large staged file, leaving provider limits to Feishu', { timeout: 10_000 }, async t => {
  const captured: { length?: string; body: Buffer }[] = [];
  const paths: (string | undefined)[] = [];
  const server = createServer(async (request, response) => {
    if (request.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      request.resume();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 }));
      return;
    }
    const chunks: Buffer[] = [];
    paths.push(request.url);
    const capture = paths.length <= 2;
    for await (const chunk of request) if (capture) chunks.push(chunk);
    captured.push({ length: request.headers['content-length'], body: Buffer.concat(chunks) });
    if (captured.length === 3) {
      response.writeHead(307, { location: '/should-not-replay' }).end();
      return;
    }
    if (captured.length === 4) {
      response.writeHead(413).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ code: 0, data: { file_key: file.key } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const scoped = { ...cfg, appId: `cli_upload_${address.port}` };
  const connector = new FeishuConnector(scoped, unusedMessages, feishuFileAPI(scoped, `http://127.0.0.1:${address.port}`));
  assert.equal(await connector.uploadFile(file.name, bytes), file.key);
  const work = await mkdtemp(join(tmpdir(), 'agenthub-feishu-upload-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const staged = join(work, 'payload');
  const payload = Buffer.alloc(largeBytes, 0x61);
  bytes.copy(payload, largeBytes - bytes.length);
  await writeFile(staged, payload);
  assert.equal(await connector.uploadFilePath(file.name, staged), file.key);
  await assert.rejects(connector.uploadFilePath(file.name, staged), /307/);
  assert.deepEqual(paths, Array(3).fill('/open-apis/im/v1/files'), 'the SDK must not replay the streaming request');
  await truncate(staged, 31_000_000);
  await assert.rejects(connector.uploadFilePath(file.name, staged), /413/);
  assert.ok(Number(captured[3].length) > 31_000_000, 'the request reached Feishu without a local size rejection');
  for (const [request, content] of [[captured[0], bytes], [captured[1], payload]] as const) {
    assert.equal(Number(request.length), request.body.length);
    assert.ok(request.body.includes(Buffer.from('name="file"; filename="payload"')));
    assert.ok(request.body.includes(Buffer.from(file.name)));
    assert.ok(request.body.includes(content));
  }
  await rm(staged);
});

async function uploadFixture(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void,
  idleMs: number, prepareStream?: (stream: ReadStream) => void) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const scoped = { ...cfg, appId: `cli_idle_upload_${address.port}` };
  const origin = `http://127.0.0.1:${address.port}`;
  const api = feishuFileAPI(scoped, origin, idleMs);
  const opened: ReadStream[] = [];
  const connector = new FeishuConnector(scoped, unusedMessages, {
    create(payload, options) {
      assert.ok(payload?.data?.file instanceof ReadStream);
      opened.push(payload.data.file);
      prepareStream?.(payload.data.file);
      return api.create(payload, options);
    },
  });
  const work = await mkdtemp(join(tmpdir(), 'agenthub-feishu-upload-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const staged = join(work, 'payload');
  await writeFile(staged, bytes);
  return { connector, opened, staged, origin };
}

test('real SDK cancels idle token and upload requests, closes staged files and permits the next upload', { timeout: 5000 }, async t => {
  for (const mode of ['token', 'upload']) {
    await t.test(mode, async stub => {
      const calls: string[] = [];
      let stalledSocketClosed: Promise<unknown> | undefined;
      const { connector, opened, staged } = await uploadFixture(stub, (request, response) => {
        const step = request.url?.includes('tenant_access_token') ? 'token' : 'upload';
        calls.push(step);
        request.resume();
        request.on('end', () => {
          if (step === mode && !stalledSocketClosed) {
            stalledSocketClosed = once(request.socket, 'close');
            return;
          }
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(step === 'token' ? { code: 0, tenant_access_token: 'fixture-token', expire: 3600 }
            : { code: 0, data: { file_key: file.key } }));
        });
      }, 200);
      await assert.rejects(connector.uploadFilePath(file.name, staged), /timed out waiting for network activity/);
      assert.ok(stalledSocketClosed, 'the stalled request reached Feishu and sent its full request body');
      await Promise.race([stalledSocketClosed, delay(500, undefined, { ref: false }).then(() => assert.fail('HTTP socket remained open'))]);
      assert.equal(opened[0].closed, true);
      assert.equal(await connector.uploadFilePath(file.name, staged), file.key);
      assert.equal(opened[1].closed, true);
      assert.deepEqual(calls, mode === 'token' ? ['token', 'token', 'upload'] : ['token', 'upload', 'upload']);
      await rm(staged);
    });
  }
});

test('real SDK times out before connection while waiting for an available socket', { timeout: 5000 }, async t => {
  const previous = globalAgent.maxSockets;
  globalAgent.maxSockets = 1;
  t.after(() => { globalAgent.maxSockets = previous; });
  let entered!: () => void;
  const blockerReady = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  const { connector, opened, staged, origin } = await uploadFixture(t, (request, response) => {
    calls.push(request.url ?? '');
    if (request.url === '/blocker') {
      entered();
      return;
    }
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url?.includes('tenant_access_token')
      ? { code: 0, tenant_access_token: 'fixture-token', expire: 3600 } : { code: 0, data: { file_key: file.key } }));
  }, 200);
  const blocker = httpGet(`${origin}/blocker`);
  blocker.on('error', () => {});
  t.after(() => { blocker.destroy(); });
  await blockerReady;
  await assert.rejects(connector.uploadFilePath(file.name, staged), /timed out waiting for network activity/);
  assert.deepEqual(calls, ['/blocker']);
  assert.equal(opened[0].closed, true);
  blocker.destroy();
  assert.equal(await connector.uploadFilePath(file.name, staged), file.key);
  assert.equal(opened[1].closed, true);
  assert.equal(calls.length, 3, 'the cancelled token request was not sent after another socket became available');
});

test('real SDK upload is not capped by wall time while request and response bytes keep moving', { timeout: 8000 }, async t => {
  const idleMs = 500;
  let uploadBytes = 0;
  let uploadStarted = 0;
  let uploadEnded = 0;
  const { connector, opened, staged } = await uploadFixture(t, async (request, response) => {
    if (request.url?.includes('tenant_access_token')) {
      request.resume();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 }));
      return;
    }
    uploadStarted = performance.now();
    for await (const chunk of request) uploadBytes += chunk.length;
    uploadEnded = performance.now();
    response.setHeader('content-type', 'application/json');
    for (let i = 0; i < 8; i++) {
      response.write(' ');
      await delay(80);
    }
    response.end(JSON.stringify({ code: 0, data: { file_key: file.key } }));
  }, idleMs, stream => {
    const read = stream._read.bind(stream);
    // Pace bytes before they enter the client socket, regardless of the kernel's buffer size.
    t.mock.method(stream, '_read', (size: number) => {
      setTimeout(() => { if (!stream.destroyed) read(Math.min(size, 128 * 1024)); }, 12);
    });
  });
  await truncate(staged, largeBytes);
  assert.equal(await connector.uploadFilePath(file.name, staged), file.key);
  assert.ok(uploadEnded - uploadStarted > idleMs, 'upload bytes kept moving beyond the idle interval');
  assert.ok(performance.now() - uploadEnded > idleMs, 'response bytes kept moving beyond the idle interval');
  assert.ok(uploadBytes > largeBytes);
  assert.equal(opened[0].closed, true);
});

async function resourceFixture(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void,
  timeoutMs: number, authenticate = true) {
  const server = createServer((request, response) => {
    if (authenticate && request.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      request.resume();
      request.on('end', () => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 }));
      });
    } else handler(request, response);
  });
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const resourceCfg = { ...cfg, appId: `cli_loopback_${address.port}` };
  return new FeishuConnector(resourceCfg, unusedMessages, undefined, undefined,
    feishuResourceAPI(resourceCfg, `http://127.0.0.1:${address.port}`), timeoutMs);
}

test('real SDK attachment download closes a streamed HTTP 403 response without waiting for the body', { timeout: 5000 }, async t => {
  const paths: (string | undefined)[] = [];
  let closed!: () => void;
  const done = new Promise<void>(resolve => { closed = resolve; });
  const connector = await resourceFixture(t, (request, response) => {
    paths.push(request.url);
    response.on('close', closed);
    response.writeHead(403, { 'content-type': 'application/json' });
    response.write('{"code":');
  }, 3000);
  await assert.rejects(connector.downloadResource('om_input', file), /403/);
  await Promise.race([done, delay(500, undefined, { ref: false }).then(() => assert.fail('HTTP error stream remained open'))]);
  assert.deepEqual(paths, [`/open-apis/im/v1/messages/om_input/resources/${file.key}?type=file`]);
});

test('real SDK downloads native video and voice resource keys as files from their original messages', { timeout: 5000 }, async t => {
  const paths: (string | undefined)[] = [];
  const connector = await resourceFixture(t, (request, response) => {
    paths.push(request.url);
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(bytes);
  }, 3000);
  const events: FeishuEvent[] = [];
  const dispatcher = feishuDispatcher(cfg, event => events.push(event));
  await dispatcher.invoke(sdkMessage('media', { file_key: 'file_fixture_video', image_key: image.key }, 'om_video'),
    { needCheck: false });
  await dispatcher.invoke(sdkMessage('audio', { file_key: 'file_fixture_voice' }, 'om_voice'), { needCheck: false });
  for (const event of events) {
    assert.equal(event.kind, 'text');
    assert.equal(event.attachments?.length, 1);
    assert.deepEqual(await connector.downloadResource(event.message, event.attachments[0]), bytes);
  }
  assert.deepEqual(paths, [
    '/open-apis/im/v1/messages/om_video/resources/file_fixture_video?type=file',
    '/open-apis/im/v1/messages/om_voice/resources/file_fixture_voice?type=file',
  ]);
});

async function topicFixture(t: TestContext, options: {
  download?: (message: string, attachment: FeishuAttachment) => Promise<Buffer>;
  import?: Hub['writeFeishuImport'];
  send?: Hub['sendToSession'];
  handoff?: Hub['sendViaCodexHandoff'];
} = {}) {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const id = 'fixture-session';
  const session: SessionMeta = { id, deviceId: 'fixture-device', localId: 'fixture-local', agent: 'codex', title: 'Fixture',
    cwd: 'C:\\Work With Spaces', status: 'idle', createdAt: now, updatedAt: now, lastSeq: 0 };
  const upsert = (s = session, gen = generation) => db.upsertSession(s, { generation: gen, baseline: false });
  upsert();
  const downloadCalls: unknown[][] = [], importCalls: unknown[][] = [], sendCalls: unknown[][] = [], replies: string[][] = [];
  const reactions = new Map<string, string>();
  let roots = 0;
  const hub = {
    nodes: new Map(), async createSession() { assert.fail('Must not create a session'); },
    async checkCodexHandoff() { assert.ok(options.handoff); },
    sendViaCodexHandoff: options.handoff,
    async stopSession() { assert.fail('Must not stop a session'); },
    async readFeishuExport() { assert.fail('Must not read an export'); },
    async writeFeishuImport(...args: Parameters<Hub['writeFeishuImport']>) {
      importCalls.push(args);
      return options.import
        ? options.import(...args)
        : { path: `${session.cwd}\\inbox\\${args[2] || 'image.png'}`, exportDir: 'C:\\Agent Exports' };
    },
    async sendToSession(...args: Parameters<Hub['sendToSession']>) {
      sendCalls.push(args);
      return options.send ? options.send(...args) : 'accepted' as const;
    },
  };
  const transport: FeishuTransport = {
    async createRoot() { roots++; return { root, thread, chat }; },
    async updateRoot() {},
    async reply(target, text) { replies.push([target, text]); },
    async downloadResource(message, attachment) {
      downloadCalls.push([message, attachment]);
      return options.download ? options.download(message, attachment) : bytes;
    },
    async addReaction(message, emoji) { reactions.set(message, emoji); return emoji; },
    async removeReaction(message) { reactions.delete(message); },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  topics.setMode(id, 'active');
  await topics.flush();
  return { id, session, db, downloadCalls, importCalls, sendCalls, replies, reactions, topics, dm, upsert, roots: () => roots };
}

test('Desktop queue receipts stay in the bound topic and duplicate Feishu events cannot resubmit', async t => {
  const f = await topicFixture(t, { send: async () => 'queued' });
  f.upsert({ ...f.session, originator: 'Codex Desktop', controls: { send: true, stop: false, model: false } });
  const text = input('om_desktop', [], 'hello');
  await f.dm.dispatch(text);
  await f.dm.dispatch(text);
  await f.topics.flush();
  assert.deepEqual(f.sendCalls, [[f.id, 'hello', 'feishu']]);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0][0], root);
  assert.match(f.replies[0][1], /已排入.*原会话.*无需重发/);
  assert.doesNotMatch(f.replies[0][1], /开始执行/);
});

test('uncertain Mac Desktop submissions tell the owner to check the original thread and queue', async t => {
  const f = await topicFixture(t, { send: async () => { throw new Error('timeout'); } });
  t.mock.method(f.db, 'listDevices', () => [{ id: f.session.deviceId, platform: 'darwin' }]);
  f.upsert({ ...f.session, originator: 'Codex Desktop' });
  for (const event of [input('om_lost', [], 'fixture'), input('om_lost_file')]) {
    await f.dm.dispatch(event);
    await f.dm.dispatch(event);
    await f.topics.flush();
  }
  assert.equal(f.sendCalls.length, 2);
  assert.equal(f.replies.length, 2);
  for (const [target, text] of f.replies) {
    assert.equal(target, root);
    assert.match(text, /未确认.*原会话.*排队.*避免重复发送/);
    assert.doesNotMatch(text, /已排入|再重试/);
  }
});

test('Work receipts distinguish native queue and direct execution for text and attachments', async t => {
  let delivery: 'queued' | 'accepted' = 'queued';
  const f = await topicFixture(t, { send: async () => delivery });
  f.upsert({ ...f.session, originator: 'codex_work_desktop', controls: { send: true, stop: false, model: true } });
  const text = input('om_queued', [], 'hello');
  await f.dm.dispatch(text);
  await f.dm.dispatch(text);
  await f.topics.flush();
  await f.dm.dispatch(input('om_queued_file'));
  await f.topics.flush();
  delivery = 'accepted';
  await f.dm.dispatch(input('om_direct', [], 'again'));
  await f.topics.flush();
  assert.equal(f.sendCalls.length, 3);
  assert.equal(f.sendCalls[1][3], generation);
  assert.match(String(f.sendCalls[1][1]), /Quarterly Report/);
  assert.equal(f.replies.filter(([, text]) => text.includes('已排入')).length, 2);
  assert.equal(f.replies.filter(([, text]) => text.includes('开始执行')).length, 1);
});

test('Work handoff forwards saved files on the original generation without a second send', async t => {
  const deliveries: unknown[][] = [];
  const f = await topicFixture(t, { handoff: async (...args) => { deliveries.push(args); return 'accepted'; } });
  f.upsert({ ...f.session, originator: 'codex_work_desktop',
    controls: { send: true, stop: false, model: true, codexHandoff: true } });
  await f.dm.dispatch(input('om_handoff', [], '/接续原会话'));
  await f.dm.dispatch(input('om_handoff_file'));
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].slice(0, 2), [f.id, generation]);
  assert.match(String(deliveries[0][2]), /Quarterly Report/);
  assert.equal(f.sendCalls.length, 0);
});

test('attachment batches use one serialized delivery, avoid the menu and match feedback to the final prompt', async t => {
  const f = await topicFixture(t);
  const event = input('om_batch', [file, image], '/file not an export');
  await Promise.all([
    f.dm.dispatch({ ...input('om_main', [file], '/devices'), root: undefined, thread: undefined, related: false }),
    f.dm.dispatch({ ...input('om_other_topic'), thread: 'omt_elsewhere' }),
    f.dm.dispatch({ ...input('om_no_thread'), thread: undefined }),
    f.dm.dispatch(event),
    f.dm.dispatch(event),
    f.dm.dispatch(input('om_text', [], 'next plain message')),
  ]);
  assert.deepEqual(f.downloadCalls, [[event.message, file], [event.message, image]]);
  assert.deepEqual(f.importCalls, [[f.id, generation, file.name, 'file', bytes], [f.id, generation, '', 'image', bytes]]);
  assert.equal(f.roots(), 1);
  assert.equal(f.sendCalls.length, 2);
  const prompt = f.sendCalls[0][1] as string;
  assert.ok(prompt.startsWith(`${event.text}\n\n`));
  for (const value of ['C:\\Work With Spaces\\inbox\\Quarterly Report.zip', 'C:\\Work With Spaces\\inbox\\image.png', 'C:\\Agent Exports']) {
    assert.ok(prompt.includes(value), value);
  }
  assert.deepEqual(f.sendCalls[0], [f.id, prompt, 'feishu', generation]);
  assert.deepEqual(f.sendCalls[1], [f.id, 'next plain message', 'feishu']);
  await setImmediate();
  assert.equal(f.reactions.get(event.message), 'OnIt');
  f.topics.observe({ id: f.id, cause: 'update', prompts: [
    { sessionId: f.id, seq: 1, time: now, kind: 'user', role: 'user', text: event.text },
  ], results: [{ startSeq: 1, seq: 2, outcome: 'failure' }] });
  await setImmediate();
  assert.equal(f.reactions.get(event.message), 'OnIt');
  f.topics.observe({ id: f.id, cause: 'update', prompts: [
    { sessionId: f.id, seq: 3, time: now, kind: 'user', role: 'user', text: prompt },
  ], results: [{ startSeq: 3, seq: 4, outcome: 'failure' }] });
  await setImmediate();
  assert.equal(f.reactions.has(event.message), false);
});

test('Orca writer conflicts report definite non-delivery for text and imported files without retrying', async t => {
  const f = await topicFixture(t, { async send() { throw new OrcaWriterBusyError(); } });
  for (const event of [input('om_busy_text', [], 'fixture'), input('om_busy_file', [file])]) {
    await f.dm.dispatch(event);
    await f.dm.dispatch(event);
    await f.topics.flush();
  }
  assert.equal(f.sendCalls.length, 2);
  assert.equal(f.importCalls.length, 1);
  const reason = new OrcaWriterBusyError().message;
  assert.deepEqual(f.replies, [[root, reason], [root, `附件已保存到设备。${reason}`]]);
  assert.equal(f.db.db.prepare('SELECT count(*) n FROM feishu_inbound_recall WHERE sending_at IS NOT NULL OR prompt_digest IS NOT NULL').pluck().get(), 0);
  await setImmediate();
  assert.equal(f.reactions.size, 0);
});

test('failed imports never send a partial prompt or auto-retry', async t => {
  const f = await topicFixture(t, {
    async import(_id, _generation, _name, type) {
      if (type === 'image') throw new Error('Legacy node does not support this command');
      return { path: 'C:\\Work With Spaces\\already written.zip' };
    },
  });
  const event = input('om_partial', [file, image], 'must not send partial text');
  await f.dm.dispatch(event);
  await f.dm.dispatch(event);
  assert.equal(f.importCalls.length, 2);
  assert.deepEqual(f.sendCalls, []);
  await f.topics.flush();
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0][0], root);
  assert.match(f.replies[0][1], /未向会话发送消息/);
  await setImmediate();
  assert.equal(f.reactions.size, 0);
  assert.equal(JSON.stringify(f.db.db.prepare('SELECT * FROM feishu_posts').all()).includes(file.key), false);
});

test('oversized legacy attachment replies with upgrade guidance and subsequent text still sends', async t => {
  const f = await topicFixture(t, {
    async import() { throw new FeishuLegacyFrameError(); },
  });
  await f.dm.dispatch(input('om_legacy_oversized'));
  await f.dm.dispatch(input('om_legacy_text', [], 'next plain message'));
  await f.topics.flush();
  assert.deepEqual(f.sendCalls, [[f.id, 'next plain message', 'feishu']]);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0][0], root);
  assert.match(f.replies[0][1], /请升级设备的 AgentHub Node/);
});

test('download failure never calls the Node and uncertain send is never automatically replayed', async t => {
  await t.test('download failure', async stub => {
    const f = await topicFixture(stub, { async download() { throw new Error('Missing resource scope'); } });
    const event = input('om_download_error');
    await f.dm.dispatch(event);
    await f.dm.dispatch(event);
    await f.topics.flush();
    assert.equal(f.downloadCalls.length, 1);
    assert.deepEqual(f.importCalls, []);
    assert.deepEqual(f.sendCalls, []);
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0][0], root);
    assert.match(f.replies[0][1], /飞书文件资源权限/);
  });
  await t.test('unknown send outcome', async stub => {
    const f = await topicFixture(stub, { async send() { throw new Error('Uncertain status'); } });
    const event = input('om_send_error');
    await f.dm.dispatch(event);
    await f.dm.dispatch(event);
    await f.topics.flush();
    assert.equal(f.downloadCalls.length, 1);
    assert.equal(f.importCalls.length, 1);
    assert.equal(f.sendCalls.length, 1);
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0][0], root);
    assert.match(f.replies[0][1], /投递未确认/);
  });
});

test('real SDK attachment download cancels token, resource request and response stream hangs so queued text continues', { timeout: 8000 }, async t => {
  for (const mode of ['token', 'request', 'stream'] as const) {
    await t.test(mode, async stub => {
      const requests: { path: string | undefined; closed: boolean }[] = [];
      const connector = await resourceFixture(stub, (request, response) => {
        request.resume();
        const tracked = { path: request.url, closed: false };
        requests.push(tracked);
        response.on('close', () => { tracked.closed = true; });
        if (mode === 'stream') {
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          response.write(bytes);
        }
      }, 250, mode !== 'token');
      const f = await topicFixture(stub, { download: connector.downloadResource.bind(connector) });
      const attachment = input('om_before_text');
      const plain = input('om_after_attachment', [], 'This text must not stay blocked');
      await Promise.all([f.dm.dispatch(attachment), f.dm.dispatch(plain)]);
      await f.topics.flush();
      assert.equal(f.downloadCalls.length, 1);
      assert.deepEqual(f.importCalls, []);
      assert.deepEqual(f.sendCalls, [[f.id, plain.text, 'feishu']]);
      assert.equal(f.replies.length, 1);
      assert.equal(f.replies[0][0], root);
      assert.match(f.replies[0][1], /未向会话发送消息/);
      assert.equal(requests.length, 1);
      const path = mode === 'token' ? '/open-apis/auth/v3/tenant_access_token/internal'
        : `/open-apis/im/v1/messages/${attachment.message}/resources/${file.key}?type=file`;
      assert.equal(requests[0].path, path);
      for (let i = 0; i < 20 && !requests[0].closed; i++) await delay(10);
      assert.equal(requests[0].closed, true);
    });
  }
});

test('unbind, replaced generations and send access changes during awaits do not deliver stale attachments', async t => {
  for (const mode of ['unbind during download', 'rebind during import', 'generation during import', 'readonly during download'] as const) {
    await t.test(mode, async stub => {
      let release!: () => void;
      let entered!: () => void;
      const enteredAsync = new Promise<void>(resolve => { entered = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      const f = await topicFixture(stub, {
        async download() {
          if (mode.endsWith('download')) { entered(); await wait; }
          return bytes;
        },
        async import() {
          if (mode.endsWith('import')) { entered(); await wait; }
          return { path: '/fixture/inbox/stale.bin' };
        },
      });
      const event = input('om_stale');
      const done = f.dm.dispatch(event);
      await enteredAsync;
      switch (mode) {
        case 'unbind during download': f.topics.setMode(f.id, 'unbound'); break;
        case 'rebind during import':
          f.topics.setMode(f.id, 'unbound');
          f.topics.setMode(f.id, 'active');
          break;
        case 'generation during import': f.upsert(f.session, 'replacement'); break;
        case 'readonly during download': f.upsert({ ...f.session, controls: { send: false, stop: false, model: false } }); break;
      }
      release();
      await done;
      await f.dm.dispatch(event);
      await f.topics.flush();
      await setImmediate();
      assert.deepEqual(f.sendCalls, []);
      assert.equal(f.importCalls.length, mode.endsWith('import') ? 1 : 0);
      assert.equal(f.reactions.size, 0);
      assert.equal(f.replies.length, mode.startsWith('unbind') || mode.startsWith('rebind') ? 0 : 1);
    });
  }
});

test('Hub requires the current Node generation, sends it only with attachments, and reports old nodes', { timeout: 10_000 }, async t => {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const device = { name: 'Fixture', platform: 'win32', adapters: ['codex'] };
  const { deviceId, token } = db.exchangePairCode(db.createPairCode(), device)!;
  const node = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${deviceId}&token=${token}`);
  t.after(async () => {
    const peer = hub.nodes.get(deviceId)?.ws;
    const peerClose = peer && peer.readyState !== WebSocket.CLOSED ? once(peer, 'close') : undefined;
    if (node.readyState !== WebSocket.CLOSED) {
      const close = once(node, 'close');
      node.terminate();
      await close;
    }
    await peerClose;
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  const send = (name: string, payload: unknown) => node.send(JSON.stringify(envelope(name, payload)));
  const calls: { name: string; payload: unknown }[] = [];
  let mode: 'legacy' | 'current' | 'bad-path' = 'legacy';
  node.on('message', raw => {
    const request = JSON.parse(raw.toString());
    const { name, payload } = request;
    if (name !== 'session.watch') calls.push({ name, payload });
    if (name === 'session.feishuImport' && mode === 'legacy') {
      send('error', { for: request.id, ok: false, error: 'Unknown action' });
      return;
    }
    send('ack', { for: request.id, ok: true, result: name === 'session.feishuImport'
      ? { path: mode === 'bad-path' ? 'untrusted relative' : 'C:\\Work Space\\input.zip', exportDir: 'C:\\Exports' }
      : { delivery: 'accepted' } });
  });
  await once(node, 'open');
  send('hello', { history: true, device });
  const localId = 'fixture-local';
  const session = { localId, agent: 'codex', title: 'Fixture', cwd: 'C:\\Work Space', status: 'idle',
    createdAt: now, updatedAt: now, lastSeq: 0 };
  send('session.upsert', { session, generation });
  const updated = once(node, 'pong'); node.ping(); await updated;
  const id = db.resolveNodeSession(deviceId, localId, 'codex')!;
  await assert.rejects(hub.writeFeishuImport(id, 'wrong generation', file.name, 'file', bytes), /尚未确认/);
  await assert.rejects(hub.writeFeishuImport(id, generation, '../bad.zip', 'file', bytes), /无效/);
  assert.deepEqual(calls, []);
  await assert.rejects(hub.writeFeishuImport(id, generation, file.name, 'file', bytes), /Unknown action/);
  mode = 'bad-path';
  await assert.rejects(hub.writeFeishuImport(id, generation, file.name, 'file', bytes), /保存位置/);
  mode = 'current';
  const largeLegacy = Buffer.alloc(largeBytes, 0x43);
  assert.deepEqual(await hub.writeFeishuImport(id, generation, file.name, 'file', largeLegacy),
    { path: 'C:\\Work Space\\input.zip', exportDir: 'C:\\Exports' });
  let pulled = 0, sourceClosed = false;
  async function* overLegacyEnvelope() {
    const chunk = Buffer.alloc(1024 * 1024);
    try {
      for (; pulled < 80;) {
        pulled++;
        yield chunk;
      }
    } finally { sourceClosed = true; }
  }
  await assert.rejects(hub.writeFeishuImportStream(id, generation, file.name, 'file', overLegacyEnvelope()),
    FeishuLegacyFrameError);
  assert.equal(pulled, 75, 'The base64 data plus JSON fields cannot fit into the 100 MiB WebSocket message');
  assert.equal(sourceClosed, true);
  assert.equal(node.readyState, WebSocket.OPEN);
  assert.deepEqual(await hub.writeFeishuImport(id, generation, '', 'image', bytes),
    { path: 'C:\\Work Space\\input.zip', exportDir: 'C:\\Exports' });
  await assert.rejects(hub.sendToSession(id, 'file attachment path', 'feishu', 'wrong generation'), /尚未确认/);
  assert.equal(await hub.sendToSession(id, 'file attachment path', 'feishu', generation), 'accepted');
  assert.equal(await hub.sendToSession(id, 'ordinary text', 'feishu'), 'accepted');
  const expectedImport = (name: string, type: string, data = bytes) => ({ name: 'session.feishuImport',
    payload: { sessionId: localId, agent: 'codex', generation, name, type, content: data.toString('base64') } });
  assert.deepEqual(calls, [expectedImport(file.name, 'file'), expectedImport(file.name, 'file'),
    expectedImport(file.name, 'file', largeLegacy), expectedImport('', 'image'),
    { name: 'session.send', payload: { sessionId: localId, agent: 'codex', source: 'feishu', text: 'file attachment path', generation } },
    { name: 'session.send', payload: { sessionId: localId, agent: 'codex', source: 'feishu', text: 'ordinary text' } }]);
});
