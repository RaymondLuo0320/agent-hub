import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HubDB } from '../../server/src/db.ts';
import { FeishuDM } from '../../server/src/feishu-dm.ts';
import { FeishuTopics } from '../../server/src/feishu-topics.ts';
import { feishuDispatcher } from '../../server/src/feishu.ts';
import { Hub } from '../../server/src/hub.ts';

const config = {
  appId: 'cli_hermes_smoke', appSecret: 'fixture', owner: 'ou_hermes_smoke', tenant: 'fixture_tenant',
};
const chat = 'oc_hermes_smoke';
const entry = fileURLToPath(new URL('../../agent/src/index.ts', import.meta.url));
const fixtureEntry = fileURLToPath(new URL('./hermes-live-bridge-cli.mjs', import.meta.url));
const attachmentMessage = 'hermes_smoke_attachment';
const attachmentKey = 'file_hermes_smoke_input';

export async function resumeViaBridge({ env, fixture, bin, work, id, prompt, answer, resumed, create }) {
  const directory = path.join(env.HOME, 'node-config');
  await fs.mkdir(directory);
  const db = new HubDB(':memory:');
  const http = createServer();
  const hub = new Hub(db, http);
  const roots = [];
  const replies = [];
  const cards = [];
  const file = create?.attachment;
  const resourceReads = [];
  const uploads = [];
  const fileReplies = [];
  const transport = {
    async createRoot(card) {
      const index = roots.length;
      const topic = { root: `om_hermes_smoke_${index}`, thread: `omt_hermes_smoke_${index}`, chat };
      roots.push({ topic, card });
      return topic;
    },
    async updateRoot() {},
    async reply(root, body) { replies.push({ root, body }); },
    async replyCard(root, card) { cards.push({ root, card }); },
    ...(file && {
      async *streamResource(message, attachment) {
        assert.equal(message, `om_${attachmentMessage}`);
        assert.deepEqual(attachment, { type: 'file', key: attachmentKey, name: file.name });
        resourceReads.push(message);
        if (file.fileIO) yield* file.fileIO.streamResource(message, attachment);
        else {
          yield file.bytes.subarray(0, 19);
          yield file.bytes.subarray(19);
        }
      },
      async uploadFilePath(name, payload) {
        assert.equal(name, file.output);
        assert.deepEqual(await fs.readFile(payload), file.bytes);
        const key = file.fileIO ? await file.fileIO.uploadFilePath(name, payload) : 'file_hermes_smoke_output';
        assert.ok(typeof key === 'string' && key);
        uploads.push(key);
        return key;
      },
      async replyFile(root, key, uuid) {
        assert.equal(key, uploads[0]);
        assert.ok(typeof uuid === 'string' && uuid);
        await file.fileIO?.replyFile(root, key, uuid);
        fileReplies.push({ root, key });
      },
    }),
  };
  const topics = new FeishuTopics(db, hub, transport, config);
  const dm = new FeishuDM(db, hub, topics, transport, config);
  const unobserve = hub.observeSessions(change => topics.observe(change));
  let child;
  let childClosed;
  const log = console.log;
  console.log = () => {}; // Keep the probe's output to its final JSON report.
  try {
    await once(http.listen(0, '127.0.0.1'), 'listening');
    const deviceName = 'Hermes smoke fixture';
    const paired = db.exchangePairCode(db.createPairCode(), { name: deviceName, platform: process.platform, adapters: ['hermes'] });
    assert.ok(paired);
    await fs.writeFile(path.join(directory, 'node.json'), JSON.stringify({
      ...paired, deviceName, hub: `ws://127.0.0.1:${http.address().port}`,
    }), { mode: 0o600 });
    child = spawn(process.execPath, [entry], {
      cwd: env.HOME, stdio: 'ignore', windowsHide: true,
      env: { ...env, USERPROFILE: env.HOME, AGENTHUB_NODE_CONFIG_DIR: directory, AGENTHUB_ADAPTERS: 'hermes',
        AGENTHUB_POLL_MS: '75', AGENTHUB_HERMES_BIN: fixture ? fixtureEntry : bin,
        ...(file && { AGENTHUB_FEISHU_EXPORT_DIR: file.exports }),
        ...(fixture && { AGENTHUB_HERMES_SMOKE_FIXTURE: bin }) },
    });
    let childError;
    child.once('error', error => { childError = error; });
    childClosed = new Promise(resolve => child.once('close', resolve));
    async function until(check, timeout = 8_000) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const result = check();
        if (result) return result;
        assert.ifError(childError);
        assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < deadline);
        await delay(25);
      }
    }
    const sessionId = await until(() => {
      const global = db.resolveNodeSession(paired.deviceId, id, 'hermes');
      const session = global && db.getSession(global);
      return session?.cwd === work && session.controls?.send && global;
    });
    let dispatched;
    const dispatcher = feishuDispatcher(config, event => { dispatched = dm.dispatch(event); });
    async function dispatch(eventType, eventId, event) {
      dispatched = undefined;
      await dispatcher.invoke({
        schema: '2.0',
        header: { app_id: config.appId, tenant_key: config.tenant, event_type: eventType, event_id: `evt_${eventId}` },
        event,
      }, { needCheck: false });
      const accepted = dispatched !== undefined;
      if (accepted) await dispatched;
      return accepted;
    }
    const receive = (message, type, content, topic, retry) => dispatch('im.message.receive_v1', `${message}_${Number(retry)}`, {
      sender: { sender_type: 'user', tenant_key: config.tenant, sender_id: { open_id: config.owner } },
      message: { chat_type: 'p2p', chat_id: chat, message_id: `om_${message}`, message_type: type,
        content: JSON.stringify(content), root_id: topic?.root, thread_id: topic?.thread },
    });
    const text = (message, prompt, topic, retry = false) => receive(message, 'text', { text: prompt }, topic, retry);
    async function reply(selected, topic, answer, submit) {
      const before = db.getSession(selected).lastSeq;
      const generation = db.historyGeneration(selected);
      const priorReplies = replies.length;
      const priorRoots = roots.length;
      assert.ok(generation);
      assert.equal(topics.info(selected).rootMessageId, topic.root);
      assert.equal(await submit(false), true);
      assert.equal(await submit(true), false);
      const completed = await until(() => {
        const session = db.getSession(selected);
        return session?.status === 'idle' && session.outcome === 'success' && session.lastSeq > before && session;
      }, 60_000);
      await topics.flush();
      await topics.flush();
      assert.equal(db.historyGeneration(selected), generation);
      assert.equal(topics.info(selected).rootMessageId, topic.root);
      assert.equal(roots.length, priorRoots);
      assert.deepEqual(replies.slice(priorReplies), [{ root: topic.root, body: answer }]);
      return completed.localId;
    }

    await topics.open(sessionId, false);
    await topics.flush();
    assert.equal(roots.length, 1);
    const completed = await reply(sessionId, roots[0].topic, answer,
      retry => text('hermes_smoke_resume', prompt, roots[0].topic, retry));
    resumed?.();
    assert.deepEqual(cards, []);

    if (create) {
      assert.equal(hub.canCreateHermes(paired.deviceId, work), true);
      const openProject = roots.length;
      assert.equal(await text('hermes_smoke_projects', '/projects'), true);
      const select = (id, root, label) => {
        const button = root.card.body.elements.find(element => element.tag === 'button' && label(element.text.content));
        const token = button?.behaviors?.[0]?.value?.token;
        assert.ok(token);
        return dispatch('card.action.trigger', id, {
          operator: { open_id: config.owner }, context: { open_message_id: root.topic.root, open_chat_id: chat },
          action: { value: { command: 'select', token } },
        });
      };
      assert.equal(await select('hermes_smoke_project', roots[openProject],
        label => label.startsWith(`${path.basename(work)} · ${deviceName}`)), true);
      const menu = roots.at(-1);
      const click = eventId => select(eventId, menu, label => label === '在此设备和项目新建会话');
      assert.equal(await click('hermes_smoke_create'), true);
      await topics.flush();
      const projectSessions = db.listProjectSessions(paired.deviceId, 'hermes', work, 10);
      const newSession = projectSessions.find(session => session.localId !== id);
      assert.equal(projectSessions.length, 2);
      assert.match(newSession?.localId ?? '', /^[0-9]{8}_[0-9]{6}_[a-f0-9]{6}$/);
      assert.equal(newSession.lastSeq, 0);
      assert.equal(newSession.controls.send, true);
      const root = roots.find(({ topic }) => topic.root === topics.info(newSession.id)?.rootMessageId);
      assert.ok(root);
      const beforeRetry = roots.length;
      await click('hermes_smoke_create_retry');
      await topics.flush();
      assert.equal(roots.length, beforeRetry);
      assert.equal(db.listProjectSessions(paired.deviceId, 'hermes', work, 10).length, 2);
      create.empty(newSession.localId);
      const generation = db.historyGeneration(newSession.id);
      const empty = await hub.readHistory(newSession.id, { limit: 8 });
      assert.deepEqual(empty.messages, []);
      assert.equal(empty.throughSeq, 0);
      assert.equal(empty.generation, generation);
      for (const [i, { prompt, answer }] of create.turns.entries()) {
        assert.equal(await reply(newSession.id, root.topic, answer,
          retry => text(`hermes_smoke_created_${i}`, prompt, root.topic, retry)), newSession.localId);
        assert.equal(db.historyGeneration(newSession.id), generation);
        create.continued(newSession.localId, i);
      }
      if (file) {
        file.begin();
        assert.equal(await reply(newSession.id, root.topic, file.answer, retry => receive(attachmentMessage, 'file',
          { file_key: attachmentKey, file_name: file.name }, root.topic, retry)), newSession.localId);
        assert.deepEqual(resourceReads, [`om_${attachmentMessage}`]);
        assert.equal(await text('hermes_smoke_file_export', `/file ${file.output}`, root.topic), true);
        assert.equal(await text('hermes_smoke_file_export', `/file ${file.output}`, root.topic, true), false);
        await topics.flush();
        await topics.flush();
        assert.equal(uploads.length, 1);
        assert.deepEqual(fileReplies, [{ root: root.topic.root, key: uploads[0] }]);
        assert.equal(db.historyGeneration(newSession.id), generation);
        file.complete(newSession.localId);
      }
    }
    return { code: 0, id: completed };
  } finally {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
      await childClosed;
      unobserve();
      const servers = [hub.wssNodes, hub.wssClients];
      for (const wss of servers) for (const socket of wss.clients) socket.terminate();
      await Promise.all(servers.map(wss => new Promise(resolve => wss.close(resolve))));
      if (http.listening) await new Promise(resolve => http.close(resolve));
      db.db.close();
    } finally { console.log = log; }
  }
}
