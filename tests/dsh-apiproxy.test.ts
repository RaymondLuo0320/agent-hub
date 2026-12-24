import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { DshApiProxyClient } from '../agent/src/dsh-apiproxy.ts';
import type { SessionUpsertPayload } from '../shared/types.ts';

const origin = 'http://127.0.0.1:3080';
const reply = (rpcId: string, value: unknown) => ({ type: 'server-response', rpcId, result: { ok: true, value } });
const readOnly = { send: false, stop: false, model: false };
const mainControls = { send: true, stop: true, model: true };
const childControls = { send: true, stop: true, model: false };

test('apiproxy uses flat dot-method requests and never replays writes with an ambiguous or rejected ack', async t => {
  const rpcIds = new Set<string>();
  const calls: unknown[] = [];
  let fault = '';
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    const { type, rpcId, method, payload } = JSON.parse(options!.body as string);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, `/api/${method}`);
    assert.equal(options!.method, 'POST');
    assert.equal(options!.redirect, 'error');
    assert.equal(new Headers(options!.headers).get('Cookie'), null);
    assert.equal(type, 'client-request');
    assert.equal(typeof rpcId, 'string');
    assert.equal(rpcIds.has(rpcId), false);
    rpcIds.add(rpcId);
    calls.push([method, payload]);
    switch (fault) {
      case 'transport': throw new Error('connection reset');
      case 'http': return new Response(null, { status: 401 });
      case 'correlation': return Response.json(reply('other', { accepted: true }));
      case 'type': return Response.json({ ...reply(rpcId, { accepted: true }), type: 'other' });
      case 'rpc': return Response.json({ type: 'server-response', rpcId, result: { ok: false } });
      case 'rejected': return Response.json(reply(rpcId, { accepted: false }));
    }
    const value = ({
      'session.list': { items: [{ sessionId: 'old', running: false }] },
      'llm.models': { groups: [{ id: 'provider', name: 'Provider', models: [{ id: 'm', name: 'Model' }] }], failures: [] },
      'session.create': { sessionId: 'new' },
      'session.selectModel': { selected: { provider: 'provider', model: 'm' } },
    } as Record<string, unknown>)[method] ?? { accepted: true };
    return Response.json(reply(rpcId, value));
  });
  assert.throws(() => new DshApiProxyClient('http://example.test:3080'), /loopback/);
  const client = new DshApiProxyClient(origin);
  await client.refresh();
  assert.deepEqual(await client.getState('old'), { active: false, running: false, pendingInput: [] });
  assert.deepEqual(await client.modelCatalog(), {
    default: { provider: '', model: '' },
    groups: [{ id: 'provider', name: 'Provider', models: [{ id: 'm', name: 'Model' }] }], failures: [],
  });
  assert.deepEqual(await client.createSession('/work', 'fixture'), { sessionId: 'new' });
  assert.deepEqual(client.controls('new'), mainControls);
  const before = () => { calls.push('beforeSend'); };
  assert.deepEqual(await client.prompt('new', 'hi', before), { delivery: 'queued' });
  await client.selectModel('new', 'provider', 'm', 'high');
  await client.cancel('new');
  const prompt = ['session.prompt', { sessionId: 'new', mode: 'queue', content: [{ type: 'text', text: 'hi' }] }];
  assert.deepEqual(calls, [
    ['session.list', {}], ['llm.models', {}], ['session.create', { cwd: '/work', agentPreset: 'fixture' }],
    'beforeSend', prompt,
    ['session.selectModel', { sessionId: 'new', provider: 'provider', model: 'm', reasoningEffort: 'high' }],
    ['session.cancel', { sessionId: 'new' }],
  ]);
  for (const [failure, error] of [
    ['transport', /connection reset/], ['http', /HTTP 401/], ['correlation', /回执/],
    ['type', /回执/], ['rpc', /回执/], ['rejected', /未确认/],
  ] as const) {
    calls.length = 0;
    fault = failure;
    await assert.rejects(client.prompt('new', 'hi', before), error);
    assert.deepEqual(calls, ['beforeSend', prompt]);
  }
  calls.length = 0;
  await assert.rejects(client.prompt('new', 'hi', () => { before(); throw new Error('generation changed'); }), /generation changed/);
  assert.deepEqual(calls, ['beforeSend']);
});

test('creation survives a list already in flight, but an authoritative omission removes the temporary route', async t => {
  const olderList = Promise.withResolvers<void>();
  let queries = 0, prompts = 0;
  t.mock.method(globalThis, 'fetch', async (_input: string, options?: RequestInit) => {
    const { method, rpcId } = JSON.parse(options!.body as string);
    if (method === 'session.list') {
      if (++queries === 1) await olderList.promise;
      return Response.json(reply(rpcId, { items: [] }));
    }
    if (method === 'session.create') return Response.json(reply(rpcId, { sessionId: 'new' }));
    assert.equal(method, 'session.prompt');
    prompts++;
    return Response.json(reply(rpcId, { accepted: true }));
  });
  const client = new DshApiProxyClient(origin);
  const olderRefresh = client.refresh();
  assert.equal(queries, 1);
  await client.createSession('/work');
  assert.deepEqual(client.controls('new'), mainControls);
  olderList.resolve();
  await olderRefresh;
  assert.deepEqual(await client.prompt('new', 'first'), { delivery: 'queued' });
  await client.refresh();
  assert.deepEqual(client.controls('new'), readOnly);
  await assert.rejects(client.prompt('new', 'missing session'), /只读/);
  assert.equal(prompts, 1);
});

test('slow parent checks do not block main refreshes or restore ownership for a moved child', async t => {
  const slowParent = Promise.withResolvers<void>();
  const fastParentPublished = Promise.withResolvers<void>();
  const stalePublished = Promise.withResolvers<void>();
  let newList = false;
  const probes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: string, options?: RequestInit) => {
    const { method, rpcId, payload } = JSON.parse(options!.body as string);
    if (method === 'session.list') return Response.json(reply(rpcId, { items: [
      { sessionId: 'main', running: !newList },
      { sessionId: 'moved', origin: 'subagent', parentSessionId: newList ? 'fast' : 'slow' },
      { sessionId: 'peer', origin: 'subagent', parentSessionId: 'fast' },
      { sessionId: 'other-slow-child', origin: 'subagent', parentSessionId: 'slow' },
    ] }));
    assert.equal(method, 'subagent.list');
    probes.push(payload.parentSessionId);
    if (payload.parentSessionId === 'slow') {
      await slowParent.promise;
      return Response.json(reply(rpcId, { parentAvailable: true, entries: [
        { kind: 'child', id: 'moved', mode: 'continuable', activity: 'running' },
        { kind: 'child', id: 'other-slow-child', mode: 'continuable', activity: 'running' },
      ] }));
    }
    return Response.json(reply(rpcId, { parentAvailable: true, entries: [
      { kind: 'child', id: 'peer', mode: 'continuable', activity: 'inactive' },
    ] }));
  });
  const client = new DshApiProxyClient(origin);
  await client.refresh(1, () => {
    if (client.controls('peer').send) fastParentPublished.resolve();
    if (client.controls('other-slow-child').send) stalePublished.resolve();
  });
  assert.deepEqual(client.controls('main'), mainControls);
  assert.deepEqual(client.activity('main'), { running: true, fileVersion: 1 });
  assert.deepEqual(client.controls('moved'), readOnly);
  await fastParentPublished.promise;
  assert.deepEqual(client.controls('peer'), childControls);

  newList = true;
  await client.refresh(2);
  assert.deepEqual(client.activity('main'), { running: false, fileVersion: 2 });
  assert.deepEqual(probes, ['slow', 'fast', 'fast']);
  slowParent.resolve();
  await stalePublished.promise;
  assert.deepEqual(client.controls('other-slow-child'), childControls);
  assert.deepEqual(client.activity('other-slow-child'), { running: true, fileVersion: 1 });
  assert.deepEqual(client.controls('moved'), readOnly);
  assert.equal(client.activity('moved'), undefined);
});

test('apiproxy Node refreshes controls without changing history, dispatches by ownership, and sends before a new file exists', { timeout: 15_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-dsh-api-'));
  const cwd = path.join(dir, 'project');
  const root = path.join(dir, 'sessions');
  const sessions: { sessionId: string; running: boolean; origin?: string; parentSessionId?: string; projections?: object }[] = [
    { sessionId: 'main', running: true, projections: { ignored: true } },
    { sessionId: 'fork', origin: 'fork', parentSessionId: 'main', running: false },
    { sessionId: 'child', origin: 'subagent', parentSessionId: 'main', running: false },
    { sessionId: 'once', origin: 'subagent', parentSessionId: 'main', running: false },
    { sessionId: 'orphan', origin: 'subagent', parentSessionId: 'other', running: true },
    { sessionId: 'diagnostic', origin: 'subagent', parentSessionId: 'main', running: false },
    { sessionId: 'unowned', origin: 'subagent', running: false },
  ];
  const oldHistory = [{ type: 'user/message', time: 1, data: { role: 'user', content: 'existing history' } },
    { type: 'turn/end', data: { reason: 'completed' } }];
  const fileOnly = [{ type: 'user/message', data: { role: 'user', content: 'file-only status' } },
    { type: 'approval/asked' }];
  async function sessionFile(id: string, events: unknown[] = []) {
    const folder = path.join(root, 'project', id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'session.v4.jsonl'),
      [{ type: 'session', version: 4, id, cwd, createdAt: 1 }, ...events].map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  await fs.mkdir(cwd);
  for (const { sessionId } of sessions) {
    await sessionFile(sessionId, sessionId === 'main' ? oldHistory : sessionId === 'orphan' ? fileOnly : []);
  }
  await sessionFile('not-in-native-list', fileOnly);

  let online = false, parentAvailable = false;
  let heldList: Promise<void> | undefined;
  const heldCreate = Promise.withResolvers<void>();
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const transportErrors: unknown[] = [];
  const api = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { type, rpcId, method, payload } = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(type, 'client-request');
      assert.equal(req.method, 'POST');
      assert.equal(req.url, `/api/${method}`);
      assert.equal(req.headers.cookie, undefined);
      calls.push({ method, payload });
      if (!online || (method === 'subagent.list' && payload.parentSessionId === 'other')) {
        res.writeHead(503).end();
        return;
      }
      let value;
      switch (method) {
        case 'session.list':
          value = { items: sessions.map(row => ({ ...row })) };
          if (heldList) await heldList;
          break;
        case 'subagent.list':
          value = { parentAvailable, entries: [
            { kind: 'child', id: 'child', mode: 'continuable', activity: 'running' },
            { kind: 'child', id: 'once', mode: 'one-shot', activity: 'inactive' },
            { kind: 'diagnostic', id: 'diagnostic', mode: 'continuable', activity: 'running' },
          ] };
          break;
        case 'session.create':
          if (payload.agentPreset === 'late-ack') {
            await heldCreate.promise;
            value = { sessionId: 'created-before-ack' };
          } else value = { sessionId: 'new' };
          break;
        case 'subagent.prompt': value = { messageId: 'native-child-message' }; break;
        case 'session.prompt': case 'subagent.interrupt': case 'session.cancel':
          value = { accepted: true }; break;
        default: throw new Error(`Unexpected DSH method ${method}`);
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reply(rpcId, value)));
    } catch (error) {
      transportErrors.push(error);
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await Promise.all([once(api, 'listening'), once(hub, 'listening')]);
  const addr = api.address();
  const wss = hub.address();
  assert.ok(addr && typeof addr === 'object' && wss && typeof wss === 'object');
  await fs.writeFile(path.join(dir, 'node.json'),
    JSON.stringify({ deviceId: 'device', deviceName: 'fixture', token: 'fixture', hub: `ws://127.0.0.1:${wss.port}` }));
  await fs.writeFile(path.join(dir, 'dsh.json'), JSON.stringify({ protocol: 'apiproxy', guiUrl: `http://127.0.0.1:${addr.port}` }));
  const entry = new URL('../agent/src/index.ts', import.meta.url);
  // Expose the real scheduled 10-second tick so transitions do not need wall-clock sleeps.
  const source = `
    import {main} from ${JSON.stringify(entry.href)};
    const original = globalThis.setInterval;
    const ticks = [];
    globalThis.setInterval = (fn, ms, ...args) => {
      if (ms !== 10_000) return original(fn, ms, ...args);
      ticks.push(() => fn(...args));
    };
    process.on('message', async () => {
      await Promise.all(ticks.map(tick => tick()));
      process.send('tick-finished');
    });
    await main({configDir: ${JSON.stringify(dir)}});
  `;
  const upserts: SessionUpsertPayload[] = [];
  const frames: any[] = [];
  const connected = once(hub, 'connection');
  hub.on('connection', socket => socket.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    frames.push(frame);
    if (frame.name === 'session.upsert') upserts.push(frame.payload);
  }));
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
    env: {
      SystemRoot: process.env.SystemRoot, DSH_SESSIONS_ROOT: root, AGENTHUB_ADAPTERS: 'dsh', AGENTHUB_POLL_MS: '60',
      AGENTHUB_DSH_BRIDGE: 'http://example.invalid', DSH_GUI_URL: 'http://example.invalid', DSH_LAUNCH_TOKEN: 'ignore-fixture',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  let output = '';
  child.stderr!.on('data', chunk => { output += chunk; });
  child.stdout!.resume();
  const ended = once(child, 'close');
  t.after(async () => {
    child.kill();
    await ended;
    for (const socket of hub.clients) socket.terminate();
    api.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => hub.close(() => resolve())), new Promise<void>(resolve => api.close(() => resolve()))]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const [socket] = await connected;
  const until = async <T>(check: () => T | undefined | false) => {
    const deadline = Date.now() + 3_000;
    let found;
    while (!(found = check()) && child.exitCode === null && Date.now() < deadline) await delay(10);
    assert.ok(found, output);
    return found;
  };
  let rpcId = 0;
  async function command(name: string, payload: Record<string, unknown>) {
    const id = String(++rpcId);
    socket.send(JSON.stringify({ type: 'command', id, name, payload: { ...payload, agent: 'dsh' } }));
    return until(() => frames.find(frame => ['ack', 'error'].includes(frame.type) && frame.payload.for === id));
  }
  const state = (id: string) => upserts.findLast(row => row.session.localId === id);
  async function refresh() {
    const before = calls.length;
    const finished = once(child, 'message');
    child.send('tick');
    assert.equal((await finished)[0], 'tick-finished');
    return calls.slice(before);
  }
  const offline = await until(() => state('main'));
  assert.deepEqual(offline.session.controls, readOnly);
  assert.equal(offline.session.status, 'idle');
  assert.equal(offline.session.outcome, 'success');
  await until(() => calls.length === 1);
  assert.deepEqual(calls, [{ method: 'session.list', payload: {} }]);
  assert.equal(offline.baseline, true);
  assert.equal((await command('session.history', { sessionId: 'main' })).payload.result.messages[0].text, 'existing history');

  online = true;
  const beforeRead = calls.length;
  const [list] = await refresh();
  const owners = await until(() => calls.length >= beforeRead + 3 && calls.slice(beforeRead + 1));
  assert.deepEqual(list, { method: 'session.list', payload: {} });
  assert.deepEqual(owners.sort((a, b) => `${a.payload.parentSessionId}`.localeCompare(`${b.payload.parentSessionId}`)), [
    { method: 'subagent.list', payload: { parentSessionId: 'main' } },
    { method: 'subagent.list', payload: { parentSessionId: 'other' } },
  ]);
  const ready = await until(() => state('main')?.session.controls?.send && state('main'));
  assert.deepEqual(ready.session.controls, mainControls);
  assert.equal(ready.session.status, 'running');
  assert.equal(ready.session.outcome, undefined);
  assert.deepEqual(state('fork')?.session.controls, mainControls);
  assert.deepEqual(state('child')?.session.controls, readOnly);
  assert.deepEqual(state('orphan')?.session.controls, readOnly);
  assert.equal(state('orphan')?.session.status, 'waiting_input');
  assert.equal(state('not-in-native-list')?.session.status, 'waiting_input');
  assert.deepEqual(state('not-in-native-list')?.session.controls, readOnly);
  assert.equal((await command('session.send', { sessionId: 'child', text: 'unavailable' })).type, 'error');
  assert.equal((await command('session.stateQuery', { sessionId: 'main' })).payload.result.state.running, true);

  parentAvailable = true;
  await refresh();
  const activeChild = await until(() => state('child')?.session.controls?.send && state('child'));
  assert.deepEqual(activeChild.session.controls, childControls);
  assert.equal(activeChild.session.status, 'running');
  for (const sessionId of ['once', 'diagnostic', 'unowned', 'orphan']) {
    assert.deepEqual(state(sessionId)?.session.controls, readOnly);
    assert.equal((await command('session.send', { sessionId, text: 'ignore' })).type, 'error');
    assert.equal((await command('session.cancel', { sessionId })).type, 'error');
  }
  assert.equal((await command('session.selectModel', { sessionId: 'child', provider: 'x', model: 'y' })).type, 'error');
  const hit = calls.length;
  const selection = { sessionId: 'child', generation: activeChild.generation };
  assert.equal((await command('session.send', { ...selection, generation: 'other', text: 'stale attachment' })).type, 'error');
  assert.deepEqual((await command('session.send', { ...selection, text: 'attachment prompt' })).payload.result, { delivery: 'accepted' });
  assert.equal((await command('session.cancel', { sessionId: 'child' })).type, 'ack');
  assert.deepEqual((await command('session.send', { sessionId: 'main', text: 'main prompt' })).payload.result, { delivery: 'queued' });
  assert.equal((await command('session.cancel', { sessionId: 'main' })).type, 'ack');
  assert.deepEqual(calls.slice(hit), [
    { method: 'subagent.prompt', payload: { parentSessionId: 'main', childSessionId: 'child', mode: 'continuable',
      content: [{ type: 'text', text: 'attachment prompt' }] } },
    { method: 'subagent.interrupt', payload: { parentSessionId: 'main', childSessionId: 'child', mode: 'continuable' } },
    { method: 'session.prompt', payload: { sessionId: 'main', mode: 'queue', content: [{ type: 'text', text: 'main prompt' }] } },
    { method: 'session.cancel', payload: { sessionId: 'main' } },
  ]);

  const create = await command('session.create', { cwd, agentPreset: 'fixture' });
  assert.equal(create.payload.result.localId, 'new');
  const announced = await until(() => state('new'));
  assert.deepEqual(announced.session.controls, mainControls);
  assert.equal(announced.baseline, true);
  const from = calls.length;
  assert.equal((await command('session.send', { sessionId: 'new', text: 'first', generation: announced.generation })).type, 'ack');
  assert.deepEqual(calls.slice(from).map(call => call.method), ['session.prompt']);

  await sessionFile('new');
  await until(() => state('new')?.session.title === 'new' && state('new'));
  assert.equal(state('new')?.generation, announced.generation);
  assert.equal(state('new')?.baseline, false);
  sessions.push({ sessionId: 'new', running: false });
  parentAvailable = false;
  await refresh();
  await until(() => state('child')?.session.controls?.send === false);
  assert.equal(state('child')?.session.status, 'idle');
  assert.equal(state('child')?.generation, activeChild.generation);
  assert.equal(state('child')?.baseline, false);
  assert.deepEqual(state('main')?.session.controls, mainControls);
  online = false;
  await refresh();
  const dropped = await until(() => state('main')?.session.controls?.send === false && state('main'));
  assert.equal(dropped.session.status, 'idle');
  assert.equal(dropped.session.outcome, 'success');
  assert.equal((await command('session.stateQuery', { sessionId: 'main' })).type, 'error');
  online = true;
  await refresh();
  const restored = await until(() => state('main')?.session.controls?.send && state('main'));
  for (const row of [ready, dropped, restored]) {
    assert.equal(row.generation, offline.generation);
    assert.equal(row.baseline, false);
    assert.equal(row.session.lastSeq, offline.session.lastSeq);
  }

  const lateCreate = command('session.create', { cwd, agentPreset: 'late-ack' });
  await until(() => calls.some(call => call.method === 'session.create' && call.payload.agentPreset === 'late-ack'));
  await sessionFile('created-before-ack', oldHistory);
  const discovered = await until(() => state('created-before-ack'));
  assert.equal(discovered.baseline, true);
  assert.deepEqual(discovered.session.controls, readOnly);
  heldCreate.resolve();
  assert.equal((await lateCreate).type, 'ack');
  const enabled = await until(() => state('created-before-ack')?.session.controls?.send && state('created-before-ack'));
  assert.deepEqual(enabled.session.controls, mainControls);
  assert.equal(enabled.baseline, false);
  assert.equal(enabled.generation, discovered.generation);
  assert.equal(enabled.session.title, 'existing history');
  assert.equal(enabled.session.lastSeq, discovered.session.lastSeq);
  assert.deepEqual((await command('session.history', { sessionId: 'created-before-ack' })).payload.result.generation, discovered.generation);
  assert.equal((await command('session.send', { sessionId: 'created-before-ack', generation: enabled.generation, text: 'first' })).type, 'ack');

  const listGate = Promise.withResolvers<void>();
  heldList = listGate.promise;
  const listCall = calls.length;
  const lateList = refresh();
  await until(() => calls[listCall]?.method === 'session.list');
  const append = (id: string, events: unknown[]) => fs.appendFile(path.join(root, 'project', id, 'session.v4.jsonl'),
    events.map(row => JSON.stringify(row)).join('\n') + '\n');
  await append('main', [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: 'failed' } }]);
  const finished = await until(() => state('main')?.session.outcome === 'failure' && state('main'));
  assert.equal(finished.session.status, 'idle');
  await append('fork', [{ type: 'turn/start' }]);
  await until(() => state('fork')?.session.status === 'running');
  await append('fork', [{ type: 'approval/asked' }]);
  await until(() => state('fork')?.session.status === 'waiting_input');
  listGate.resolve();
  await lateList;
  heldList = undefined;
  assert.equal((await command('session.stateQuery', { sessionId: 'main' })).payload.result.state.running, false);
  assert.equal((await command('session.stateQuery', { sessionId: 'fork' })).payload.result.state.running, true);
  assert.equal(state('main')?.session.outcome, 'failure');
  assert.equal(state('fork')?.session.status, 'waiting_input');

  assert.equal(frames.some(frame => frame.name === 'session.append'), false);
  assert.deepEqual(transportErrors, []);
});
