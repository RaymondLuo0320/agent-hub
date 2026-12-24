import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import type { FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';
import { envelope, type Envelope, type NodeHermesFinishedPayload, type SessionMeta } from '../shared/types.ts';

test('Hermes Hub routes text and verified files to the current Feishu topic only', { timeout: 10_000 }, async t => {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const agent = 'hermes';
  const device = { name: 'Fixture', platform: 'linux', adapters: [agent] };
  const { deviceId, token } = db.exchangePairCode(db.createPairCode(), device)!;
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${deviceId}&token=${token}`);
  t.after(async () => {
    const node = hub.nodes.get(deviceId)?.ws;
    const disconnected = node && node.readyState !== WebSocket.CLOSED ? once(node, 'close') : undefined;
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = once(ws, 'close');
      ws.terminate();
      await closed;
    }
    await disconnected;
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  const generation = 'generation-a';
  const cwd = '/fixture/project';
  const localId = 'hermes-cli';
  const botId = 'hermes-bot';
  const exportId = 'verified-export-fixture';
  const exportDir = `/fixture/exports/hermes/${localId}/${exportId}`;
  const fileBytes = Buffer.from([0, 254, 127, 33]);
  const artifact = Buffer.from('verified result');
  const sendFrame = (frame: Envelope) => ws.send(JSON.stringify(frame));
  const send = (name: string, payload: unknown) => sendFrame(envelope(name, payload));
  const settle = async () => { const pong = once(ws, 'pong'); ws.ping(); await pong; };
  const upsert = (localId: string, controls: SessionMeta['controls'], gen = generation, status: SessionMeta['status'] = 'idle') =>
    send('session.upsert', { generation: gen, baseline: true, session: {
      localId, agent, cwd, title: localId, status, createdAt: 1, updatedAt: 2, lastSeq: 0, controls,
    } });
  const requests: Envelope<Record<string, unknown>>[] = [];
  let acknowledge = true;
  ws.on('message', bytes => {
    const request = JSON.parse(bytes.toString());
    requests.push(request);
    let result: unknown;
    if (request.name === 'session.history') {
      const gen = db.historyGeneration(db.resolveNodeSession(deviceId, request.payload.sessionId, agent)!);
      result = { generation: gen, throughSeq: 0, hasMore: false, messages: [] };
    } else if (request.name === 'session.send' && acknowledge) {
      send('session.status', { sessionId: request.payload.sessionId, agent, status: 'running' });
      result = { delivery: 'accepted' };
    } else if (request.name === 'session.feishuImport.open') result = { transferId: 'input' };
    else if (request.name === 'session.feishuImport.finish') {
      result = { path: `${cwd}/.agenthub/inbox/hermes/${localId}/fixture/sample.zip`, exportDir, exportId };
    } else if (request.name === 'session.feishuExport.open') result = { transferId: 'output', size: artifact.length };
    else if (request.name === 'session.feishuExport.read') {
      result = { done: true, content: artifact.toString('base64') };
    }
    send('ack', { for: request.id, ok: true, result });
  });
  await once(ws, 'open');
  send('hello', { history: true, feishuChunks: true, device });
  upsert(localId, { send: true, stop: true, model: true, create: true });
  upsert(botId, { send: false, stop: false, model: false });
  await settle();
  const id = db.resolveNodeSession(deviceId, localId, agent)!;
  const readOnlyId = db.resolveNodeSession(deviceId, botId, agent)!;
  assert.deepEqual(db.getSession(id)?.controls, { send: true, stop: false, model: false });
  assert.equal(hub.canResumeHermes(deviceId, cwd), true);
  await assert.rejects(hub.sendToSession(id, 'no web', 'web', generation), /\u53ea\u8bfb/);
  await assert.rejects(hub.sendToSession(id, 'missing generation', 'feishu'), /\/recent/);
  await assert.rejects(hub.sendToSession(id, 'stale generation', 'feishu', 'stale'), /\/recent/);
  await assert.rejects(hub.sendToSession(readOnlyId, 'not a CLI session', 'feishu', generation), /\u53ea\u8bfb/);
  await assert.rejects(hub.createSession({ deviceId, agent, cwd }), /\u53ea\u8bfb/);
  await assert.rejects(hub.stopSession(id), /\u4e0d\u652f\u6301/);
  await assert.rejects(hub.readFeishuExport(id, 'artifact.zip'), /\u5df2\u786e\u8ba4/);
  await assert.rejects(hub.readFeishuExport(readOnlyId, 'artifact.zip'), /\u4e0d\u652f\u6301/);
  await assert.rejects(hub.writeFeishuImport(id, 'stale', 'artifact.zip', 'file', fileBytes), /\u9644\u4ef6/);
  await assert.rejects(hub.writeFeishuImport(readOnlyId, generation, 'artifact.zip', 'file', fileBytes), /\u9644\u4ef6/);
  assert.ok(!requests.some(request => request.name === 'session.send'));

  type Card = { body: { elements: { text: { content: string } }[] } };
  const roots: { root: string; card: Card }[] = [];
  const messages: { root: string; text: string }[] = [];
  const resultCards: { root: string; card: Card }[] = [];
  const downloads: string[] = [];
  const uploads: { name: string; bytes: Buffer }[] = [];
  const files: { root: string; key: string }[] = [];
  const reactions = new Map<string, string>();
  const chat = 'oc_fixture';
  const conf = { appId: 'cli_fixture', owner: 'ou_fixture' };
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `om_root_${roots.length}`;
      roots.push({ root, card: card as Card });
      return { root, thread: `thread-${root}`, chat };
    },
    async updateRoot() {},
    async reply(root, text) { messages.push({ root, text }); },
    async replyCard(root, card) { resultCards.push({ root, card: card as Card }); },
    async addReaction(message, emoji) { reactions.set(message, emoji); return emoji; },
    async removeReaction(message) { reactions.delete(message); },
    async downloadResource(message) { downloads.push(message); return fileBytes; },
    async uploadFile(name, bytes) { uploads.push({ name, bytes }); return 'uploaded'; },
    async replyFile(root, key) { files.push({ root, key }); },
  };
  const topics = new FeishuTopics(db, hub, transport, conf);
  const dm = new FeishuDM(db, hub, topics, transport, conf);
  hub.observeSessions(change => topics.observe(change));
  const text = (message: string, text: string, root?: string, attachments?: [{ type: 'file'; key: string; name: string }]) =>
    dm.dispatch({ kind: 'text', eventId: message, message, chat, text,
      root, thread: root ? `thread-${root}` : undefined, related: !!root, attachments });
  const flush = async () => { for (let i = 0; i < 5; i++) await topics.flush(); };
  await text('devices-menu', '/devices');
  assert.match(JSON.stringify(roots.at(-1)?.card), /\u53ef\u7eed\u804a/);
  await text('open-cli', `/open ${id}`);
  await text('open-bot', `/open ${readOnlyId}`);
  await flush();
  const root = topics.info(id).rootMessageId!;
  const readOnlyRoot = topics.info(readOnlyId).rootMessageId!;
  assert.notEqual(root, readOnlyRoot);
  assert.doesNotMatch(JSON.stringify(roots.find(item => item.root === root)?.card), /\u7eaf\u6587\u672c/);
  assert.match(JSON.stringify(roots.find(item => item.root === readOnlyRoot)?.card), /\u53ea\u8bfb/);
  await text('readonly', 'not routed', readOnlyRoot);
  await text('file', '/file artifact.zip', root);
  await text('readonly-attachment', 'contains a file', readOnlyRoot, [{ type: 'file', key: 'fixture', name: 'sample.zip' }]);
  await text('unbound-attachment', 'contains a file', undefined, [{ type: 'file', key: 'fixture', name: 'sample.zip' }]);
  await flush();
  assert.ok(messages.some(message => message.root === readOnlyRoot && message.text.includes('/recent')));
  assert.deepEqual(downloads, []);
  assert.ok(!requests.some(request => request.name === 'session.send' || request.name.startsWith('session.feishu')));

  const finish = (options?: Partial<NodeHermesFinishedPayload>) => envelope('session.hermesFinished',
    { sessionId: localId, agent, generation, outcome: 'unverifiable', startSeq: 1, seq: 1, ...options });
  sendFrame(finish({ generation: 'stale' }));
  sendFrame(finish({ startSeq: 0 }));
  sendFrame(finish({ sessionId: botId }));
  sendFrame({ ...finish(), name: 'session.claudeFinished' });
  await settle();
  assert.equal(db.getSession(id)?.outcome, undefined);
  assert.equal(db.getSession(readOnlyId)?.outcome, undefined);

  await text('first', 'first prompt', root);
  await text('first', 'retry same event', root);
  assert.equal(db.getSession(id)?.status, 'running');
  const first = finish();
  sendFrame(first);
  sendFrame(first);
  await settle();
  await flush();
  assert.equal(db.getSession(id)?.status, 'error');
  assert.equal(db.getSession(id)?.outcome, 'unverifiable');
  assert.equal(db.getSession(id)?.lastSeq, 0);
  assert.equal(resultCards.length, 1);
  assert.equal(resultCards[0].root, root);
  assert.match(JSON.stringify(resultCards[0].card), /\/recent/);
  assert.equal(reactions.size, 0);

  const secondPrompt = 'second prompt';
  await text('second', secondPrompt, root);
  send('session.append', { sessionId: localId, agent, generation, lastSeq: 2, messages: [
    { sessionId: localId, seq: 1, kind: 'user', role: 'user', time: 1, text: secondPrompt },
    { sessionId: localId, seq: 2, kind: 'assistant', role: 'assistant', time: 2, text: 'answer' },
  ] });
  sendFrame(finish({ seq: 2, outcome: 'success' }));
  sendFrame(first);
  await settle();
  await flush();
  assert.equal(db.getSession(id)?.outcome, 'success');
  assert.equal(db.getSession(id)?.lastSeq, 2);
  assert.deepEqual(messages.filter(message => message.text === 'answer'), [{ root, text: 'answer' }]);
  assert.equal(resultCards.length, 1);

  acknowledge = false;
  await text('unknown', 'unknown delivery', root);
  await text('unknown', 'redelivery must not retry', root);
  await flush();
  assert.equal(messages.filter(message => message.root === root && message.text.includes('/recent')).length, 1);
  assert.equal(reactions.size, 0);

  acknowledge = true;
  await text('replaced', 'prompt before replacement', root);
  sendFrame(finish({ startSeq: 3, seq: 3 }));
  upsert(localId, { send: false, model: false, stop: false }, 'generation-b');
  sendFrame(finish({ startSeq: 3, seq: 3, outcome: 'success' }));
  await settle();
  await flush();
  assert.equal(db.historyGeneration(id), 'generation-b');
  assert.equal(db.getSession(id)?.outcome, undefined);
  assert.equal(db.getSession(id)?.lastSeq, 0);
  assert.equal(resultCards.length, 2, 'A no-retry notice must survive immediate history replacement');
  assert.equal(resultCards[1].root, root);
  assert.match(JSON.stringify(resultCards[1].card), /\/recent/);
  assert.deepEqual(requests.filter(request => request.name === 'session.send').map(request => request.payload),
    ['first prompt', secondPrompt, 'unknown delivery', 'prompt before replacement']
      .map(text => ({ sessionId: localId, agent, generation, source: 'feishu', text })));
  assert.equal(topics.info(id).rootMessageId, root);

  const currentGeneration = 'generation-c';
  upsert(localId, { send: true, model: false, stop: false }, currentGeneration);
  await settle();
  const attachment = [{ type: 'file' as const, key: 'fixture', name: 'sample.zip' }] satisfies Parameters<typeof text>[3];
  await text('attachment', 'contains a file', root, attachment);
  await text('attachment', 'duplicate event', root, attachment);
  await text('early-export', '/file artifact.zip', root);
  await flush();
  assert.deepEqual(downloads, ['attachment']);
  assert.deepEqual(files, []);
  assert.deepEqual(requests.filter(request => request.name.startsWith('session.feishu')).map(({ name, payload }) => ({ name, payload })), [
    { name: 'session.feishuImport.open', payload: { sessionId: localId, agent, generation: currentGeneration, name: 'sample.zip', type: 'file' } },
    { name: 'session.feishuImport.write', payload: { transferId: 'input', content: fileBytes.toString('base64') } },
    { name: 'session.feishuImport.finish', payload: { transferId: 'input' } },
  ]);
  const prompt = requests.filter(request => request.name === 'session.send').at(-1)?.payload;
  assert.ok(prompt);
  assert.equal(prompt.exportId, exportId);
  assert.equal(prompt.generation, currentGeneration);
  assert.equal(prompt.source, 'feishu');
  assert.equal(prompt.sessionId, localId);
  assert.ok(String(prompt.text).startsWith('contains a file\n\n'));
  assert.ok(String(prompt.text).includes(`${cwd}/.agenthub/inbox/hermes/${localId}/fixture/sample.zip`));
  assert.ok(String(prompt.text).endsWith(exportDir));

  sendFrame(finish({ generation: currentGeneration, outcome: 'success', seq: 2, exportId }));
  await settle();
  assert.equal(hub.hermesFeishuExportId(id), undefined, 'A terminal receipt cannot attest history that has not been verified');
  send('session.append', { sessionId: localId, agent, generation: currentGeneration, lastSeq: 2, messages: [
    { sessionId: localId, seq: 1, kind: 'user', role: 'user', time: 1, text: prompt.text },
    { sessionId: localId, seq: 2, kind: 'assistant', role: 'assistant', time: 2, text: 'artifact ready' },
  ] });
  sendFrame(finish({ generation: currentGeneration, outcome: 'success', seq: 2, exportId }));
  await settle();
  assert.equal(hub.hermesFeishuExportId(id), exportId);
  await text('file-in-wrong-topic', '/file artifact.zip', readOnlyRoot);
  await text('verified-export', '/file artifact.zip', root);
  await text('verified-export', '/file artifact.zip', root);
  await flush();
  assert.deepEqual(uploads, [{ name: 'artifact.zip', bytes: artifact }]);
  assert.deepEqual(files, [{ root, key: 'uploaded' }]);
  assert.deepEqual(requests.filter(request => request.name.startsWith('session.feishuExport')).map(({ name, payload }) => ({ name, payload })), [
    { name: 'session.feishuExport.open', payload: { sessionId: localId, agent, name: 'artifact.zip', exportId, generation: currentGeneration } },
    { name: 'session.feishuExport.read', payload: { transferId: 'output' } },
  ]);
  await text('retired-export', '/file artifact.zip', root);
  upsert(localId, { send: true, model: false, stop: false }, 'generation-d');
  await settle();
  await flush();
  assert.deepEqual(files, [{ root, key: 'uploaded' }]);
});

test('Feishu creates one empty Hermes session from a persisted choice after the matching Node baseline and ACK', { timeout: 10_000 }, async t => {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `ws://127.0.0.1:${address.port}/ws`;
  const agent = 'hermes';
  const device = { name: 'Linux', platform: 'linux', adapters: [agent] };
  const { deviceId, token } = db.exchangePairCode(db.createPairCode(), device)!;
  const sockets: WebSocket[] = [];
  const closing = (ws?: WebSocket) => ws && ws.readyState !== WebSocket.CLOSED ? once(ws, 'close') : undefined;
  const disconnect = async (ws: WebSocket, peer?: WebSocket) => {
    const closed = closing(ws);
    const peerClosed = closing(peer);
    if (ws.readyState === WebSocket.OPEN) ws.close();
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    await Promise.all([closed, peerClosed]);
  };
  t.after(async () => {
    const peersClosed = [...hub.wssNodes.clients, ...hub.wssClients.clients].map(closing);
    await Promise.all([...sockets.map(ws => disconnect(ws)), ...peersClosed]);
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  const cwd = '/work/cli';
  const readOnlyCwd = '/work/automations';
  const generation = 'empty-generation';
  const project = { deviceId, agent, cwd };
  const requests: { id: string; name: string; payload: Record<string, string> }[] = [];
  type Mode = 'wrong-id' | 'wrong-agent' | 'wrong-cwd' | 'wrong-generation' | 'wrong-upsert-cwd'
    | 'readonly' | 'nonempty' | 'no-baseline' | 'ack-first' | 'no-upsert' | 'held' | 'success';
  let mode: Mode = 'success';
  let hold: () => void = () => assert.fail('Unexpected held request');
  const connectNode = async (enabled: boolean) => {
    const ws = new WebSocket(`${base}/node?deviceId=${deviceId}&token=${token}`);
    sockets.push(ws);
    const send = (name: string, payload: unknown) => ws.send(JSON.stringify(envelope(name, payload)));
    const settle = async () => { const pong = once(ws, 'pong'); ws.ping(); await pong; };
    const upsert = (localId: string, dir: string, options: { originator?: string; send?: boolean; lastSeq?: number; baseline?: boolean } = {}) => {
      const { originator = 'cli', send: writable = true, lastSeq = 0, baseline = true } = options;
      send('session.upsert', { generation, baseline, session: { localId, agent, cwd: dir,
        title: localId, originator, status: 'idle', createdAt: 1, updatedAt: 2, lastSeq,
        controls: { send: writable, stop: false, model: false } } });
    };
    const seed = async () => {
      upsert('earlier-cli', cwd);
      upsert('bot', readOnlyCwd, { originator: 'bot', send: false });
      upsert('cron', readOnlyCwd, { originator: 'cron', send: false });
      await settle();
    };
    ws.on('message', bytes => {
      const request = JSON.parse(bytes.toString());
      requests.push(request);
      const ack = (result?: unknown) => send('ack', { for: request.id, ok: true, result });
      if (request.name === 'session.send') { ack({ delivery: 'accepted' }); return; }
      if (request.name !== 'session.create') { ack(); return; }
      const { localId } = request.payload;
      if (mode === 'held') { hold(); return; }
      const result = {
        localId: mode === 'wrong-id' ? 'earlier-cli' : localId,
        cwd: mode === 'wrong-cwd' ? readOnlyCwd : cwd,
        agent: mode === 'wrong-agent' ? 'codex' : agent,
        generation: mode === 'wrong-generation' ? 'unknown' : generation,
      };
      if (mode === 'ack-first') ack(result);
      if (mode !== 'no-upsert') upsert(localId, mode === 'wrong-upsert-cwd' ? readOnlyCwd : cwd, {
        send: mode !== 'readonly', lastSeq: mode === 'nonempty' ? 1 : 0, baseline: mode !== 'no-baseline',
      });
      if (mode !== 'ack-first') ack(result);
    });
    await once(ws, 'open');
    send('hello', { history: true, device, ...(enabled && { hermesCreate: true }) });
    await settle();
    return { ws, settle, seed, send, upsert };
  };

  type Card = { header: { title: { content: string } }; body: { elements: {
    tag: string; text: { content: string }; behaviors?: { value: { token: string } }[];
  }[] } };
  const cards: { root: string; card: Card }[] = [];
  const replies: { root: string; text: string }[] = [];
  const cfg = { appId: 'cli_fixture', owner: 'ou_fixture' };
  const chat = 'oc_fixture';
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `om_${cards.length}`;
      cards.push({ root, card: card as Card });
      return { root, chat, thread: `thread-${root}` };
    },
    async updateRoot() {},
    async reply(root, text) { replies.push({ root, text }); },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  let dm = new FeishuDM(db, hub, topics, transport, cfg);
  let event = 0;
  const text = (text: string, root?: string) => {
    const message = `om_in_${++event}`;
    return dm.dispatch({ kind: 'text', eventId: message, message, chat, root, related: !!root,
      thread: root ? `thread-${root}` : undefined, text });
  };
  const last = () => cards.at(-1)!;
  const buttons = (menu = last()) => menu.card.body.elements.filter(element => element.tag === 'button');
  const labels = () => buttons().map(element => element.text.content);
  const title = () => last().card.header.title.content;
  const tokenFor = (label: string, menu = last()) => {
    const element = buttons(menu).find(candidate => candidate.text.content === label);
    assert.ok(element, `Missing menu choice ${label}`);
    return element.behaviors![0].value.token;
  };
  const select = (label: string, menu = last()) =>
    dm.dispatch({ kind: 'action', eventId: `action-${++event}`, chat, root: menu.root, action: 'select', token: tokenFor(label, menu) });
  const creates = () => requests.filter(request => request.name === 'session.create');
  const sessionFor = (localId: string) => db.resolveNodeSession(deviceId, localId, agent);
  const createLabel = '在此设备和项目新建会话';
  const projectLabel = 'cli · Linux · Hermes';
  const showProject = async () => { await text('/new'); await select(projectLabel); return last(); };

  const old = await connectNode(false);
  await old.seed();
  await text('/devices');
  assert.deepEqual(labels(), ['Linux - Hermes · 在线 · 可续聊']);
  await showProject();
  assert.match(last().card.body.elements[0].text.content, /可续聊/);
  assert.ok(!labels().includes(createLabel));
  assert.equal(hub.canCreateHermes(deviceId, cwd), false);
  await disconnect(old.ws, hub.nodes.get(deviceId)?.ws);

  const first = await connectNode(true);
  assert.equal(hub.canCreateHermes(deviceId, cwd), false, 'Cached eligibility must not follow a new connection');
  await first.seed();
  await text('/devices');
  assert.deepEqual(labels(), ['Linux - Hermes · 在线 · 可新建']);
  await text('/projects');
  await select('automations · Linux · Hermes');
  assert.match(last().card.body.elements[0].text.content, /只读/);
  assert.deepEqual(labels().sort(), ['bot · Linux · Hermes · automations · 只读', 'cron · Linux · Hermes · automations · 只读']);
  assert.equal(hub.canCreateHermes(deviceId, readOnlyCwd), false);
  await showProject();
  const stale = last();
  await disconnect(first.ws, hub.nodes.get(deviceId)?.ws);
  await text('/devices');
  assert.deepEqual(labels(), ['Linux - Hermes · 离线 · 只读']);
  await select(createLabel, stale);
  assert.equal(title(), '暂不能新建会话');
  assert.deepEqual(creates(), []);

  const next = await connectNode(true);
  await next.seed();
  const fixed = { source: 'feishu' as const, localId: '20261221_010101_abcdef' };
  const web = new WebSocket(`${base}/client?token=${encodeURIComponent(process.env.AGENTHUB_USER_TOKEN ?? 'dev-token')}`);
  sockets.push(web);
  await once(web, 'open');
  const reply = once(web, 'message');
  web.send(JSON.stringify(envelope('session.create', { ...project, ...fixed }, 'command')));
  assert.equal(JSON.parse(String((await reply)[0])).name, 'error');
  await assert.rejects(hub.createSession({ ...project, ...fixed }), /只读/);
  await assert.rejects(hub.createSession({ ...project, prompt: 'do not send' }, fixed), /第一条消息/);
  next.upsert(fixed.localId, cwd);
  await next.settle();
  await assert.rejects(hub.createSession(project, fixed), /未确认新会话/);
  assert.deepEqual(creates(), []);

  const failures: Mode[] = ['wrong-id', 'wrong-agent', 'wrong-cwd', 'wrong-generation', 'wrong-upsert-cwd',
    'readonly', 'nonempty', 'no-baseline', 'ack-first', 'no-upsert'];
  for (const refusal of failures) {
    mode = refusal;
    const menu = await showProject();
    await select(createLabel, menu);
    await next.settle();
    assert.equal(title(), '新建结果未确认', refusal);
    const { localId } = creates().at(-1)!.payload;
    assert.equal(topics.info(sessionFor(localId) ?? localId).state, 'unbound', refusal);
    const count = creates().length;
    await select(createLabel, menu);
    assert.equal(creates().length, count, 'A different click event still cannot reuse the choice');
  }

  assert.equal(topics.info(sessionFor('earlier-cli')!).state, 'unbound');
  mode = 'held';
  const reconnectMenu = await showProject();
  const received = new Promise<void>(resolve => { hold = resolve; });
  const pending = select(createLabel, reconnectMenu);
  await received;
  const request = creates().at(-1)!;
  const replacement = await connectNode(true);
  replacement.upsert(request.payload.localId, cwd);
  replacement.send('ack', { for: request.id, ok: true, result: { localId: request.payload.localId, cwd, agent, generation } });
  await replacement.settle();
  await pending;
  assert.equal(title(), '新建结果未确认');
  assert.equal(topics.info(sessionFor(request.payload.localId)!).state, 'unbound');
  await replacement.seed();

  mode = 'success';
  const menu = await showProject();
  const row = db.db.prepare('SELECT choice FROM feishu_dm_choices WHERE token=?').get(tokenFor(createLabel, menu)) as { choice: string };
  const saved = JSON.parse(row.choice);
  assert.match(saved.localId, /^\d{8}_\d{6}_[a-f0-9]{6}$/);
  dm = new FeishuDM(db, hub, topics, transport, cfg);
  const before = creates().length;
  await Promise.all([select(createLabel, menu), select(createLabel, menu)]);
  assert.equal(title(), '会话已新建');
  const made = creates().slice(before);
  assert.deepEqual(made.map(call => call.payload), [{ ...project, source: 'feishu', localId: saved.localId }]);
  assert.equal(db.db.prepare('SELECT choice FROM feishu_dm_choices WHERE token=?').get(tokenFor(createLabel, menu)), undefined);
  const id = sessionFor(saved.localId)!;
  assert.equal(db.historyGeneration(id), generation);
  assert.equal(db.getSession(id)?.lastSeq, 0);
  assert.equal(topics.info(id).state, 'pending');
  await topics.flush();
  const root = topics.info(id).rootMessageId!;
  assert.ok(root);
  assert.ok(replies.some(reply => reply.root === root && reply.text.includes('第一条消息')));
  assert.deepEqual(db.db.prepare('SELECT session_id FROM feishu_topics').all(), [{ session_id: id }]);
  assert.ok(!requests.some(request => request.name === 'session.history'));
  await text('first turn', root);
  assert.deepEqual(requests.filter(request => request.name === 'session.send').map(call => call.payload),
    [{ sessionId: saved.localId, agent, generation, source: 'feishu', text: 'first turn' }]);
});
