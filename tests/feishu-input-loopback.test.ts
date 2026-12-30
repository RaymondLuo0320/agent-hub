import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { parseFeishuEvent, type FeishuTransport } from '../server/src/feishu.ts';
import { Hub } from '../server/src/hub.ts';

const existing = '00000000-0000-4000-8000-000000000001';
const fresh = '00000000-0000-4000-8000-000000000002';

function answerButtons(element: any): { command: string; token: string }[] {
  if (!element || typeof element !== 'object') return [];
  const value = element.tag === 'button' && element.behaviors?.[0]?.value;
  return value?.command === 'answer' ? [value] : Object.values(element).flatMap(answerButtons);
}

// The same NDJSON stream carries both client RPCs and responses to server RPCs.
const appServer = `#!${process.execPath}
const fs = require('node:fs');
const send = message => console.log(JSON.stringify(message));
const notify = (method, params) => send({method, params});
let threadId, turn, requestId;
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  fs.appendFileSync('rpc.jsonl', line + '\\n');
  const {id, method, params} = JSON.parse(line);
  if (method === 'initialize') return send({id, result:{}});
  if (method === 'thread/start' || method === 'thread/resume') {
    threadId = params.threadId || '${fresh}';
    return send({id, result:{thread:{id:threadId, cwd:params.cwd}}});
  }
  if (method === 'turn/start') {
    turn = {id:require('node:crypto').randomUUID(), status:'inProgress'};
    requestId = threadId === '${fresh}' ? 0 : 'request-one';
    send({id, result:{turn}});
    notify('turn/started', {threadId, turn});
    send({id:requestId, method:'item/tool/requestUserInput', params:{
      threadId, turnId:turn.id, itemId:'item-one', isBlocking:true, autoResolutionMs:null,
      questions:[{id:'format', header:'格式', question:'请选择导出格式', isSecret:false, isOther:false,
        options:[{label:'CSV', description:'表格'}, {label:'JSON', description:'结构化数据'}]}]
    }});
  } else if (!method && id === requestId) {
    notify('serverRequest/resolved', {threadId, requestId});
    if (id === 'request-one') {
      requestId = 0;
      return send({id:requestId, method:'mcpServer/elicitation/request', params:{
        threadId, turnId:turn.id, serverName:'fixture', mode:'form', requestedSchema:{type:'object', properties:{}},
        _meta:{codex_approval_kind:'mcp_tool_call', tool_name:'view_sample', tool_params:{record_id:'PRIVATE'}}
      }});
    }
    if (threadId === '${existing}') return; // Simulate a long-running tool after the decision.
    notify('turn/completed', {threadId, turn:{...turn, status:'completed'}});
  } else if (method === 'turn/interrupt') {
    send({id, result:{}});
    notify('turn/completed', {threadId, turn:{...turn, status:'interrupted'}});
  } else if (method === 'thread/unsubscribe') send({id, result:{status:'unsubscribed'}});
});
`;

test('Feishu choices answer Codex on the original stdio request for resumed and new threads', { timeout: 25_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'ah-input-'));
  const db = new HubDB(':memory:');
  const server = createServer();
  const hub = new Hub(db, server);
  let stopNode: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopNode?.();
    for (const wss of [hub.wssNodes, hub.wssClients]) {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const paired = db.exchangePairCode(db.createPairCode(), { name: 'Input fixture', platform: process.platform, adapters: ['codex'] });
  assert.ok(paired);
  const cli = process.platform === 'win32' ? join(cwd, 'node_modules/@openai/codex/bin/codex.js') : join(cwd, 'codex');
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, appServer, { mode: 0o755 });
  await writeFile(join(cwd, 'node.json'), JSON.stringify({ ...paired, deviceName: 'Input fixture', hub: `ws://127.0.0.1:${address.port}` }));
  await mkdir(join(cwd, 'sessions'));
  const rollout = join(cwd, 'sessions', `rollout-2026-01-01T00-00-00-${existing}.jsonl`);
  const old = new Date(Date.now() - 120_000);
  await writeFile(rollout, [
    { type: 'session_meta', payload: { id: existing, originator: 'agenthub', cwd } },
    { type: 'event_msg', timestamp: old.toISOString(), payload: { type: 'task_started' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await utimes(rollout, old, old);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/src/index.ts', import.meta.url))], {
    cwd, stdio: 'ignore', env: { PATH: cwd, HOME: cwd, USERPROFILE: cwd, SystemRoot: process.env.SystemRoot,
      CODEX_HOME: cwd, CODEX_APP_TOOLS_PIPE_PATH: 'disabled', AGENTHUB_NODE_CONFIG_DIR: cwd, AGENTHUB_ADAPTERS: 'codex',
      AGENTHUB_POLL_MS: '100' },
  });
  const closed = once(child, 'close');
  stopNode = async () => { child.kill(); await closed; };

  const cfg = { appId: 'cli_fixture', owner: 'ou_owner' };
  const chat = 'oc_fixture';
  const cards: { root: string; card: unknown; message: string }[] = [];
  let count = 0;
  const transport: FeishuTransport = {
    async createRoot() { return { root: `om_root_${++count}`, thread: `omt_${count}`, chat }; },
    async updateRoot() {}, async reply() {},
    async replyCard(root, card) {
      const message = `om_input_${cards.length}`;
      cards.push({ root, card, message });
      return { thread: `omt_${count}`, message };
    },
  };
  const topics = new FeishuTopics(db, hub, transport, cfg);
  const dm = new FeishuDM(db, hub, topics, transport, cfg);
  hub.observeSessions(change => topics.observe(change));
  async function waitFor(label: string, ready: () => boolean) {
    const deadline = Date.now() + 6000;
    while (!ready()) {
      assert.equal(child.exitCode, null, 'Fixture Node exited');
      assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
      await delay(20, undefined, { signal: t.signal });
      await topics.flush();
    }
  }
  const { deviceId } = paired;
  const rpc = () => readFileSync(join(cwd, 'rpc.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  await waitFor('Codex discovery', () => !!db.getSession(`${deviceId}:${existing}`)?.controls?.send);
  assert.equal(db.getSession(`${deviceId}:${existing}`)?.status, 'idle');
  for (const [i, id] of [existing, fresh].entries()) {
    if (id === fresh) await hub.createSession({ deviceId, agent: 'codex', cwd }, { source: 'feishu' });
    const session = `${deviceId}:${id}`;
    topics.setMode(session, 'active');
    await topics.flush();
    const root = topics.info(session).rootMessageId;
    assert.ok(root);
    const index = cards.length;
    await dm.dispatch({ kind: 'text', chat, root, thread: `omt_${count}`, related: true, message: `om_prompt_${i}`,
      eventId: `message:om_prompt_${i}`, text: '导出' });
    assert.equal(rpc().findLast(m => m.method === 'turn/start')?.params.input[0].text, '导出');
    await waitFor('in-topic question', () => cards.length > index);
    const { card, message } = cards[index];
    assert.equal(cards[index].root, root);
    assert.match(JSON.stringify(card), /请选择导出格式/);
    const values = answerButtons(card);
    assert.ok(values[1]?.token);
    const click = (suffix: string, value = values[1], target = message) => {
      const event = parseFeishuEvent(cfg, 'action', { app_id: cfg.appId, event_id: `click_${i}_${suffix}`,
        operator: { open_id: cfg.owner }, context: { open_chat_id: chat, open_message_id: target }, action: { value } });
      assert.ok(event);
      return dm.dispatch(event);
    };
    await Promise.all([click('submit'), click('submit'), click('repeat', values[0])]);
    if (id === existing) {
      await waitFor('MCP approval', () => cards.length > index + 1 && db.getSession(session)?.status === 'waiting_input');
      const mcp = cards[index + 1];
      assert.equal(mcp.root, root);
      assert.match(JSON.stringify(mcp.card), /view_sample.*允许本次/);
      assert.doesNotMatch(JSON.stringify(mcp.card), /PRIVATE/);
      assert.equal(db.getSession(session)?.controls?.stop, true);
      const allow = answerButtons(mcp.card)[0];
      await click('approve', allow, mcp.message);
      await click('duplicate', allow, mcp.message);
      await waitFor('running despite stale rollout', () => db.getSession(session)?.status === 'running');
      await hub.stopSession(session);
      await waitFor('writer released', () => db.getSession(session)?.status === 'idle' && !db.getSession(session)?.controls?.stop);
    }
    await waitFor('completed turn', () => rpc().some(m => m.method === 'thread/unsubscribe' && m.params.threadId === id));
    await click('stale');
    await topics.flush();
  }
  const calls = rpc();
  assert.deepEqual(calls.filter(m => m.method === 'thread/start' || m.method === 'thread/resume')
    .map(m => m.params.config['features.default_mode_request_user_input']), [true, true]);
  assert.deepEqual(calls.filter(m => m.method === 'turn/start').map(m => m.params.threadId), [existing, fresh]);
  const answer = { answers: { format: { answers: ['JSON'] } } };
  assert.deepEqual(calls.filter(m => !m.method), [
    { id: 'request-one', result: answer },
    { id: 0, result: { action: 'accept', content: {}, _meta: null } },
    { id: 0, result: answer },
  ]);
});
