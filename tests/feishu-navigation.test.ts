import assert from 'node:assert/strict';
import test from 'node:test';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import type { FeishuTransport } from '../server/src/feishu.ts';

type Menu = {
  header: { title: { content: string } };
  body: { elements: {
    tag: string;
    text: { content: string };
    behaviors?: { value: { token: string } }[];
  }[] };
};

test('device-agent choices scope projects before the limit and keep old and global menus usable', async t => {
  const chat = 'oc_fixture';
  const cfg = { appId: 'cli_fixture', owner: 'ou_fixture' };
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const pair = (name: string, adapters: string[]) =>
    db.exchangePairCode(db.createPairCode(), { name, platform: 'win32', adapters })!.deviceId;
  const first = pair('Workstation', ['codex', 'dsh', 'codex']);
  const second = pair('Legacy', []);
  const cwd = 'D:\\checkouts\\same';
  const time = Date.now();
  function addSession(deviceId: string, agent: string, cwd: string, localId: string, offset: number) {
    const id = `${deviceId}:${agent}:${localId}`;
    db.upsertSession({ id, deviceId, agent, cwd, localId, status: 'idle', createdAt: time,
      updatedAt: time + offset, lastSeq: 0, title: localId });
    return id;
  }
  const target = addSession(first, 'codex', cwd, 'selected session', 0);
  addSession(second, 'codex', cwd, 'wrong device session', 1);
  addSession(first, 'dsh', cwd, 'wrong agent session', 2);
  for (let i = 0; i < 9; i++) addSession(first, 'dsh', `D:\\checkouts\\extra-${i}`, String(i), 3 + i);

  const cards: { root: string; card: Menu }[] = [];
  const updates = new Map<string, unknown>();
  let broadcasts = 0;
  const creates: { deviceId: string; agent: string; cwd: string }[] = [];
  const hub = {
    nodes: new Map([[first, {} as never]]),
    broadcastDevices() { broadcasts++; },
    async createSession(project: (typeof creates)[number]) {
      creates.push(project);
      return { sessionId: addSession(project.deviceId, project.agent, project.cwd, 'created', 12) };
    },
    async sendToSession() { assert.fail('Unexpected send'); },
    async stopSession() { assert.fail('Unexpected stop'); },
  };
  const transport: FeishuTransport = {
    async createRoot(card) {
      const root = `om_${cards.length + 1}`;
      cards.push({ root, card: card as Menu });
      return { root, chat };
    },
    async updateRoot(root, card) { updates.set(root, card); },
    async reply() {},
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  let event = 0;
  const text = (text: string) => {
    const message = `om_inbound_${event++}`;
    return dm.dispatch({ kind: 'text', chat, eventId: message, message, text, related: false });
  };
  const current = () => cards.at(-1)!;
  const buttons = (from = current()) => from.card.body.elements.filter(element => element.tag === 'button');
  const labels = () => buttons().map(element => element.text.content);
  const token = (label: string, from = current()) =>
    buttons(from).find(element => element.text.content === label)!.behaviors![0].value.token;
  const select = (label: string, from = current()) => dm.dispatch({
    kind: 'action', chat, eventId: `action_${event++}`, root: from.root, action: 'select', token: token(label, from),
  });

  await text('/devices');
  const devices = current();
  assert.equal(devices.card.header.title.content, '设备 - Agent');
  assert.deepEqual(labels().sort(), ['Legacy - Codex · 离线', 'Workstation - Codex · 在线', 'Workstation - DSH · 在线']);

  await select('Workstation - Codex · 在线', devices);
  assert.deepEqual(labels(), ['same · Workstation · codex']);
  await select('same · Workstation · codex');
  assert.equal(labels().length, 2);
  const project = current();
  await select('selected session · Workstation · codex · same', project);
  assert.equal(topics.info(target).state, 'pending');
  await select('在此设备和项目新建会话', project);
  assert.deepEqual(creates, [{ deviceId: first, agent: 'codex', cwd }]);

  await select('Legacy - Codex · 离线', devices);
  assert.deepEqual(labels(), ['same · Legacy · codex']);
  await select('Workstation - DSH · 在线', devices);
  const dshProjects = Array.from({ length: 8 }, (_, i) => `extra-${8 - i} · Workstation · dsh`);
  assert.deepEqual(labels(), [...dshProjects, '下一页']);

  const allProjects = ['same · Workstation · codex', ...dshProjects.slice(0, 7)];
  for (const command of ['/projects', '/new']) {
    await text(command);
    assert.deepEqual(labels(), [...allProjects, '下一页']);
  }
  db.db.prepare('UPDATE feishu_dm_choices SET choice=? WHERE token=?')
    .run(JSON.stringify({ op: 'projects', deviceId: first, label: 'Workstation' }), token('Workstation - Codex · 在线', devices));
  await select('Workstation - Codex · 在线', devices);
  assert.deepEqual(labels(), [...allProjects, '下一页']);

  await topics.flush();
  const originalRoot = topics.info(target).rootMessageId!;
  assert.ok(originalRoot);
  await text('/昵称');
  assert.deepEqual(labels(), []);
  await text('/昵称 办公室 Mac');
  const picker = current();
  assert.equal(labels().length, 2);
  const selected = labels().find(label => label.includes(first.slice(0, 8)))!;
  const other = labels().find(label => label.includes(second.slice(0, 8)))!;
  assert.equal(broadcasts, 0);
  await select(selected, picker);
  assert.equal(current().card.header.title.content, '已设置设备昵称');
  await select(other, picker);
  assert.equal(broadcasts, 1);
  await topics.flush();
  assert.equal(topics.info(target).rootMessageId, originalRoot);
  assert.match(JSON.stringify(updates.get(originalRoot)), /办公室 Mac/);
  await select('查看设备');
  assert.deepEqual(labels().sort(), ['Legacy - Codex · 离线', '办公室 Mac - Codex · 在线', '办公室 Mac - DSH · 在线']);
  await select('Workstation - DSH · 在线', devices);
  assert.equal(labels()[0], 'extra-8 · 办公室 Mac · dsh');
  await text('/recent selected');
  assert.deepEqual(labels(), ['selected session · 办公室 Mac · codex · same']);

  db.upsertDevice({ id: first, name: 'NewHost', platform: 'win32', adapters: ['codex', 'dsh'] });
  await text('/恢复原名');
  assert.equal(labels().length, 1);
  assert.match(labels()[0], /办公室 Mac（NewHost）/);
  await select(labels()[0]);
  assert.equal(broadcasts, 2);
  assert.match(current().card.body.elements[0].text.content, /→ NewHost$/);
  await text('/devices');
  assert.ok(labels().includes('NewHost - Codex · 在线'));
  await text('/resetname');
  assert.deepEqual(labels(), []);
});
