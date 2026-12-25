import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AntigravityAdapter,
  extractAgentApiMessageText,
  extractAntigravityUserText,
  formatAntigravityLocalId,
  parseAntigravityLocalId,
  parseWorkspaceUris,
} from '../agent/src/antigravity-adapter.ts';
import { AntigravityBridgeServer } from '../agent/src/antigravity-bridge.ts';
import { receiptState, sendMessageArgs } from '../integration/antigravity-sidecar/bridge.mjs';

test('extracts desktop USER_REQUEST and agentapi SYSTEM_MESSAGE while ignoring task notifications', () => {
  assert.equal(
    extractAntigravityUserText('<USER_REQUEST>\nhello desktop\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>'),
    'hello desktop',
  );
  assert.equal(
    extractAntigravityUserText('The following is a <SYSTEM_MESSAGE>background task</SYSTEM_MESSAGE>'),
    '',
  );
  const agentapiRow = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n'
    + '[Message] timestamp=2026-12-23T15:07:09Z sender=system priority=MESSAGE_PRIORITY_HIGH content=第一行\n第二行\n</SYSTEM_MESSAGE>';
  assert.equal(extractAgentApiMessageText(agentapiRow), '第一行\n第二行');

  const taskRow = '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T15:07:09Z sender=conv-1/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>';
  assert.equal(extractAgentApiMessageText(taskRow), '');
});

test('formats and parses app/ide localIds and workspace URIs cleanly', () => {
  const nativeId = '11111111-2222-4333-8444-555555555555';
  const appId = formatAntigravityLocalId('app', nativeId);
  assert.equal(appId, `app:${nativeId}`);
  assert.deepEqual(parseAntigravityLocalId(appId), { source: 'app', nativeId });
  assert.deepEqual(parseAntigravityLocalId(`ide:${nativeId}`), { source: 'ide', nativeId });
  assert.equal(parseAntigravityLocalId(nativeId), undefined);

  const expected = process.platform === 'win32' ? 'c:\\work\\demo' : '/work/demo';
  const uri = process.platform === 'win32' ? 'file:///c%3A/work/demo' : 'file:///work/demo';
  assert.equal(parseWorkspaceUris(JSON.stringify([uri])), expected);
});

test('AntigravityAdapter indexes App & IDE transcripts, filters subagents, and tracks agentapi turns', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-ag-'));
  const appHome = path.join(root, 'antigravity');
  const ideHome = path.join(root, 'antigravity-ide');
  fs.mkdirSync(appHome, { recursive: true });
  fs.mkdirSync(ideHome, { recursive: true });
  try {
    const db = new DatabaseSync(path.join(appHome, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        workspace_uris TEXT NOT NULL DEFAULT "[]",
        status TEXT NOT NULL DEFAULT "",
        last_modified_time DATETIME NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        killed NUMERIC NOT NULL DEFAULT 0
      );
    `);
    const appSid = '11111111-2222-3333-4444-555555555555';
    const subSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const ideSid = '99999999-8888-7777-6666-555555555555';
    const uri = process.platform === 'win32' ? 'file:///c%3A/work/demo' : 'file:///work/demo';
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(appSid, 'App Conv A', JSON.stringify([uri]), 'CASCADE_RUN_STATUS_IDLE', '2026-12-23T12:00:00Z', '');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(subSid, 'Child Conv', JSON.stringify([uri]), 'CASCADE_RUN_STATUS_IDLE', '2026-12-23T12:01:00Z', appSid);
    db.close();

    const appLogDir = path.join(appHome, 'brain', appSid, '.system_generated', 'logs');
    fs.mkdirSync(appLogDir, { recursive: true });
    const appTranscript = path.join(appLogDir, 'transcript.jsonl');
    fs.writeFileSync(appTranscript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-23T12:00:00Z', content: '<USER_REQUEST>\n记住 KITE\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-23T12:00:01Z', content: '收到' }),
    ].join('\n') + '\n', 'utf8');

    // Child sessions can have their own transcript in the directory fallback.
    const childLogDir = path.join(appHome, 'brain', subSid, '.system_generated', 'logs');
    fs.mkdirSync(childLogDir, { recursive: true });
    fs.copyFileSync(appTranscript, path.join(childLogDir, 'transcript.jsonl'));

    const ideLogDir = path.join(ideHome, 'brain', ideSid, '.system_generated', 'logs');
    fs.mkdirSync(ideLogDir, { recursive: true });
    fs.writeFileSync(path.join(ideLogDir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-23T11:00:00Z', content: '<USER_REQUEST>\nIDE hello\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-23T11:00:01Z', content: 'IDE reply' }),
    ].join('\n') + '\n', 'utf8');

    const adapter = new AntigravityAdapter(appHome, ideHome);
    const list = adapter.list(() => false);
    assert.equal(list.length, 2);
    const appSession = list.find(s => s.localId === `app:${appSid}`)!;
    const ideSession = list.find(s => s.localId === `ide:${ideSid}`)!;
    assert.equal(appSession.originator, 'antigravity_app');
    assert.equal(appSession.title, 'App Conv A');
    assert.equal(ideSession.originator, 'antigravity_ide');
    adapter.discard(appSession.localId, appSession.file, appSession.revision);

    // Append an agentapi-delivered turn and verify both user prompt and assistant reply + turn result
    fs.appendFileSync(appTranscript, [
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-23T12:05:00Z',
        content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T12:05:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=回复测试词\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-23T12:05:02Z', content: 'KITE' }),
    ].join('\n') + '\n', 'utf8');

    const next = adapter.list(() => true).find(s => s.localId === `app:${appSid}`)!;
    const delta = adapter.readNew(next.localId, next.file, next.revision);
    const results = adapter.takeResults(next.file);
    assert.equal(delta.length, 2);
    assert.equal(delta[0].role, 'user');
    assert.equal(delta[0].text, '回复测试词');
    assert.equal(delta[1].role, 'assistant');
    assert.equal(delta[1].text, 'KITE');
    assert.equal(results.length, 1);
    assert.equal(results[0].outcome, 'success');
    const restarted = new AntigravityAdapter(appHome, ideHome);
    restarted.restoreCheckpoints(adapter.checkpoints());
    const restored = restarted.list(() => true).find(s => s.localId === next.localId)!;
    assert.equal(restored.generation, next.generation);
    assert.deepEqual(restarted.readNew(restored.localId, restored.file, restored.revision), []);
    assert.deepEqual(restarted.takeResults(restored.file), []);
    fs.appendFileSync(appTranscript, [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>cancel test</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'CANCELLED' }),
    ].join('\n') + '\n');
    const cancelled = restarted.list(() => true).find(s => s.localId === next.localId)!;
    assert.equal(restarted.readNew(cancelled.localId, cancelled.file, cancelled.revision).length, 1);
    assert.deepEqual(restarted.takeResults(cancelled.file), [{ startSeq: 5, seq: 6, outcome: 'cancellation' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AntigravityBridgeServer delivers native UUID over local IPC and rejects offline or IDE sessions', { timeout: 5000 }, async () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\agenthub-ag-test-${randomUUID()}`
    : path.join(os.tmpdir(), `agenthub-ag-test-${randomUUID()}.sock`);
  const states: boolean[] = [];
  const online = Promise.withResolvers<void>();
  const offline = Promise.withResolvers<void>();
  const server = new AntigravityBridgeServer(endpoint, ready => {
    states.push(ready);
    (ready ? online : offline).resolve();
  });
  await server.start();
  try {
    const nativeId = '11111111-2222-4333-8444-555555555555';
    assert.deepEqual(sendMessageArgs(['agentapi'], nativeId, 'hello'), ['agentapi', 'send-message', '--as-user', nativeId, 'hello']);
    assert.deepEqual(sendMessageArgs([], nativeId, 'hello'), ['send-message', '--as-user', nativeId, 'hello']);
    // Offline refusal
    await assert.rejects(() => server.send({ localId: `app:${nativeId}` }, 'req-1', 'hi'), /未在线/);
    // IDE read-only refusal
    await assert.rejects(() => server.send({ localId: `ide:${nativeId}` }, 'req-2', 'hi'), /仅 Antigravity 桌面端 App/);

    // Connect mock Sidecar client
    const received: any[] = [];
    const receipt = (recipientId: string) => JSON.stringify({ response: { sendMessage: { recipientId } } });
    let stdout = receipt(nativeId);
    const client = net.createConnection(endpoint);
    await new Promise<void>(resolve => client.once('connect', resolve));
    client.setEncoding('utf8');
    let buf = '';
    client.on('data', chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        received.push(msg);
        const state = receiptState(stdout, msg.conversationId);
        client.write(`${JSON.stringify({ op: 'result', requestId: msg.requestId, state })}\n`);
      }
    });
    client.write(`${JSON.stringify({ op: 'hello', pid: process.pid, platform: process.platform, agentapiAvailable: true })}\n`);
    await online.promise;
    assert.equal(server.connected, true);
    assert.deepEqual(states, [true]);

    await server.send({ localId: `app:${nativeId}` }, 'req-3', 'hello from feishu');
    assert.equal(received.length, 1);
    assert.equal(received[0].op, 'send');
    assert.equal(received[0].requestId, 'req-3');
    assert.equal(received[0].conversationId, nativeId);
    assert.equal(received[0].text, 'hello from feishu');

    for (const output of ['', 'not JSON', '{}', receipt(randomUUID())]) {
      stdout = output;
      const count = received.length;
      await assert.rejects(server.send({ localId: `app:${nativeId}` }, randomUUID(), 'test'), /未确认/);
      assert.equal(received.length, count + 1);
    }
    client.destroy();
    await offline.promise;
    assert.equal(server.connected, false);
    assert.deepEqual(states, [true, false]);
  } finally {
    server.close();
  }
});
