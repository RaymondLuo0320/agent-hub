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
import { envelope, type SessionMessage, type SessionMeta } from '../shared/types.ts';

type Card = {
  header: { title: { content: string } };
  body: { elements: { tag: string; text: { content: string };
    behaviors?: { value: { command: string; token: string } }[] }[] };
};

test('Claude Code and Hermes replay in Feishu and Web without altering legacy capabilities', { timeout: 10000 }, async t => {
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  const sockets: WebSocket[] = [];
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    // The Hub's close handlers also access the DB after the client disconnects.
    const peers = [...hub.wssNodes.clients, ...hub.wssClients.clients];
    await Promise.all([...sockets, ...peers].map(ws => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const done = once(ws, 'close');
      ws.terminate();
      return done;
    }));
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });

  const chat = 'oc_fixture';
  const rootCards: { root: string; card: Card }[] = [];
  const replies: { root: string; text: string }[] = [];
  const reactions: string[] = [];
  const files: { root: string; key: string }[] = [];
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `om_${rootCards.length}`;
      rootCards.push({ root, card: card as Card });
      return { root, chat, thread: `thread_${root}` };
    },
    async updateRoot() {},
    async reply(root, text) { replies.push({ root, text }); },
    async uploadFile(name, bytes) { assert.equal(bytes.toString(), 'legacy file'); return name; },
    async replyFile(root, key) { files.push({ root, key }); },
    async addReaction(_message, emoji) { reactions.push(emoji); return 'reaction'; },
    async removeReaction() {},
  };
  const cfg = { appId: 'cli_fixture', owner: 'ou_fixture' };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  hub.observeSessions(change => topics.observe(change));

  const opened: { agent: string; name: string; label: string }[] = [
    { agent: 'dsh', name: 'dsh', label: 'DSH' },
    { agent: 'claude-code', name: 'Claude Code', label: 'Claude Code · 只读' },
    { agent: 'hermes', name: 'Hermes', label: 'Hermes · 只读' },
  ];
  const localId = 'shared';
  const cwd = '/work/example';
  const generation = 'stable';
  const makeMessage = (agent: string, seq: number): SessionMessage =>
    ({ sessionId: localId, seq, time: seq, kind: 'assistant', role: 'assistant', text: `${agent} message ${seq}` });
  const pair = async (name: string, platform: string, adapters: string[]) => {
    const { deviceId, token } = db.exchangePairCode(db.createPairCode(), { name, platform, adapters })!;
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${deviceId}&token=${token}`);
    sockets.push(ws);
    const requests: { name: string; payload: any }[] = [];
    const send = (name: string, payload: unknown) => ws.send(JSON.stringify(envelope(name, payload)));
    ws.on('message', data => {
      const request = JSON.parse(data.toString());
      requests.push(request);
      const { agent, beforeSeq } = request.payload;
      const result = {
        'session.history': { generation, messages: [makeMessage(agent, beforeSeq ? 1 : 2)], throughSeq: 2, hasMore: !beforeSeq },
        'session.send': { delivery: 'accepted' },
        'session.create': { localId: 'new' },
        'session.feishuExport': { content: Buffer.from('legacy file').toString('base64') },
      }[request.name as string] ?? {};
      send('ack', { for: request.id, ok: true, result });
    });
    await once(ws, 'open');
    send('hello', { history: true, device: { name, platform, adapters } });
    const settle = async () => { const pong = once(ws, 'pong'); ws.ping(); await pong; };
    const add = (agent: string, controls?: SessionMeta['controls'], originator?: string, id = localId) => {
      const session: SessionMeta = { id: 'node-local', deviceId, localId: id, agent, cwd, title: `${agent} ${id === localId ? 'example' : id}`,
        createdAt: 1, updatedAt: 2, lastSeq: 2, status: 'running', controls, originator };
      send('session.upsert', { session, generation, baseline: true });
    };
    return { deviceId, requests, send, settle, add };
  };

  const linux = await pair('Linux', 'linux', opened.map(a => a.agent));
  const windows = await pair('Windows', 'win32', ['codex', 'dsh']);
  for (const { agent } of opened) linux.add(agent, agent === 'dsh' ? { send: false, stop: true, model: false } : undefined);
  windows.add('codex', { send: false, stop: false, model: false }, 'Codex Desktop');
  windows.add('codex', { send: false, stop: false, model: false }, 'codex_work_desktop', 'work');
  windows.add('dsh');
  await Promise.all([linux.settle(), windows.settle()]);

  const token = encodeURIComponent(process.env.AGENTHUB_USER_TOKEN ?? 'dev-token');
  const web = new WebSocket(`ws://127.0.0.1:${address.port}/ws/client?token=${token}`);
  sockets.push(web);
  await once(web, 'open');
  const webRpc = (name: string, payload: unknown) => new Promise<{ name: string; payload: any }>(resolve => {
    const request = envelope(name, payload, 'command');
    const receive = (data: Buffer) => {
      const frame = JSON.parse(data.toString());
      if (frame.payload?.for !== request.id) return;
      web.off('message', receive);
      resolve(frame);
    };
    web.on('message', receive);
    web.send(JSON.stringify(request));
  });

  let event = 0;
  const dmText = (text: string) => {
    const message = `om_read_${++event}`;
    return dm.dispatch({ kind: 'text', eventId: message, message, chat, text, related: false });
  };
  const last = () => rootCards.at(-1)!;
  const contents = (from = last()) => from.card.body.elements.map(e => e.text.content);
  const buttons = (from = last()) => from.card.body.elements.filter(e => e.tag === 'button');
  const select = (label: string, from = last()) => {
    const button = buttons(from).find(element => element.text.content === label);
    assert.ok(button, `Missing ${label}`);
    return dm.dispatch({ kind: 'action', eventId: `select_${++event}`, root: from.root, chat,
      action: 'select', token: button.behaviors![0].value.token });
  };

  await dmText('/devices');
  const devices = last();
  const linuxLabels = opened.map(({ label }) => `Linux - ${label.replace(' · 只读', '')} · 在线${label.endsWith('只读') ? ' · 只读' : ''}`);
  assert.deepEqual(buttons(devices).map(element => element.text.content).sort(),
    [...linuxLabels, 'Windows - Codex · 在线', 'Windows - DSH · 在线'].sort());

  const ids = new Set<string>();
  for (const [{ agent, name }, label] of opened.map((value, index) => [value, linuxLabels[index]] as const)) {
    const id = db.resolveNodeSession(linux.deviceId, localId, agent)!;
    assert.ok(id && !ids.has(id));
    ids.add(id);
    await select(label, devices);
    await select(`example · Linux · ${name}`);
    assert.match(contents()[0], /只读/);
    assert.deepEqual(buttons().map(element => element.text.content), [`${agent} example · Linux · ${name} · example · 只读`]);
    await select(`${agent} example · Linux · ${name} · example · 只读`);
    assert.match(contents()[0], /只读/);
    assert.doesNotMatch(contents()[0], /续聊/);

    await topics.flush();
    const root = topics.info(id).rootMessageId!;
    const card = rootCards.find(item => item.root === root)!;
    assert.ok(card);
    // DSH may have capabilities independent of send. The initial card is refreshed before adding Stop.
    assert.deepEqual(buttons(card).map(element => element.behaviors![0].value.command), ['replay']);
    assert.match(contents(card).join('\n'), /只读会话/);
    assert.ok(replies.some(reply => reply.root === root && reply.text.includes(`${agent} message 2`)));
    const older = await webRpc('session.read', { sessionId: id, beforeSeq: 2 });
    assert.equal(older.name, 'ack');
    assert.deepEqual(older.payload.result.messages, [{ ...makeMessage(agent, 1), sessionId: id }]);
    await assert.rejects(hub.sendToSession(id, 'should not route', 'web'), agent === 'dsh' ? /续聊控制未配置/ : /只读/);
    if (agent !== 'dsh') {
      await assert.rejects(hub.createSession({ deviceId: linux.deviceId, agent, cwd }), /只读/);
      await assert.rejects(hub.stopSession(id), /不支持远程停止/);
      assert.equal((await webRpc('session.selectModel', { sessionId: id })).name, 'error');
    }
    const message = `om_read_${++event}`;
    await dm.dispatch({ kind: 'text', eventId: message, message, chat, root, related: true, thread: `thread_${root}`,
      text: 'do not send' });
    await dm.dispatch({ kind: 'action', eventId: `stop_${++event}`, chat, root, action: 'stop' });
    for (let count = 0; count < 2; count++) await topics.flush();
    assert.equal(replies.filter(reply => reply.root === root && reply.text.includes('此会话只读')).length, agent === 'dsh' ? 1 : 2);

    if (agent === 'dsh') {
      assert.ok(replies.some(reply => reply.root === root && reply.text === '设备已确认停止请求。'));
      assert.ok(linux.requests.some(request => request.name === 'session.cancel' && request.payload.agent === agent));
      assert.equal((await hub.createSession({ deviceId: linux.deviceId, agent, cwd })).localId, 'new');
      assert.equal((await webRpc('session.selectModel', { sessionId: id })).name, 'ack');
      assert.ok(linux.requests.some(request => request.name === 'session.selectModel' && request.payload.agent === agent));
      const file = `om_read_${++event}`;
      await dm.dispatch({ kind: 'text', eventId: file, message: file, chat, root, related: true, thread: `thread_${root}`,
        text: '/file exported.zip' });
      await topics.flush();
      assert.deepEqual(files, [{ root, key: 'exported.zip' }]);
    } else {
      linux.send('session.append', { agent, generation, sessionId: localId, lastSeq: 3, messages: [makeMessage(agent, 3)] });
      await linux.settle();
      assert.equal(db.getSession(id)?.lastSeq, 3);
      await topics.flush();
      assert.ok(replies.some(reply => reply.root === root && reply.text === `${agent} message 3`));
    }
  }
  assert.deepEqual(reactions, []);
  assert.ok(linux.requests.every(({ name, payload }) =>
    name === 'session.watch' || name === 'session.history' || payload.agent === 'dsh'));

  await select('Windows - Codex · 在线', devices);
  await select('example · Windows · codex');
  assert.ok(buttons().some(element => element.text.content === 'codex work · Windows · codex · example · 只读'));
  await assert.rejects(hub.sendToSession(db.resolveNodeSession(windows.deviceId, 'work', 'codex')!, 'fixture', 'web'), /续聊控制未配置/);
  assert.ok(buttons().some(element => element.text.content === '在此设备和项目新建会话'));
  assert.equal((await hub.createSession({ deviceId: windows.deviceId, agent: 'codex', cwd })).localId, 'new');

  await select('Windows - DSH · 在线', devices);
  await select('example · Windows · dsh');
  assert.ok(buttons().some(element => element.text.content === '在此设备和项目新建会话'));
  await select('dsh example · Windows · dsh · example');
  assert.match(contents()[0], /续聊/);
  await topics.flush();
  const win = db.resolveNodeSession(windows.deviceId, localId, 'dsh')!;
  const root = topics.info(win).rootMessageId!;
  const message = `om_read_${++event}`;
  await dm.dispatch({ kind: 'text', eventId: message, message, chat, root, related: true, thread: `thread_${root}`,
    text: 'normal Windows reply' });
  assert.ok(windows.requests.some(request => request.name === 'session.send' && request.payload.text === 'normal Windows reply'));
});
