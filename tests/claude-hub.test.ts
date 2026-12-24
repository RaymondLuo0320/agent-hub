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
import { envelope, type NodeClaudeFinishedPayload, type SessionMeta } from '../shared/types.ts';

type Card = { header: { title: { content: string } }; body: { elements: {
  tag: string; text: { content: string }; behaviors?: { value: { token: string; command: string } }[];
}[] } };

test('Claude Hub gates Feishu create and sends separately, and completes turns without advancing history', { timeout: 10000 }, async t => {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const agent = 'claude-code';
  const device = { name: 'Fixture', platform: 'linux', adapters: [agent] };
  const { deviceId, token } = db.exchangePairCode(db.createPairCode(), device)!;
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${deviceId}&token=${token}`);
  t.after(async () => {
    const peer = hub.nodes.get(deviceId)?.ws;
    const disconnected = peer && peer.readyState !== WebSocket.CLOSED ? once(peer, 'close') : undefined;
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = once(ws, 'close');
      ws.terminate();
      await closed;
    }
    await disconnected;
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  const cwd = '/fixture/project';
  const gone = '/fixture/unavailable';
  const generation = 'fixture-generation';
  const external = 'old';
  const managed = 'new';
  const controls = (send: boolean, create: boolean) => ({ send, create, stop: false, model: false });
  const sendFrame = (frame: unknown) => ws.send(JSON.stringify(frame));
  const send = (name: string, payload: unknown) => sendFrame(envelope(name, payload));
  const upsert = (localId: string, path: string, flags?: SessionMeta['controls'], baseline = false, title = localId) => {
    send('session.upsert', { generation, baseline, session: { agent, localId, cwd: path,
      title, status: 'idle', createdAt: 1, updatedAt: 2, lastSeq: 0, controls: flags } });
  };
  const settle = async () => { const pong = once(ws, 'pong'); ws.ping(); await pong; };
  const calls: { name: string; payload: Record<string, unknown> }[] = [];
  ws.on('message', raw => {
    const request = JSON.parse(raw.toString());
    calls.push(request);
    let result: unknown;
    if (request.name === 'session.create') {
      upsert(managed, cwd, controls(true, true), true);
      result = { localId: managed };
    } else if (request.name === 'session.send') {
      send('session.status', { agent, sessionId: request.payload.sessionId, status: 'running' });
      result = { delivery: 'accepted' };
    } else if (request.name === 'session.feishuExport') {
      result = { content: Buffer.from([0, 255, 128]).toString('base64') };
    } else if (request.name === 'session.history') result = { generation, throughSeq: 0, hasMore: false, messages: [] };
    send('ack', { ok: true, for: request.id, result });
  });
  await once(ws, 'open');
  send('hello', { history: true, device });
  upsert(external, cwd);
  const longTitle = '长会话名'.repeat(30);
  upsert('missing', gone, controls(false, false), false, longTitle);
  await settle();

  const chat = 'oc_fixture';
  const cfg = { appId: 'cli_fixture', owner: 'ou_fixture' };
  const cards: { root: string; card: Card }[] = [];
  const replies: { root: string; text: string }[] = [];
  const outcomes: string[] = [];
  const latestCard = new Map<string, Card>();
  const reactions = new Map<string, string>();
  const files: { root: string; key: string }[] = [];
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `root-${cards.length}`;
      cards.push({ root, card: card as Card });
      latestCard.set(root, card as Card);
      return { root, chat, thread: `thread-${root}` };
    },
    async updateRoot(root, card) { latestCard.set(root, card as Card); },
    async reply(root, text) { replies.push({ root, text }); },
    async replyCard(_root, card) { outcomes.push((card as Card).body.elements[0].text.content); },
    async uploadFile(name, bytes) {
      assert.equal(name, 'fixture.zip');
      assert.deepEqual(bytes, Buffer.from([0, 255, 128]));
      return 'file_fixture';
    },
    async replyFile(root, key) { files.push({ root, key }); },
    async addReaction(message, emoji) { reactions.set(message, emoji); return emoji; },
    async removeReaction(message) { reactions.delete(message); },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  hub.observeSessions(change => topics.observe(change));
  let event = 0;
  const text = (text: string, root?: string) => {
    const message = `text-${++event}`;
    return dm.dispatch({ kind: 'text', eventId: message, message, chat, text,
      root, thread: root ? `thread-${root}` : undefined, related: !!root });
  };
  const last = () => cards.at(-1)!;
  const labels = (card = last().card) => card.body.elements.filter(e => e.tag === 'button').map(e => e.text.content);
  const select = (label: string, menu = last()) => {
    const button = menu.card.body.elements.find(e => e.tag === 'button' && e.text.content === label);
    assert.ok(button, `Missing menu choice ${label}`);
    return dm.dispatch({ kind: 'action', eventId: `select-${++event}`, root: menu.root, chat,
      action: 'select', token: button.behaviors![0].value.token });
  };
  const create = '在此设备和项目新建会话';
  const projects = 'Fixture - Claude Code · 在线 · 可新建';
  const longLabel = `${longTitle.slice(0, 75)} · 只读`;
  await text('/recent');
  assert.ok(labels().includes(longLabel));
  await text('/devices');
  assert.deepEqual(labels(), ['Fixture - Claude Code · 在线 · 只读']);
  upsert(external, cwd, controls(false, true));
  await settle();
  await text('/devices');
  assert.deepEqual(labels(), [projects]);
  const deviceMenu = last();
  await select(projects);
  await select('unavailable · Fixture · Claude Code');
  assert.deepEqual(labels(), [longLabel]);
  await select(projects, deviceMenu);
  const projectsMenu = last();
  await select('project · Fixture · Claude Code');
  assert.ok(labels().includes('old · Fixture · Claude Code · project · 只读'));
  const stale = last();
  upsert(external, cwd, controls(false, false));
  await settle();
  await select(create, stale);
  assert.equal(last().card.header.title.content, '暂不能新建会话');
  assert.ok(!calls.some(call => call.name === 'session.create'));
  upsert(external, cwd, controls(false, true));
  await settle();
  await select('project · Fixture · Claude Code', projectsMenu);
  await assert.rejects(hub.createSession({ deviceId, agent, cwd, prompt: 'not forwarded' }), /话题/);
  await select(create);
  assert.deepEqual(calls.filter(call => call.name === 'session.create').map(call => call.payload), [{ deviceId, agent, cwd }]);
  await topics.flush();
  const id = db.resolveNodeSession(deviceId, managed, agent)!;
  const previous = db.resolveNodeSession(deviceId, external, agent)!;
  const root = topics.info(id).rootMessageId!;
  assert.deepEqual(labels(latestCard.get(root)), ['查看最近对话']);
  assert.ok(replies.some(reply => reply.root === root && reply.text.includes('第一条消息')));
  assert.ok(!calls.some(call => call.name === 'session.history'));
  await assert.rejects(hub.sendToSession(previous, 'not forwarded', 'feishu'), /只读/);
  await assert.rejects(hub.sendToSession(id, 'not forwarded', 'web'), /只读/);
  await assert.rejects(hub.stopSession(id), /不支持远程停止/);
  await assert.rejects(hub.readFeishuExport(previous, 'fixture.zip'), /不支持文件导出/);
  await text('/file fixture.zip', root);
  await dm.dispatch({ kind: 'action', eventId: `action-${++event}`, action: 'stop', root, chat });
  await topics.flush();
  await topics.flush();
  assert.ok(!calls.some(call => ['session.cancel', 'session.send'].includes(call.name)));
  assert.deepEqual(calls.filter(call => call.name === 'session.feishuExport').map(call => call.payload),
    [{ sessionId: managed, agent, name: 'fixture.zip' }]);
  assert.deepEqual(files, [{ root, key: 'file_fixture' }]);

  const finished = (options?: Partial<NodeClaudeFinishedPayload>) => envelope('session.claudeFinished',
    { sessionId: managed, agent, generation, outcome: 'failure', startSeq: 1, seq: 1, ...options });
  hub.watchTopic(previous, true);
  sendFrame(finished({ sessionId: external }));
  sendFrame(finished({ generation: 'stale' }));
  await settle();
  assert.equal(db.getSession(previous)?.status, 'idle');
  assert.equal(db.getSession(id)?.status, 'idle');
  for (const prompt of ['first synthetic prompt', 'second synthetic prompt']) {
    await text(prompt, root);
    assert.equal(db.getSession(id)?.status, 'running');
    assert.ok(reactions.size);
    const finish = finished();
    sendFrame(finish);
    sendFrame(finish);
    await settle();
    await topics.flush();
    assert.equal(db.getSession(id)?.status, 'error');
    assert.equal(db.getSession(id)?.outcome, 'failure');
    assert.equal(db.getSession(id)?.lastSeq, 0);
    assert.equal(reactions.size, 0);
  }
  assert.deepEqual(outcomes, ['执行失败', '执行失败']);
  const prompt = 'third synthetic prompt';
  await text(prompt, root);
  send('session.append', { sessionId: managed, agent, generation, lastSeq: 2, messages: [
    { sessionId: managed, seq: 1, time: 4, kind: 'user', role: 'user', text: prompt },
    { sessionId: managed, seq: 2, time: 5, kind: 'assistant', role: 'assistant', text: 'synthetic answer' },
  ] });
  sendFrame(finished({ outcome: 'success', seq: 2 }));
  await settle();
  await topics.flush();
  assert.equal(db.getSession(id)?.status, 'idle');
  assert.equal(db.getSession(id)?.outcome, 'success');
  assert.equal(db.getSession(id)?.lastSeq, 2);
  assert.deepEqual(outcomes, ['执行失败', '执行失败']);
  assert.deepEqual(replies.filter(reply => reply.text === 'synthetic answer'), [{ root, text: 'synthetic answer' }]);
  assert.deepEqual(calls.filter(call => call.name === 'session.send').map(call => call.payload.sessionId), [managed, managed, managed]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reactions.size, 0);

  topics.setMode(id, 'unbound');
  sendFrame(finished({ startSeq: 3, seq: 3 }));
  await settle();
  assert.equal(db.getSession(id)?.outcome, 'success');
  assert.equal(db.getSession(id)?.lastSeq, 2);
});
