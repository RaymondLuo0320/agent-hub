import test from 'node:test';
import assert from 'node:assert/strict';
import { HubDB } from '../server/src/db.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { feishuDispatcher, FeishuConnector } from '../server/src/feishu.ts';
import { sharedReceiver } from '../server/src/feishu-shared.ts';

const cfg = { appId: 'cli_test', appSecret: 'fixture', tenant: 'fixture', owner: 'ou_owner' };
const env = { AGENTHUB_SHARE_ENABLED: '1', AGENTHUB_SHARE_BOT: 'ou_bot', AGENTHUB_SHARE_CHAT: 'oc_group' };
const id = 'device:codex';
function fixture(t: import('node:test').TestContext, enabled = true) {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  db.upsertSession({ id, deviceId: 'device', localId: 'codex', agent: 'codex', cwd: 'secret-path',
    title: 'secret-title', status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 0 });
  const sent: string[][] = [], group: string[] = [], dm: string[] = [];
  const hub = { nodes: new Map(), async createSession() { assert.fail(); }, async stopSession() { assert.fail(); },
    async sendToSession(...args: string[]) { sent.push(args); return 'accepted' as const; } };
  const api = new FeishuConnector(cfg, {
    async create(input) {
      const { data, params } = input!;
      if (params.receive_id_type === 'chat_id') {
        assert.equal(data.receive_id, 'oc_group');
        group.push(data.content);
        return { code: 0, data: { chat_id: 'oc_group', message_id: 'om_group' } };
      }
      assert.equal(data.receive_id, cfg.owner);
      dm.push(JSON.parse(data.content).body.elements[0].text.content);
      return { code: 0, data: { chat_id: 'oc_private', message_id: 'om_notice' } };
    },
    async reply(input) {
      const { path, data } = input!;
      assert.equal(data.reply_in_thread, true);
      if (path.message_id === 'om_group') group.push(JSON.parse(data.content).text);
      return { code: 0, data: { thread_id: 'omt_group', message_id: 'om_reply' } };
    },
    async patch() { return { code: 0 }; },
  });
  const topics = new FeishuTopics(db, hub, api, cfg);
  topics.setMode(id, 'active');
  db.db.prepare("UPDATE feishu_topics SET dm_chat='oc_private',root='om_private',thread='omt_private'").run();
  const menu = new FeishuDM(db, hub, topics, api, cfg);
  let done: Promise<void> | undefined;
  const shared = sharedReceiver(cfg, topics, hub, api, enabled ? env : {});
  assert.equal(Boolean(shared), enabled);
  const dispatcher = feishuDispatcher(cfg, event => { done = menu.dispatch(event); }, shared);
  let seq = 0, tick = 0;
  async function send(text: string, who = cfg.owner, isGroup = false, override = {}, header = {}, sender = {}) {
    const suffix = isGroup ? 'group' : 'private';
    done = undefined;
    await dispatcher.invoke({ schema: '2.0', header: { app_id: cfg.appId, tenant_key: cfg.tenant,
      event_id: 'evt_' + ++seq, event_type: 'im.message.receive_v1', ...header },
      event: { sender: { sender_type: 'user', tenant_key: cfg.tenant, sender_id: { open_id: who }, ...sender },
        message: { chat_type: isGroup ? 'group' : 'p2p', chat_id: 'oc_' + suffix,
          message_id: 'om_' + seq, root_id: 'om_' + suffix, thread_id: 'omt_' + suffix,
          create_time: String(Date.now() + ++tick), message_type: 'text',
          mentions: isGroup ? [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] : [],
          content: JSON.stringify({ text: isGroup ? '@_user_1 ' + text : text }), ...override } },
    }, { needCheck: false });
    await done;
  }
  async function create() {
    await send('/共享创建 oc_group');
    assert.equal(group.length, 2);
    return dm.at(-1)!.match(/已创建共享 (\w+)/)![1];
  }
  const ticket = () => dm.at(-1)!.match(/票号 (\w+)/)![1];
  return { db, topics, send, create, ticket, group, dm, sent };
}

test('default closed, private owner still chats and outsiders cannot', async t => {
  const f = fixture(t, false);
  await f.send('提问 test', 'ou_guest', true);
  await f.send('test', 'ou_guest');
  await f.send('hello');
  assert.deepEqual(f.sent, [[id, 'hello', 'feishu']]);
  assert.deepEqual(f.group, []);
});

test('SDK group is deny-by-default, exact scope and invitation required', async t => {
  const f = fixture(t);
  await f.send('/共享创建 oc_group', 'ou_guest');
  await f.send('/共享创建 oc_other');
  assert.equal(f.group.length, 0);
  const key = await f.create();
  const ask = '提问 do something';
  await f.send(ask, 'ou_guest', true, { message_id: 'om_before' });
  await f.send('/共享邀请 ' + key + ' ou_guest');
  const n = f.dm.length;
  for (const override of [{ chat_id: 'oc_other' }, { root_id: 'om_wrong' }, { thread_id: 'omt_wrong' },
    { message_type: 'file' }, { thread_id: '' }, { mentions: [] }, { message_id: 'om_before' }, { create_time: '0' }])
    await f.send(ask, 'ou_guest', true, override);
  await f.send(ask, 'ou_guest', true, {}, { tenant_key: 'other' });
  await f.send(ask, 'ou_guest', true, {}, { app_id: 'cli_wrong' });
  await f.send(ask, 'ou_guest', true, {}, {}, { sender_type: 'app' });
  await f.send(ask, 'ou_else', true);
  for (const cmd of ['/设备','/项目','/最近','/新建','/停止','/file secret','/共享邀请 ' + key + ' ou_else','/answer approve','提问 /stop'])
    await f.send(cmd, 'ou_guest', true);
  assert.equal(f.dm.length, n);
  assert.equal(f.group.length, 2);
  assert.equal(f.sent.length, 0);
});

test('guest and owner use one session, only owner-authored text enters and leaves, no replay', async t => {
  const f = fixture(t);
  const key = await f.create();
  await f.send('/共享邀请 ' + key + ' ou_guest');
  for (const who of ['ou_guest','ou_owner']) {
    const n = f.dm.length;
    const ask = () => f.send('提问 untrusted', who, true, { message_id: 'om_ask_' + who });
    await ask(); await ask();
    assert.equal(f.dm.length, n + 1);
    const ticket = f.ticket();
    const cmd = key + ' ' + ticket;
    const before = f.sent.length;
    await f.send('/共享提交 ' + cmd + ' injected', 'ou_guest');
    await f.send('/共享发布 ' + cmd + ' too soon');
    assert.equal(f.sent.length, before);
    await f.send('/共享提交 ' + cmd + ' reviewed');
    await f.send('/共享提交 ' + cmd + ' duplicate');
    assert.equal(f.sent.length, before + 1);
    assert.deepEqual(f.sent.at(-1), [id, `[飞书协作 · ${who} 提问 · 主控审定 · ${ticket}] reviewed`, 'feishu']);
    await f.send('/共享发布 ' + cmd + ' public answer');
    await f.send('/共享发布 ' + cmd + ' duplicate');
    await ask();
  }
  assert.equal(f.group.length, 4);
  assert.match(f.group[3], /public answer/);
  assert.doesNotMatch(f.group.join(''), /secret|untrusted|reviewed|duplicate|too soon/);
  await f.send('ordinary private');
  assert.deepEqual(f.sent.at(-1), [id, 'ordinary private', 'feishu']);
});

test('revoke destroys pending grants even after re-invite, closing stops owner too', async t => {
  const f = fixture(t);
  const key = await f.create();
  const invite = '/共享邀请 ' + key + ' ou_guest';
  await f.send(invite);
  await f.send('提问 old', 'ou_guest', true);
  const cmd = key + ' ' + f.ticket();
  await f.send('/共享撤销 ' + key + ' ou_guest');
  const n = f.dm.length;
  await f.send('提问 denied', 'ou_guest', true);
  assert.equal(f.dm.length, n);
  await f.send(invite);
  await f.send('/共享提交 ' + cmd + ' stale');
  await f.send('/共享关闭 ' + key);
  const end = f.dm.length;
  await f.send('提问 closed', cfg.owner, true);
  assert.equal(f.dm.length, end);
  assert.equal(f.sent.length, 0);
});

test('pausing and reopening private topic cannot transfer grants', async t => {
  const f = fixture(t);
  const key = await f.create();
  await f.send('提问 test', cfg.owner, true);
  const cmd = key + ' ' + f.ticket();
  f.topics.setMode(id, 'paused');
  f.topics.setMode(id, 'active');
  await f.send('/共享提交 ' + cmd + ' stale');
  assert.equal(f.sent.length, 0);
});

test('delayed invitation cannot undo revocation and rejected questions cannot be submitted', async t => {
  const f = fixture(t);
  const key = await f.create();
  const invite = '/共享邀请 ' + key + ' ou_guest';
  const old = String(Date.now());
  await f.send('/共享撤销 ' + key + ' ou_guest');
  const n = f.dm.length;
  await f.send(invite, cfg.owner, false, { create_time: old });
  await f.send('提问 denied', 'ou_guest', true);
  assert.equal(f.dm.length, n);
  await f.send(invite);
  await f.send('提问 pending', 'ou_guest', true);
  const cmd = key + ' ' + f.ticket();
  await f.send('/共享拒绝 ' + cmd);
  await f.send('/共享提交 ' + cmd + ' stale');
  assert.equal(f.sent.length, 0);
});

test('revocation also prevents publishing after an approved submission', async t => {
  const f = fixture(t);
  const key = await f.create();
  await f.send('/共享邀请 ' + key + ' ou_guest');
  await f.send('提问 pending', 'ou_guest', true);
  const cmd = key + ' ' + f.ticket();
  await f.send('/共享提交 ' + cmd + ' approved');
  await f.send('/共享撤销 ' + key + ' ou_guest');
  await f.send('/共享发布 ' + cmd + ' blocked');
  assert.equal(f.sent.length, 1);
  assert.equal(f.group.length, 2);
});

test('replacement history under the same session ID invalidates group and owner submissions', async t => {
  const f = fixture(t);
  const key = await f.create();
  await f.send('提问 pending', cfg.owner, true);
  const cmd = key + ' ' + f.ticket();
  f.db.db.prepare("UPDATE sessions SET history_generation='replacement' WHERE id=?").run(id);
  const n = f.dm.length;
  await f.send('/共享提交 ' + cmd + ' stale');
  await f.send('提问 stale', cfg.owner, true);
  assert.equal(f.dm.length, n);
  assert.equal(f.sent.length, 0);
});
