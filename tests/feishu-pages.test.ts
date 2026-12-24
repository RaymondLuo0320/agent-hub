import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { startFeishu, type FeishuTransport } from '../server/src/feishu.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';

type PageCard = {
  header: { title: { content: string } };
  body: { elements: { tag: string; text: { content: string }; behaviors?: { value: { token: string } }[] }[] };
};

const scope = { appId: 'cli_fixture', owner: 'ou_fixture' };
const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(2, '0')}`);
const prev = '上一页';
const next = '下一页';
const create = '在此设备和项目新建会话';

function fixture(t: TestContext, pairUrl?: string) {
  const chat = 'oc_fixture';
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const pair = (name: string, adapters: string[]) =>
    db.exchangePairCode(db.createPairCode(), { name, platform: 'win32', adapters })!.deviceId;
  const desktop = pair('Desktop', ['codex', 'dsh', 'claude-code']);
  const other = pair('Other', ['codex']);
  const time = Date.now();
  const add = (localId: string, cwd: string, { deviceId = desktop, agent = 'codex', title = localId, age = 0 } = {}) => {
    const id = `${deviceId}:${agent}:${localId}`;
    db.upsertSession({ id, deviceId, agent, cwd, title, localId, createdAt: time, updatedAt: time + age, lastSeq: 0, status: 'idle' });
    return id;
  };
  const cards: { root: string; card: PageCard }[] = [];
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `om_${cards.length + 1}`;
      cards.push({ root, card: card as PageCard });
      return { chat, root };
    },
    async updateRoot() { assert.fail('unexpected root update'); },
    async reply() { assert.fail('unexpected reply'); },
  };
  const createSession = t.mock.fn(async () => assert.fail('unexpected create'));
  const sendToSession = t.mock.fn(async () => assert.fail('unexpected send'));
  const hub = {
    nodes: new Map([[desktop, {} as never]]),
    createSession,
    sendToSession,
    async stopSession() { assert.fail('unexpected stop'); },
  };
  const topics = new FeishuTopics(db, hub, transport, scope);
  const open = t.mock.method(topics, 'open', async () => undefined);
  const dm = new FeishuDM(db, hub, topics, transport, scope, undefined, pairUrl);
  let event = 0;
  const current = () => cards.at(-1)!;
  const labels = () => current().card.body.elements.filter(e => e.tag === 'button').map(e => e.text.content);
  const text = async (text: string) => {
    const message = `om_test_${event++}`;
    await dm.dispatch({ kind: 'text', chat, eventId: message, message, text, related: false });
    return message;
  };
  const click = (label: string, from = current(), root = from.root) => {
    const button = from.card.body.elements.find(e => e.tag === 'button' && e.text.content === label);
    assert.ok(button, `expected button: ${label}`);
    return dm.dispatch({ kind: 'action', chat, eventId: `action_${event++}`, root, action: 'select',
      token: button.behaviors![0].value.token });
  };
  return { db, chat, other, add, current, labels, text, click, open, createSession, sendToSession, topics, dm, pair };
}

test('main DM issues single-use invitations, deduplicates retries and links to live device counts', async t => {
  const f = fixture(t, 'http://192.0.2.10:8700');
  const summary = () => f.current().card.body.elements[0].text.content;
  await f.text('/help');
  assert.match(summary(), /\/配对/);
  f.add('hidden-session-title', '/lab');
  for (const text of ['/配对', '/添加设备', '/pair']) {
    const message = await f.text(text);
    const invite = summary();
    assert.match(invite, /192\.0\.2\.10:8700/);
    assert.match(invite, /agent-hub\.git/);
    assert.match(invite, /10 分钟/);
    const code = invite.match(/一次性配对码：([a-f0-9]{8})/)![1];
    await f.dm.dispatch({ kind: 'text', chat: f.chat, eventId: message, message, text, related: false });
    assert.equal(f.db.db.prepare('SELECT COUNT(*) FROM pair_codes').pluck().get(), 1);
    assert.equal(f.db.db.prepare('SELECT COUNT(*) FROM feishu_dm_choices WHERE instr(choice, ?)').pluck().get(code), 0);
    const device = { name: 'New', platform: 'darwin', adapters: ['codex'] };
    assert.ok(f.db.exchangePairCode(code, device));
    assert.equal(f.db.exchangePairCode(code, device), null);
    await f.click('查看设备');
    assert.match(summary(), /New · macOS .*离线 · 0 个会话/);
    assert.match(summary(), /Desktop · Windows .*在线 · 1 个会话/);
    assert.doesNotMatch(summary(), /hidden-session-title/);
  }
  await f.dm.dispatch({ kind: 'text', chat: f.chat, eventId: 'evt_topic', message: 'om_topic', text: '/pair', related: true, root: 'om_unknown' });
  assert.equal(f.db.db.prepare('SELECT COUNT(*) FROM pair_codes').pluck().get(), 0);
});

test('local-only pairing gives instructions and device pages retain every adapter', async t => {
  const f = fixture(t);
  await f.text('/pair');
  assert.match(f.current().card.body.elements[0].text.content, /AGENTHUB_PUBLIC_URL/);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) FROM pair_codes').pluck().get(), 0);
  for (const name of numbered('Extra', 6)) f.pair(name, ['codex']);
  await f.text('/设备');
  const first = f.labels();
  await f.click(next);
  assert.equal(new Set([...first, ...f.labels()].filter(l => l.includes(' - '))).size, 10);
  await f.click(prev);
  assert.deepEqual(f.labels(), first);
});

test('bound lists and old callbacks jump without replay; typed /open retains explicit replay and links back', async t => {
  const f = fixture(t);
  const id = f.add('home', '/lab', { title: 'Home', age: 10 });
  f.add('other', '/lab', { title: 'Home', deviceId: f.other });
  await f.text('/recent Home');
  const old = f.current();
  const label = 'Home · Desktop · codex · lab';
  f.topics.setMode(id, 'active');
  const bind = f.db.db.prepare('UPDATE feishu_topics SET root=?,dm_chat=?,thread=? WHERE session_id=?');
  bind.run('om_root', f.chat, 'omt_original', id);
  const expectLink = (name: string) => {
    const element = f.current().card.body.elements.find(e => e.text.content === name);
    assert.deepEqual(element?.behaviors, [{ type: 'open_url', default_url:
      'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_fixture&open_thread_id=omt_original&openchatid=oc_fixture&openthreadid=omt_original&thread_position=-1' }]);
  };
  await f.text('/recent Home');
  expectLink(label);
  assert.equal(f.db.db.prepare('SELECT count(*) FROM feishu_dm_choices WHERE root=?').pluck().get(f.current().root), 1);
  await f.text('/projects lab');
  await f.click('lab · Desktop · codex');
  expectLink(label);
  await f.click(label, old);
  expectLink('进入原话题');
  assert.equal(f.open.mock.callCount(), 0);
  assert.equal(f.sendToSession.mock.callCount(), 0);
  f.open.mock.mockImplementation(async () => f.topics.info(id));
  await f.text(`/open ${id}`);
  expectLink('进入原话题');
  assert.equal(f.open.mock.callCount(), 1);
  f.topics.setMode(id, 'paused');
  assert.equal(f.topics.threadLink(id), undefined);
  f.topics.setMode(id, 'active');
  bind.run('om_root', f.chat, null, id);
  await f.text('/recent Home');
  await f.click(label);
  assert.equal(f.open.mock.callCount(), 2);
});

test('project and recent search are literal, scoped to metadata, and preserved across navigation', async t => {
  const f = fixture(t);
  const ids = numbered('match', 18);
  for (const id of ids) f.add(id, `D:\\MiX%_中文\\${id}`);
  f.add('same-directory', `D:\\MiX%_中文\\${ids[0]}`, { age: -1 });
  const titleOnly = f.add('title-only', 'D:\\title-only', { title: 'MiX%_中文 title', age: 10 });
  f.add('wrong-percent', 'D:\\MiXA_中文\\wrong-percent', { age: 20 });
  f.add('wrong-underscore', 'D:\\MiX%A中文\\wrong-underscore', { age: 20 });
  const bodyOnly = f.add('body-only', 'D:\\body-only', { age: 20 });
  f.db.appendMessages([{ sessionId: bodyOnly, seq: 1, kind: 'user', role: 'user', text: 'mIx%_中文', time: Date.now() }]);
  assert.equal(f.db.readMessages(bodyOnly).length, 1);

  const expectedProjects = ids.map(id => `${id} · Desktop · codex`);
  await f.text('/项目 mIx%_中文');
  assert.deepEqual(f.labels(), [...expectedProjects.slice(0, 8), next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...expectedProjects.slice(8, 16), prev, next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...expectedProjects.slice(16), prev]);
  await f.click(prev);
  assert.deepEqual(f.labels(), [...expectedProjects.slice(8, 16), prev, next]);
  await f.click(prev);
  assert.deepEqual(f.labels(), [...expectedProjects.slice(0, 8), next]);

  const expectedRecent = ['MiX%_中文 title · Desktop · codex · title-only',
    ...ids.map(id => `${id} · Desktop · codex · ${id}`), 'same-directory · Desktop · codex · match-00'];
  await f.text('最近 mIx%_中文');
  assert.deepEqual(f.labels(), [...expectedRecent.slice(0, 8), next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...expectedRecent.slice(8, 16), prev, next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...expectedRecent.slice(16), prev]);
  await f.click(prev);
  await f.click(prev);
  assert.deepEqual(f.labels(), [...expectedRecent.slice(0, 8), next]);
  assert.equal(f.open.mock.callCount(), 0);

  await f.text('/recent __not_present__');
  assert.deepEqual(f.labels(), []);
  await f.text('/projects __not_present__');
  assert.deepEqual(f.labels(), []);
  await f.text('/open');
  await f.click(next);
  assert.equal(f.current().card.header.title.content, '打开会话');
  const message = await f.text(`/open ${titleOnly}`);
  const inbound = f.db.db.prepare('SELECT id FROM feishu_inbound_recall WHERE chat=? AND message=?').pluck().get(f.chat, message);
  assert.equal(typeof inbound, 'number');
  assert.deepEqual(f.open.mock.calls.map(call => call.arguments), [[titleOnly, true, inbound]]);
});

test('device and project pages keep exact scope, validate the existing root, and reserve create once', async t => {
  const f = fixture(t);
  const project = 'D:\\projects\\selected';
  const ids = numbered('session', 18);
  for (const id of ids) f.add(id, project, { age: 10 });
  f.add('wrong-device', project, { deviceId: f.other, age: 20 });
  f.add('wrong-agent', project, { agent: 'dsh', age: 20 });
  f.add('wrong-directory', `${project}-other`, { age: 20 });
  const siblings = numbered('sibling', 10);
  for (const name of siblings) f.add(name, `D:\\projects\\${name}`);
  const readOnlyIds = numbered('readonly', 9);
  for (const id of readOnlyIds) f.add(id, project, { agent: 'claude-code' });

  await f.text('/devices');
  const devices = f.current();
  await f.click('Desktop - Codex · 在线', devices);
  const projects = ['selected-other', 'selected', ...siblings].map(name => `${name} · Desktop · codex`);
  assert.deepEqual(f.labels(), [...projects.slice(0, 8), next]);
  const firstProjects = f.current();
  await f.click(next, firstProjects, 'om_wrong_root');
  assert.equal(f.current(), firstProjects);
  await f.click(next);
  assert.deepEqual(f.labels(), [...projects.slice(8), prev]);
  await f.click(prev);
  assert.deepEqual(f.labels(), [...projects.slice(0, 8), next]);

  await f.click('selected · Desktop · codex');
  const sessions = ids.map(id => `${id} · Desktop · codex · selected`);
  assert.deepEqual(f.labels(), [create, ...sessions.slice(0, 7), next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...sessions.slice(7, 15), prev, next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...sessions.slice(15), prev]);
  await f.click(prev);
  await f.click(prev);
  assert.deepEqual(f.labels(), [create, ...sessions.slice(0, 7), next]);
  await f.click('Desktop - Claude Code · 在线 · 只读', devices);
  await f.click('selected · Desktop · Claude Code');
  const readOnly = readOnlyIds.map(id => `${id} · Desktop · Claude Code · selected · 只读`);
  assert.deepEqual(f.labels(), [...readOnly.slice(0, 8), next]);
  await f.click(next);
  assert.deepEqual(f.labels(), [...readOnly.slice(8), prev]);
  await f.click(prev);
  assert.deepEqual(f.labels(), [...readOnly.slice(0, 8), next]);
  assert.equal(f.open.mock.callCount(), 0);
  assert.equal(f.createSession.mock.callCount(), 0);
  assert.equal(f.sendToSession.mock.callCount(), 0);
});

test('the SDK long connection callbacks log only fixed status messages', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const start = t.mock.method(WSClient.prototype, 'start', async function (this: WSClient) {
    for (const name of ['onReady', 'onReconnecting', 'onReconnected', 'onError']) {
      Reflect.get(this, name)('synthetic-sensitive-payload');
    }
  });
  const close = t.mock.method(WSClient.prototype, 'close', () => {});
  const ready = t.mock.fn(() => {});
  const stop = startFeishu({ ...scope, appSecret: 'unused-fixture' }, () => assert.fail('unexpected SDK event'), ready);
  stop();
  assert.deepEqual(ready.mock.calls.map(call => call.arguments), [[]]);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[feishu] long connection ready'], ['[feishu] long connection reconnecting'], ['[feishu] long connection reconnected'],
  ]);
  assert.deepEqual(error.mock.calls.map(call => call.arguments), [
    ['[feishu] long connection unavailable; check app settings and credentials'],
  ]);
});
