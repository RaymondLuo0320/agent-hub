import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { HubDB } from '../server/src/db.ts';
import { Hub, type SessionChange } from '../server/src/hub.ts';
import { OrcaWriterBusyError } from '../shared/types.ts';

// Exercise the actual HTTP route, WS transport and sqlite repository without any agent backend.
test('send waits for the selected device; foreign ACKs, refusal, queueing and disconnect are distinguished', {timeout: 20000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agenthub-routing-'));
  const server = spawn(process.execPath, [fileURLToPath(new URL('../server/src/index.ts', import.meta.url))], {
    env: {...process.env, AGENTHUB_HOST:'127.0.0.1', AGENTHUB_PORT:'0', AGENTHUB_DATA:dir, AGENTHUB_USER_TOKEN:'integration-only',
      FEISHU_APP_ID:'cli_fixture', FEISHU_APP_SECRET:'', FEISHU_TENANT_KEY:'fixture'},
    stdio:['ignore','pipe','pipe'], windowsHide:true,
  });
  const closed = once(server, 'exit');
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    server.kill(); await closed;
    await rm(dir, {recursive:true, force:true, maxRetries:3});
  });
  const url = await new Promise<string>((resolve, reject) => {
    let startup = '';
    server.stdout.on('data', data => {startup += data; const m = startup.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve(m[1]);});
    server.once('error', reject); server.once('exit', () => reject(new Error('Hub exited')));
  });
  async function api(path: string, payload?: unknown) {
    return fetch(url + path, {method:payload === undefined ? 'GET' : 'POST', headers:{Authorization:'Bearer integration-only','Content-Type':'application/json'}, body:JSON.stringify(payload)});
  }
  async function pair(name: string) {
    const {code} = await (await api('/api/pair/code', {})).json();
    return (await api('/api/pair/exchange', {code,name,platform:'fixture',adapters:['codex']})).json();
  }
  async function connect(device: any) {
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/ws/node?deviceId=${device.deviceId}&token=${device.token}`);
    sockets.push(ws); await once(ws, 'open'); return ws;
  }
  function emit(ws: WebSocket, name: string, payload: any) { ws.send(JSON.stringify({name,payload})); }
  const [a,b] = await Promise.all([pair('one'),pair('two')]);
  const one = await connect(a); const two = await connect(b);
  const id = `${a.deviceId}:t`;
  emit(one, 'session.upsert', {session:{localId:'t', agent:'codex',cwd:'fixture',title:'example',status:'idle',createdAt:1,updatedAt:1,lastSeq:0}});
  // A ping sent on the same socket is processed after the upsert.
  const pong = once(one, 'pong'); one.ping(); await pong;
  const send = () => api('/api/session/send', {sessionId:id,text:'fixture'});
  const rejectedCommand = once(one, 'message'); const rejected = send();
  const [{id:rid}] = (await rejectedCommand).slice(0,1).map(x=>JSON.parse(x.toString()));
  emit(two,'ack',{for:rid,ok:true,result:{delivery:'accepted'}});
  const barrier = once(two,'pong'); two.ping(); await barrier;
  emit(one,'error',{for:rid,error:'fixture refused'});
  assert.equal((await rejected).status,409);
  const busyCommand = once(one, 'message');
  const busy = send();
  emit(one, 'error', { for: JSON.parse((await busyCommand)[0].toString()).id,
    code: OrcaWriterBusyError.code, error: 'fixture private diagnostic' });
  const refusal = await busy;
  assert.equal(refusal.status, 409);
  assert.equal((await refusal.json()).error, new OrcaWriterBusyError().message);
  const cmd2 = once(one, 'message'); const queued = send();
  emit(one,'ack',{for:JSON.parse((await cmd2)[0].toString()).id,ok:true,result:{delivery:'queued'}});
  assert.deepEqual(await (await queued).json(),{ok:true,delivery:'queued'});
  const cmd3 = once(one, 'message'); const interrupted = send(); await cmd3;
  const replacement = await connect(a);
  assert.equal((await interrupted).status,409);
  const cmd4 = once(replacement, 'message'); const accepted = send();
  emit(replacement,'ack',{for:JSON.parse((await cmd4)[0].toString()).id,ok:true,result:{delivery:'accepted'}});
  assert.deepEqual(await (await accepted).json(),{ok:true,delivery:'accepted'});
  assert.equal((await api('/connector/feishu/event',{type:'fixture'})).status,503);

  const watch = once(replacement, 'message');
  emit(replacement, 'hello', { history: true, device: { name: 'one', platform: 'fixture', adapters: ['codex'] } });
  const { id: watchId, name: watchName } = JSON.parse((await watch)[0].toString());
  assert.equal(watchName, 'session.watch');
  emit(replacement, 'ack', { for: watchId, ok: true });
  emit(replacement, 'session.upsert', { generation: 'one', baseline: true,
    session: { localId: 't', agent: 'codex', cwd: 'fixture', title: 'example', status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 9 } });
  const upserted = once(replacement, 'pong'); replacement.ping(); await upserted;
  const path = `/api/session/messages?id=${encodeURIComponent(id)}`;
  const pageCommand = once(replacement, 'message');
  const requested = api(`${path}&before=9&limit=2`);
  const command = JSON.parse((await pageCommand)[0].toString());
  assert.equal(command.name, 'session.history');
  assert.deepEqual(command.payload, { agent: 'codex', sessionId: 't', beforeSeq: 9, limit: 2 });
  const older = { seq: 5, time: 5, sessionId: 't', kind: 'assistant', role: 'assistant', text: 'older only' };
  emit(replacement, 'ack', { for: command.id, ok: true,
    result: { messages: [older], generation: 'one', throughSeq: 9, hasMore: false } });
  assert.deepEqual(await (await requested).json(), {
    messages: [{ ...older, sessionId: id }], generation: 'one', throughSeq: 9, hasMore: false, offline: false,
  });
  assert.equal((await api(`${path}&before=9&from=2`)).status, 400);
});

test('Hub turn observers receive newly appended public prompts but not snapshot or duplicate prompts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agenthub-routing-prompts-'));
  const db = new HubDB(join(dir, 'db'));
  const server = createServer();
  const hub = new Hub(db, server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const device = db.exchangePairCode(db.createPairCode(), { name: 'fixture', platform: 'fixture', adapters: ['codex'] })!;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?deviceId=${device.deviceId}&token=${device.token}`);
  t.after(async () => {
    socket.close();
    await new Promise<void>(resolve => hub.wssNodes.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(socket, 'open');
  const seen: SessionChange[] = [];
  hub.observeSessions(change => seen.push(change));
  const sessionId = 'fixture';
  const emit = (name: string, payload: unknown) => socket.send(JSON.stringify({ name, payload }));
  const barrier = async () => { const pong = once(socket, 'pong'); socket.ping(); await pong; };
  const prompt = (seq: number, text: string) => ({ sessionId, seq, role: 'user', kind: 'user', text, time: 1 });
  emit('session.upsert', { session: { localId: sessionId, agent: 'codex', cwd: '/fixture', title: 'fixture', status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 0 } });
  emit('session.append', { sessionId, agent: 'codex', replace: true, lastSeq: 1, messages: [prompt(1, 'history')] });
  await barrier();
  assert.deepEqual(seen.map(change => [change.cause, change.prompts]), [['replacement', undefined]]);
  emit('session.append', { sessionId, agent: 'codex', lastSeq: 3, messages: [prompt(1, 'history'), prompt(2, '<system-reminder>ignored</system-reminder>'), prompt(3, 'live')] });
  await barrier();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].prompts?.map(p => [p.seq, p.text]), [[3, 'live']]);
  emit('session.append', { sessionId, agent: 'codex', lastSeq: 3, messages: [prompt(3, 'live')] });
  await barrier();
  assert.equal(seen.length, 2);
});
