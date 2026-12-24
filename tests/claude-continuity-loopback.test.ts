import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { feishuDispatcher, type FeishuConfig, type FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';
import type { Envelope } from '../shared/types.ts';
import { assertAttachmentsNotStored, expectImportedFile, fixturePng } from './fixtures/feishu-loopback.ts';

const cfg: FeishuConfig = {
  appId: 'cli_fixture', appSecret: 'fixture_secret', owner: 'ou_fixture', tenant: 'fixture_tenant',
};
const chat = 'oc_fixture_claude';
const agent = 'claude-code';
const externalLocalId = '00000000-0000-4000-8000-000000000199';
const duplicateLocalId = '00000000-0000-4000-8000-000000000200';
const deviceName = 'Claude Fixture';
const imageKey = 'img_v2_fixture_claude_input';
const externalFileKey = 'file_v2_fixture_claude_input';
const outgoingKey = 'file_v2_fixture_claude_output';
const outputName = 'claude result.bin';
const outputBytes = Buffer.concat([Buffer.from([0, 0xfd]), Buffer.from('claude binary result'), Buffer.from([0x82])]);
const entry = fileURLToPath(new URL('../agent/src/index.ts', import.meta.url));
const fakeClaude = fileURLToPath(new URL('./fixtures/claude-loopback.mjs', import.meta.url));

type Topic = { root: string; thread: string };
type Card = { body: { elements: { tag: string; text: { content: string };
  behaviors?: { value: { command: string; token?: string } }[] }[] } };
type Root = Topic & { card: Card };
type Call = { mode: string; id: string; cwd: string; prompt: string };
type Finished = { sessionId: string; agent: string; generation: string; outcome: string; startSeq: number; seq: number };

const textEvent = (id: string, text: string, topic?: Topic, retry = false, type = 'text', content: unknown = { text }) => ({
  schema: '2.0',
  header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_type: 'im.message.receive_v1',
    event_id: `evt_${id}${retry ? '_retry' : ''}` },
  event: { sender: { sender_type: 'user', tenant_key: cfg.tenant, sender_id: { open_id: cfg.owner } },
    message: { chat_type: 'p2p', chat_id: chat, message_id: `om_${id}`, message_type: type,
      content: JSON.stringify(content), root_id: topic?.root, thread_id: topic?.thread } },
});
const actionEvent = (id: string, root: string, token: string) => ({
  schema: '2.0',
  header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_type: 'card.action.trigger', event_id: `evt_${id}` },
  event: { operator: { open_id: cfg.owner }, context: { open_message_id: root, open_chat_id: chat },
    action: { value: { command: 'select', token } } },
});
const buttons = (card: Card) => card.body.elements.filter(element => element.tag === 'button');

test('Feishu keeps newly created and existing Claude sessions across Node restart and transfers files both ways', { timeout: 30_000 }, async t => {
  t.mock.method(console, 'log', () => {});
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-claude-loop-'));
  let child: ChildProcess | undefined;
  let childClosed: Promise<void> | undefined;
  let childError = false;
  let childLogs = '';
  const stopNode = async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await childClosed;
  };
  let stopHub: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopNode();
      await stopHub?.();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const home = await fs.realpath(tmp);
  const config = path.join(home, 'node-config');
  const exportRoot = path.join(config, 'feishu-exports');
  const claude = path.join(home, 'isolated-claude-config');
  const cwd = path.join(home, 'fixture project');
  const project = path.join(claude, 'projects', cwd.replace(/[^a-z0-9]/gi, '-'));
  const callsFile = path.join(home, 'cli-calls.jsonl');
  const ownerFile = path.join(config, 'claude-writers.json');
  const externalFile = path.join(project, `${externalLocalId}.jsonl`);
  const duplicateProject = path.join(claude, 'projects', 'duplicate-project');
  const externalHistory = ['FIXTURE_EXTERNAL_PROMPT', 'FIXTURE_EXTERNAL_ANSWER'];
  await Promise.all([exportRoot, cwd, project, duplicateProject].map(dir => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(externalFile, externalHistory.map((content, i) => {
    const role = i === 0 ? 'user' : 'assistant';
    // Only the first main record has cwd, and it crosses the indexer's head sample boundary.
    return `${JSON.stringify({ type: role, sessionId: externalLocalId, ...(i === 0 && { cwd, padding: 'x'.repeat(20 * 1024) }),
      timestamp: new Date().toISOString(), message: { role, content } })}\n`;
  }).join(''));
  const duplicateRow = JSON.stringify({ type: 'user', sessionId: duplicateLocalId, cwd,
    message: { role: 'user', content: 'FIXTURE_DUPLICATE_PROMPT' } }) + '\n';
  await Promise.all([project, duplicateProject].map(dir => fs.writeFile(path.join(dir, `${duplicateLocalId}.jsonl`), duplicateRow)));
  const originalExternalFile = await fs.readFile(externalFile, 'utf8');
  const owners = async (): Promise<{ id: string; external?: boolean }[]> =>
    JSON.parse(await fs.readFile(ownerFile, 'utf8')).sessions;
  const calls = async (): Promise<Call[]> => {
    const body = await fs.readFile(callsFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return body.split('\n').filter(Boolean).map(line => JSON.parse(line));
  };

  const roots: Root[] = [];
  const patches: { root: string; card: Card }[] = [];
  const replies: { root: string; body: string }[] = [];
  const resultCards: { root: string; card: unknown }[] = [];
  const downloads: { message: string; type: string; key: string }[] = [];
  const uploads: { name: string; bytes: Buffer }[] = [];
  const outgoingFiles: { root: string; key: string }[] = [];
  const transport: FeishuTransport = {
    async createRoot(card) {
      const n = roots.length + 1;
      const topic = { root: `om_claude_root_${n}`, thread: `omt_claude_topic_${n}`, chat };
      roots.push({ ...topic, card: card as Card });
      return topic;
    },
    async updateRoot(root, card) { patches.push({ root, card: card as Card }); },
    async reply(root, body) { replies.push({ root, body }); },
    async replyCard(root, card) { resultCards.push({ root, card }); },
    async downloadResource(message, { type, key }) {
      downloads.push({ message, type, key });
      if (key !== imageKey && key !== externalFileKey) throw new Error('Unexpected fixture resource');
      return fixturePng;
    },
    async uploadFile(name, bytes) { uploads.push({ name, bytes }); return outgoingKey; },
    async replyFile(root, key) { outgoingFiles.push({ root, key }); },
  };

  const db = new HubDB(':memory:');
  const http = createServer();
  const hub = new Hub(db, http);
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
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
  const paired = db.exchangePairCode(db.createPairCode(), { name: deviceName, platform: process.platform, adapters: [agent] });
  assert.ok(paired);
  await fs.writeFile(path.join(config, 'node.json'),
    JSON.stringify({ ...paired, deviceName, hub: `ws://127.0.0.1:${address.port}` }));
  const startNode = () => {
    childError = false;
    childLogs = '';
    child = spawn(process.execPath, [entry], {
      cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '', SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude,
        AGENTHUB_NODE_CONFIG_DIR: config, AGENTHUB_ADAPTERS: agent, AGENTHUB_POLL_MS: '75',
        AGENTHUB_CLAUDE_BIN: fakeClaude, FIXTURE_CLAUDE_CALLS: callsFile,
        FIXTURE_CLAUDE_EXPORT_NAME: outputName, FIXTURE_CLAUDE_EXPORT_BYTES: outputBytes.toString('base64') },
    });
    child.stdout!.on('data', bytes => { childLogs += bytes.toString(); });
    child.stderr!.on('data', bytes => { childLogs += bytes.toString(); });
    child.once('error', () => { childError = true; });
    childClosed = new Promise(resolve => child!.once('close', () => resolve()));
  };

  let done: Promise<void> | undefined;
  const dispatcher = feishuDispatcher(cfg, received => { done = dm.dispatch(received); });
  const receive = async (data: ReturnType<typeof textEvent> | ReturnType<typeof actionEvent>) => {
    done = undefined;
    await dispatcher.invoke(data, { needCheck: false });
    await done;
  };
  const select = async (from: Root, id: string, matches: (label: string) => boolean) => {
    const token = buttons(from.card).find(item => matches(item.text.content))?.behaviors?.[0].value.token;
    assert.ok(token, `Feishu choice missing: ${id}`);
    await receive(actionEvent(id, from.root, token));
    return roots.at(-1)!;
  };
  async function until<T>(label: string, check: () => T | undefined | false): Promise<T> {
    const deadline = Date.now() + 7_000;
    for (;;) {
      const value = check();
      if (value) return value;
      assert.ok(!childError && child?.exitCode === null && child.signalCode === null, 'Fixture Node stopped');
      assert.ok(Date.now() < deadline, `Timed out waiting for ${label}\n${childLogs}`);
      await delay(20, undefined, { signal: t.signal });
    }
  }

  startNode();
  const externalId = await until('external Claude history advertised with project creation',
    () => {
      const id = db.resolveNodeSession(paired.deviceId, externalLocalId, agent);
      return id && db.getSession(id)?.controls?.create === true ? id : undefined;
    });
  assert.equal(db.getSession(externalId)?.controls?.send, true);
  const originalMeta = db.getSession(externalId)!;
  const originalGeneration = db.historyGeneration(externalId);
  const duplicateId = await until('duplicate Claude history advertised',
    () => db.resolveNodeSession(paired.deviceId, duplicateLocalId, agent));
  assert.equal(db.getSession(duplicateId)?.controls?.send, false);
  assert.deepEqual((await hub.readHistory(duplicateId)).messages.map(row => row.text), ['FIXTURE_DUPLICATE_PROMPT']);
  await assert.rejects(hub.sendToSession(duplicateId, 'FIXTURE_DO_NOT_SEND', 'feishu'), /\u53ea\u8bfb/);
  assert.deepEqual((await hub.readHistory(externalId)).messages.map(row => row.text), externalHistory);
  await assert.rejects(hub.sendToSession(externalId, 'FIXTURE_DO_NOT_SEND', 'web'), /\u53ea\u8bfb/);
  await assert.rejects(fs.stat(ownerFile), { code: 'ENOENT' });
  assert.deepEqual(await calls(), []);

  await receive(textEvent('devices', '/devices'));
  const devices = roots.at(-1)!;
  const projects = await select(devices, 'device', label =>
    label.includes(deviceName) && label.includes('Claude Code') && label.includes('\u5728\u7ebf') && !label.includes('\u53ea\u8bfb'));
  const projectMenu = await select(projects, 'project', label => label.startsWith('fixture project'));
  assert.ok(buttons(projectMenu.card).some(element =>
    element.text.content.includes('FIXTURE_EXTERNAL_PROMPT') && !element.text.content.includes('\u53ea\u8bfb')));
  assert.ok(buttons(projectMenu.card).some(element =>
    element.text.content.includes('FIXTURE_DUPLICATE_PROMPT') && element.text.content.includes('\u53ea\u8bfb')));
  const createdMenu = await select(projectMenu, 'create', label => label === '\u5728\u6b64\u8bbe\u5907\u548c\u9879\u76ee\u65b0\u5efa\u4f1a\u8bdd');
  assert.match(JSON.stringify(createdMenu.card), /\u7b2c\u4e00\u6761\u6d88\u606f/);
  await topics.flush();
  const provisional = db.listProjectSessions(paired.deviceId, agent, cwd, 5).find(row => row.id !== externalId);
  assert.ok(provisional, 'A provisional session is registered before the create receipt');
  assert.equal(provisional.controls?.send, true);
  assert.equal(provisional.controls?.stop, false);
  assert.equal(provisional.controls?.model, false);
  assert.equal(provisional.lastSeq, 0);
  const { id, localId } = provisional;
  const transcript = path.join(project, `${localId}.jsonl`);
  assert.deepEqual(await calls(), []);
  await assert.rejects(fs.stat(transcript), { code: 'ENOENT' });
  const topic = roots.find(card => card.root === topics.info(id).rootMessageId);
  assert.ok(topic && topic !== createdMenu);
  assert.ok(!buttons(topic.card).some(element =>
    element.behaviors?.some(behavior => ['stop', 'model', 'export'].includes(behavior.value.command))));
  assert.ok(replies.every(reply => reply.root === topic.root && /\u7b2c\u4e00\u6761\u6d88\u606f/.test(reply.body)),
    'Opening the provisional topic may post guidance but must not replay history');

  let connection = hub.nodes.get(paired.deviceId);
  assert.ok(connection);
  const restartNode = async (...sessionIds: string[]) => {
    const oldConnection = connection;
    await stopNode();
    startNode();
    connection = await until('same paired Node reconnects', () => {
      const current = hub.nodes.get(paired.deviceId);
      return current && current !== oldConnection && sessionIds.every(sessionId =>
        db.getSession(sessionId)?.controls?.send && current.live.has(sessionId) &&
        current.live.get(sessionId)?.generation === db.historyGeneration(sessionId)) ? current : undefined;
    });
  };
  await restartNode(id);
  assert.deepEqual(await calls(), [], 'Restarting a provisional session must not start the CLI');

  const turns = [
    { name: 'first', mode: '--session-id', prompt: 'FIXTURE_FIRST_PROMPT', answer: 'FIXTURE_FIRST_ANSWER' },
    { name: 'second', mode: '--resume', prompt: 'FIXTURE_SECOND_PROMPT', answer: 'FIXTURE_SECOND_ANSWER' },
  ];
  const expectedCalls: Call[] = [];
  const expectedReplies: typeof replies = [...replies];
  const expectedHistory: string[] = [];
  for (const { name, mode, prompt, answer } of turns) {
    const before = db.getSession(id)!.lastSeq;
    let terminal: Finished | undefined;
    const capture = (bytes: { toString(): string }) => {
      const frame = JSON.parse(bytes.toString()) as Envelope<Finished>;
      if (frame.name === 'session.claudeFinished' && frame.payload.sessionId === localId) terminal = frame.payload;
    };
    const socket = connection.ws;
    socket.on('message', capture);
    try {
      await receive(textEvent(name, prompt, topic));
      await receive(textEvent(name, prompt, topic, true));
      const finished = await until(`${name} turn finished and advanced the transcript`, () => {
        const row = db.getSession(id);
        return row && row.lastSeq > before && row.status === 'idle' && row.outcome === 'success' ? terminal : undefined;
      });
      assert.equal(finished.agent, agent);
      assert.equal(finished.generation, db.historyGeneration(id));
      assert.equal(finished.outcome, 'success');
      assert.equal(finished.startSeq, before + 1);
      assert.equal(finished.seq, (await fs.stat(transcript)).size);
    } finally {
      socket.off('message', capture);
    }
    await topics.flush();
    await topics.flush();
    expectedCalls.push({ mode, id: localId, cwd, prompt });
    expectedReplies.push({ root: topic.root, body: answer });
    expectedHistory.push(prompt, answer);
    assert.deepEqual(await calls(), expectedCalls);
    assert.deepEqual(replies, expectedReplies);
    assert.deepEqual(resultCards, [], 'A visible answer must not also be posted as a success card');
    assert.equal(db.getSession(id)!.lastSeq, (await fs.stat(transcript)).size);
    assert.deepEqual((await hub.readHistory(id)).messages.map(row => row.text), expectedHistory);
    if (name === 'first') {
      await restartNode(id);
      await receive(textEvent(name, prompt, topic, true));
      await topics.flush();
      assert.deepEqual(await calls(), expectedCalls, 'Redelivered Feishu messages are not relaunched after reconnect');
      assert.deepEqual(replies, expectedReplies, 'Reconnecting must not replay the first answer');
    }
  }
  assert.equal(topics.info(id).rootMessageId, topic.root);
  assert.equal((await fs.readFile(externalFile, 'utf8')), originalExternalFile);
  assert.doesNotMatch(JSON.stringify({ roots, patches, replies, resultCards }), /FIXTURE_HIDDEN_|FIXTURE_CLI_STDOUT/);

  const imageEvent = (retry = false) => textEvent('attachment', '', topic, retry, 'image', { image_key: imageKey });
  const priorSeq = db.getSession(id)!.lastSeq;
  await receive(imageEvent());
  await receive(imageEvent(true));
  await until('Claude attachment turn', () => {
    const row = db.getSession(id);
    return row && row.lastSeq > priorSeq && row.status === 'idle' && row.outcome === 'success' ? row : undefined;
  });
  await topics.flush();
  const imageCalls = await calls();
  assert.equal(imageCalls.length, expectedCalls.length + 1, 'An attachment-only message starts one turn');
  const imageCall = imageCalls.at(-1)!;
  assert.deepEqual(imageCalls.slice(0, -1), expectedCalls);
  assert.deepEqual(imageCall, { mode: '--resume', id: localId, cwd, prompt: imageCall.prompt });
  await expectImportedFile(cwd, imageCall.prompt, /\.png$/i, fixturePng);
  assert.deepEqual(downloads, [{ message: 'om_attachment', type: 'image', key: imageKey }]);
  assert.deepEqual(replies, [...expectedReplies, { root: topic.root, body: 'FIXTURE_ATTACHMENT_ANSWER' }]);
  assert.deepEqual((await hub.readHistory(id)).messages.map(row => row.text),
    [...expectedHistory, imageCall.prompt, 'FIXTURE_ATTACHMENT_ANSWER']);
  assert.deepEqual(resultCards, []);
  assertAttachmentsNotStored(db.db, [imageKey], [fixturePng]);

  await receive(textEvent('export', `/file ${outputName}`, topic));
  await receive(textEvent('export', `/file ${outputName}`, topic, true));
  await topics.flush();
  assert.deepEqual(uploads, [{ name: outputName, bytes: outputBytes }]);
  assert.deepEqual(outgoingFiles, [{ root: topic.root, key: outgoingKey }]);
  assert.deepEqual(await calls(), imageCalls, 'Export commands do not become CLI prompts');
  assertAttachmentsNotStored(db.db, [imageKey], [fixturePng, outputBytes]);

  await select(projectMenu, 'open_external', label => label.includes('FIXTURE_EXTERNAL_PROMPT'));
  await topics.flush();
  const externalTopic = roots.find(card => card.root === topics.info(externalId).rootMessageId);
  assert.ok(externalTopic && externalTopic !== topic);
  const beforeExternalTurns = [...replies];
  assert.deepEqual(await calls(), imageCalls, 'Opening an existing topic does not start a turn');
  const preexistingName = 'already exported.bin';
  const externalExportDir = path.join(exportRoot, agent, externalLocalId);
  await fs.mkdir(externalExportDir, { recursive: true });
  await fs.writeFile(path.join(externalExportDir, preexistingName), outputBytes);
  await receive(textEvent('external_export_before', `/file ${preexistingName}`, externalTopic));
  await topics.flush();
  assert.deepEqual(uploads.at(-1), { name: preexistingName, bytes: outputBytes });
  assert.deepEqual(outgoingFiles.at(-1), { root: externalTopic.root, key: outgoingKey });
  assert.deepEqual(await calls(), imageCalls);
  assert.deepEqual((await owners()).map(owner => owner.id), [localId], 'Opening and exporting must not store external ownership');
  assert.equal(await fs.readFile(externalFile, 'utf8'), originalExternalFile);

  const attachmentName = 'external attachment.png';
  const externalAttachment = (retry = false) => textEvent('external_attachment', '', externalTopic, retry, 'file',
    { file_key: externalFileKey, file_name: attachmentName });
  await receive(externalAttachment());
  await receive(externalAttachment(true));
  await until('first turn in external session completes', () => {
    const row = db.getSession(externalId);
    return row && row.lastSeq > Buffer.byteLength(originalExternalFile) && row.status === 'idle' && row.outcome === 'success' ? row : undefined;
  });
  await topics.flush();
  const externalCalls = await calls();
  assert.equal(externalCalls.length, imageCalls.length + 1);
  const externalCall = externalCalls.at(-1)!;
  assert.deepEqual(externalCall, { mode: '--resume', id: externalLocalId, cwd, prompt: externalCall.prompt });
  await expectImportedFile(cwd, externalCall.prompt, attachmentName, fixturePng);
  assert.deepEqual(downloads, [
    { message: 'om_attachment', type: 'image', key: imageKey },
    { message: 'om_external_attachment', type: 'file', key: externalFileKey },
  ]);
  assert.deepEqual((await owners()).map(owner => [owner.id, owner.external]), [[localId, undefined], [externalLocalId, true]]);
  assert.equal(db.getSession(externalId)?.createdAt, originalMeta.createdAt);
  assert.equal(db.getSession(externalId)?.originator, originalMeta.originator);
  assert.equal(db.historyGeneration(externalId), originalGeneration);
  assert.deepEqual(replies, [...beforeExternalTurns, { root: externalTopic.root, body: 'FIXTURE_ATTACHMENT_ANSWER' }]);
  await receive(textEvent('external_export_after', `/file ${outputName}`, externalTopic));
  await topics.flush();
  assert.deepEqual(uploads.at(-1), { name: outputName, bytes: outputBytes });
  assert.deepEqual(outgoingFiles.at(-1), { root: externalTopic.root, key: outgoingKey });

  await restartNode(id, externalId);
  await receive(externalAttachment(true));
  const externalBefore = db.getSession(externalId)!.lastSeq;
  const prompt = 'FIXTURE_EXTERNAL_FOLLOWUP';
  await receive(textEvent('external_followup', prompt, externalTopic));
  await until('external continuation after reconnect', () => {
    const row = db.getSession(externalId);
    return row && row.lastSeq > externalBefore && row.status === 'idle' && row.outcome === 'success' ? row : undefined;
  });
  await topics.flush();
  assert.deepEqual(await calls(), [...externalCalls, { mode: '--resume', id: externalLocalId, cwd, prompt }]);
  assert.equal(topics.info(externalId).rootMessageId, externalTopic.root);
  assert.equal(db.getSession(externalId)?.originator, originalMeta.originator);
  assert.equal(db.historyGeneration(externalId), originalGeneration);
  assert.equal((await fs.readFile(externalFile, 'utf8')).slice(0, originalExternalFile.length), originalExternalFile);
  assert.deepEqual((await hub.readHistory(externalId)).messages.map(row => row.text),
    [...externalHistory, externalCall.prompt, 'FIXTURE_ATTACHMENT_ANSWER', prompt, 'FIXTURE_EXTERNAL_FOLLOWUP_ANSWER']);
  assert.deepEqual(replies.slice(beforeExternalTurns.length), [
    { root: externalTopic.root, body: 'FIXTURE_ATTACHMENT_ANSWER' },
    { root: externalTopic.root, body: 'FIXTURE_EXTERNAL_FOLLOWUP_ANSWER' },
  ]);

  const replacement = `${externalFile}.replacement`;
  await fs.writeFile(replacement, originalExternalFile + duplicateRow);
  await fs.rename(replacement, externalFile);
  await until('replaced external history is read-only', () => db.getSession(externalId)?.controls?.send === false);
  assert.notEqual(db.historyGeneration(externalId), originalGeneration);
  await assert.rejects(hub.sendToSession(externalId, 'FIXTURE_DO_NOT_SEND', 'feishu'), /\u53ea\u8bfb/);
  assert.deepEqual(await calls(), [...externalCalls, { mode: '--resume', id: externalLocalId, cwd, prompt }]);
});
