import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { Hub } from '../server/src/hub.ts';
import { envelope } from '../shared/types.ts';
import { DoubaoWorkAdapter, doubaoDialogue } from '../agent/src/doubao-work-adapter.ts';
import { deliverDoubaoText, prepareDoubaoDesktop } from '../agent/src/doubao-work-writer.ts';

const localId = '38412345678901237';
const prompt = (n: number, text: string) => '\n## [2026-12-28T05:00:0' + n + '.394550082Z] 需求\n' + text + '\n';
const row = (role: string, content: string, extra = {}) => JSON.stringify({ role, content, ...extra }) + '\n';

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-doubao-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const root = path.join(home, '.sessions');
  const agents = path.join(root, localId, 'agents');
  for (const name of ['s_child', 'o_other', 'm_main']) {
    const system = path.join(agents, name, 'system');
    fs.mkdirSync(system, { recursive: true });
    fs.writeFileSync(path.join(system, 'assignment.md'), '# Assignment\n' + prompt(1, name === 'm_main' ? '第一问' : 'private'));
    fs.writeFileSync(path.join(system, 'trajectory.jsonl'), row('assistant', name === 'm_main' ? '第一答' : 'private'));
  }
  const file = path.join(agents, 'm_main', 'system', 'trajectory.jsonl');
  return { home, root, file, localId, assignment: path.join(path.dirname(file), 'assignment.md') };
}

test('Doubao Work joins assignments and main-agent answers without exporting tools or injected rows', () => {
  const assignment = prompt(1, '问题\n第一行') + prompt(2, '再试') + prompt(3, '再试');
  const log = row('assistant', '第一答') + row('user', '再试') +
    row('user', 'private runtime event') + row('assistant', 'private plan', { tool_calls: [{ id: 'private' }] }) +
    row('tool', 'private result') + row('assistant', '第二答') + row('user', '再试') +
    row('assistant', '<think>private</think>') + row('assistant', '第三答') + '{"content":"partial';
  const { messages, results } = doubaoDialogue(localId, assignment, log);
  assert.deepEqual(messages.map(m => m.text), ['问题\n第一行', '第一答', '再试', '第二答', '再试', '第三答']);
  assert.equal(messages[0].time, Date.parse('2026-12-28T05:00:01.394Z'));
  assert.deepEqual(results.map(r => [r.startSeq, r.seq]), [[1, 2], [3, 4], [5, 6]]);
  assert.deepEqual(doubaoDialogue(localId, prompt(1, '<system-reminder>private</system-reminder>'), log).messages, []);
  assert.deepEqual(doubaoDialogue(localId, prompt(1, 'hi'), row('user', 'hi') + row('assistant', 'ok'))
    .messages.map(m => m.text), ['hi', 'ok']);
});

test('Doubao Work observes both logs, preserves pagination on restart and resets after a rewrite', t => {
  const f = fixture(t);
  const adapter = new DoubaoWorkAdapter(f.root);
  fs.mkdirSync(path.join(f.root, 'incomplete'));
  const sessions = adapter.list(() => false);
  assert.equal(sessions.length, 1);
  const [first] = sessions;
  assert.equal(first.localId, localId);
  assert.equal(first.title, '第一问');
  adapter.discard(localId, f.file, first.revision);
  fs.appendFileSync(f.assignment, prompt(2, '第二问'));
  const [pending] = adapter.list(() => true);
  assert.equal(pending.generation, first.generation);
  assert.deepEqual(adapter.readNew(localId, f.file, pending.revision).map(m => m.text), ['第二问']);
  fs.appendFileSync(f.file, row('user', '第二问') + row('assistant', '第二答'));
  const [reply] = adapter.list(() => true);
  assert.equal(reply.generation, first.generation);
  assert.deepEqual(adapter.readNew(localId, f.file).map(m => m.text), ['第二答']);
  assert.deepEqual(adapter.takeResults(f.file), [{ startSeq: 3, seq: 4, outcome: 'success' }]);
  assert.deepEqual(adapter.readNew(localId, f.file), []);
  assert.doesNotMatch(JSON.stringify(adapter.checkpoints()), /第一问|第二答|private/);
  const restored = new DoubaoWorkAdapter(f.root);
  restored.restoreCheckpoints(adapter.checkpoints());
  assert.equal(restored.list(() => true)[0].generation, first.generation);
  assert.deepEqual(restored.readNew(localId, f.file), []);
  const page = (options = {}) => restored.readHistory(localId, f.file, first.generation!, options);
  const latest = page({ limit: 2 });
  assert.deepEqual(latest.messages.map(m => m.seq), [3, 4]);
  assert.deepEqual(page({ beforeSeq: latest.nextBeforeSeq }).messages.map(m => m.seq), [1, 2]);
  assert.deepEqual(page({ fromSeq: 3 }).messages.map(m => m.seq), [4]);
  fs.writeFileSync(f.file, row('assistant', 'replacement'));
  assert.throws(() => page());
  assert.notEqual(restored.list()[0].generation, first.generation);
});

test('Doubao Work does not accept a click, old echo, or another session as proof of delivery', async t => {
  const f = fixture(t);
  let dispatches = 0;
  await assert.rejects(deliverDoubaoText(f, '第一问', async () => {
    dispatches++;
    fs.appendFileSync(path.join(f.home, 'unrelated.md'), prompt(2, '第一问'));
    return 'clicked';
  }, 0), /未确认/);
  assert.equal(dispatches, 1);
  for (const [result, reason] of [['draft', '草稿'], ['target', '原会话'], ['changed', '已停止'], ['window', '窗口'], ['editor', '输入框']]) {
    await assert.rejects(deliverDoubaoText(f, '第二问', async () => result, 0), new RegExp(reason));
  }
  await deliverDoubaoText(f, '第二问\r\n换行', async (id, text) => {
    assert.equal(id, localId);
    assert.equal(text, '第二问\n换行');
    fs.appendFileSync(f.assignment, prompt(2, text));
    return 'clicked';
  }, 0);
  await assert.rejects(deliverDoubaoText(f, '未投递', async () => {
    fs.appendFileSync(f.assignment, prompt(3, '本地用户的其他消息'));
    return 'clicked';
  }, 0), /未确认/);
});

test('Windows can build the bundled Doubao Work helper without opening the app', { skip: process.platform !== 'win32' }, async t => {
  const { home } = fixture(t);
  const exe = await prepareDoubaoDesktop(home);
  assert.equal(fs.readFileSync(exe).subarray(0, 2).toString(), 'MZ');
  assert.equal(await prepareDoubaoDesktop(home), exe);
});

test('Doubao Work routes Web and Feishu through the real Node and Hub, using a fixture instead of a desktop', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port;
  const device = db.exchangePairCode(db.createPairCode(), { name: 'fixture', platform: 'win32', adapters: ['doubao-work'] })!;
  fs.writeFileSync(path.join(f.home, 'node.json'), JSON.stringify({ ...device, deviceName: 'fixture', hub: url }));
  const base = new URL('../agent/src/', import.meta.url);
  const preload = path.join(f.home, 'fixture.mjs');
  fs.writeFileSync(preload, [
    'import fs from "node:fs";',
    'import { DoubaoWorkWriter, deliverDoubaoText } from ' + JSON.stringify(new URL('doubao-work-writer.ts', base)) + ';',
    'DoubaoWorkWriter.prototype.refresh = async function () { this.helper = "mock"; };',
    'DoubaoWorkWriter.prototype.send = function (row, text) {',
    '  return deliverDoubaoText(row, text, async (id, content) => {',
    '    if (id !== ' + JSON.stringify(localId) + ') throw Error("wrong session");',
    '    if (content === "draft") return "draft";',
    '    const next = content === "web" ? 2 : 3;',
    '    fs.appendFileSync(' + JSON.stringify(f.assignment) + ', (' + prompt.toString() + ')(next, content));',
    '    fs.appendFileSync(row.file, [{role:"user", content}, {role:"assistant", content:content+" reply"}].map(x=>JSON.stringify(x)+"\\n").join(""));',
    '    return "clicked";',
    '  });',
    '};',
  ].join('\n'));
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'agent/src/index.ts'], {
    windowsHide: true, cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, AGENTHUB_HUB: url, AGENTHUB_NODE_CONFIG_DIR: f.home, AGENTHUB_ADAPTERS: 'doubao-work',
      DOUBAO_WORK_SESSIONS_ROOT: f.root, AGENTHUB_POLL_MS: '40' },
  });
  const client = new WebSocket(url + '/ws/client?token=' + encodeURIComponent(process.env.AGENTHUB_USER_TOKEN ?? 'dev-token'));
  t.after(async () => {
    client.terminate();
    if (child.exitCode === null) { const closed = once(child, 'close'); child.kill(); await closed; }
    for (const wss of [hub.wssNodes, hub.wssClients]) await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
  });
  let errors = '';
  child.stderr.on('data', data => errors += data);
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      if (child.exitCode !== null) break;
      await delay(25);
    }
    assert.fail('Node did not synchronize: ' + errors);
  };
  await once(client, 'open');
  await waitFor(() => db.listSessions().length === 1);
  const [session] = db.listSessions();
  assert.equal(session.agent, 'doubao-work');
  assert.deepEqual(session.controls, { send: true, stop: false, model: false });
  const rpc = async (name: string, text?: string) => {
    const cmd = envelope(name, { sessionId: session.id, text }, 'command');
    return new Promise<any>(resolve => {
      const receive = (raw: Buffer) => {
        const frame = JSON.parse(raw.toString());
        if (frame.payload.for !== cmd.id) return;
        client.off('message', receive);
        resolve(frame.payload);
      };
      client.on('message', receive);
      client.send(JSON.stringify(cmd));
    });
  };
  assert.equal((await rpc('session.subscribe')).ok, true);
  assert.deepEqual((await rpc('session.read')).result.messages.map((m: any) => m.text), ['第一问', '第一答']);
  assert.equal((await rpc('session.send', 'web')).result.delivery, 'accepted');
  await waitFor(() => db.getSession(session.id)?.lastSeq === 4);
  assert.equal(await hub.sendToSession(session.id, 'feishu', 'feishu'), 'accepted');
  await waitFor(() => db.getSession(session.id)?.lastSeq === 6);
  assert.deepEqual((await hub.readHistory(session.id)).messages.map(m => m.text),
    ['第一问', '第一答', 'web', 'web reply', 'feishu', 'feishu reply']);
  await assert.rejects(hub.sendToSession(session.id, 'draft', 'feishu'), /草稿/);
});
