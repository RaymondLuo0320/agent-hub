import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { DshHttpClient } from '../agent/src/dsh-http.ts';
import { loadDshConfig } from '../agent/src/node-config.ts';
import { apply, inject } from '../integration/dsh-connector/index.js';

const bridge = 'http://127.0.0.1:18700';
const originA = 'http://127.0.0.1:14111';
const originB = 'http://127.0.0.1:14222';
const cookie = 'dsh-auth-fixture=v2.fixture';
const result = (rpcId: string, value: unknown) => Response.json({ rpcId, result: { ok: true, value } });

test('connector exchanges a launch URL using the bound GUI origin and reports it without a path', async t => {
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const addr = reserve.address();
  assert.ok(addr && typeof addr === 'object');
  const { port } = addr;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  let running = originA;
  let dispose: (() => Promise<void>) | undefined;
  let exchanges = 0;
  let entriesAsked = 0;
  assert.ok(inject.includes('webServer'));
  t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) => {
    assert.equal(input.origin, running);
    assert.equal(input.pathname, '/connect');
    assert.equal(input.searchParams.get('token'), 'launch-fixture');
    assert.equal(input.searchParams.get('interactions'), 'none');
    assert.equal(options.redirect, 'manual');
    exchanges++;
    return new Response(null, { status: 302, headers: { 'Set-Cookie': `${cookie}; HttpOnly` } });
  });
  const ctx = {
    webServer: { getOrigin: () => running },
    connection: {} as { authenticatedUrl?: (url: string) => string },
    emit(service: object, event: string, base: string, entries: { label: string; url: string; open: boolean }[]) {
      assert.equal(service, this.webServer);
      assert.equal(event, 'webserver/entry-url');
      assert.equal(base, `${running}/connect`);
      entriesAsked++;
      entries.push(
        { label: 'not local', url: 'https://example.invalid/connect?token=unused', open: true },
        { label: 'not open', url: `${base}?token=unused`, open: false },
        { label: 'local', url: `${base}?token=launch-fixture`, open: true },
      );
    },
    effect: (create: () => () => Promise<void>) => { dispose = create(); },
  };
  await apply(ctx, { port });
  t.after(() => dispose?.());
  async function request(headers?: Record<string, string>, refresh = false) {
    return new Promise<{ status?: number; body: string }>((resolve, reject) => {
      get(`http://127.0.0.1:${port}/connect${refresh ? '?refresh=1' : ''}`, { headers }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; })
          .on('end', () => resolve({ status: res.statusCode, body })).on('error', reject);
      }).on('error', reject);
    });
  }
  assert.equal((await request({ Origin: 'http://example.invalid' })).status, 403);
  for (const bound of [originA, originB]) {
    running = bound;
    for (const res of await Promise.all([request(), request(), request()])) {
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { token: cookie, origin: bound });
    }
  }
  assert.equal(exchanges, 2);
  assert.equal(entriesAsked, 2);
  ctx.connection.authenticatedUrl = url => `${url}?token=launch-fixture`;
  assert.equal((await request(undefined, true)).status, 200);
  assert.equal(exchanges, 3);
  assert.equal(entriesAsked, 2);
});

test('optional DSH service config preserves env precedence and never reads credentials from disk', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-dsh-config-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const warnings: unknown[] = [];
  const read = (env: NodeJS.ProcessEnv = {}) => loadDshConfig(dir, env, warning => warnings.push(warning));
  assert.deepEqual(read(), { guiUrl: '', bridgeUrl: '', token: '' });
  assert.equal(warnings.length, 0);
  await fs.writeFile(path.join(dir, 'dsh.json'), `\uFEFF${JSON.stringify({ bridgeUrl: bridge, guiUrl: originA, token: 'ignore' })}`);
  assert.deepEqual(read(), { guiUrl: originA, bridgeUrl: bridge, token: '' });
  assert.deepEqual(read({ DSH_GUI_URL: originB, AGENTHUB_DSH_BRIDGE: '', DSH_LAUNCH_TOKEN: 'fixture' }),
    { guiUrl: originB, bridgeUrl: '', token: 'fixture' });
  await fs.writeFile(path.join(dir, 'dsh.json'), JSON.stringify({ protocol: 'apiproxy', guiUrl: originA, bridgeUrl: bridge }));
  assert.deepEqual(read({ DSH_GUI_URL: originB, AGENTHUB_DSH_BRIDGE: bridge, DSH_LAUNCH_TOKEN: 'fixture' }),
    { protocol: 'apiproxy', guiUrl: originA });
  await fs.writeFile(path.join(dir, 'dsh.json'), '{"protocol":"apiproxy"}');
  assert.deepEqual(read({ DSH_GUI_URL: originB, AGENTHUB_DSH_BRIDGE: bridge, DSH_LAUNCH_TOKEN: 'fixture' }),
    { protocol: 'apiproxy', guiUrl: '' });
  await fs.writeFile(path.join(dir, 'dsh.json'), '{"bridgeUrl":');
  assert.deepEqual(read({ AGENTHUB_DSH_BRIDGE: bridge }), { guiUrl: '', bridgeUrl: bridge, token: '' });
  assert.equal(warnings.length, 1);
});

test('bridge reads reconnect once after a stale transport or authorization and writes discover the current origin', async t => {
  let running = originA;
  let stale: 'transport' | '401' = 'transport';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const { origin, pathname, search } = new URL(input);
    calls.push(`${origin}${pathname}${search}`);
    if (origin === bridge) return Response.json({ origin: running, token: cookie });
    if (origin !== running) {
      if (stale === '401') return new Response(null, { status: 401 });
      throw new TypeError('connection reset');
    }
    assert.equal(new Headers(options?.headers).get('Cookie'), cookie);
    const request = JSON.parse(options!.body as string);
    if (pathname.endsWith('/prompt')) {
      assert.deepEqual(request.payload.args.request, { requestId: request.payload.args.request.requestId,
        sessionId: 'original-session', mode: 'queue', content: [{ type: 'text', text: 'fixture prompt' }] });
      return result(request.rpcId, { accepted: true });
    }
    return result(request.rpcId, ['fixture model']);
  });
  const client = new DshHttpClient('', '', bridge);
  await client.modelCatalog();
  running = originB;
  await client.modelCatalog();
  running = originA;
  stale = '401';
  await client.modelCatalog();
  running = originB;
  assert.deepEqual(await client.prompt('original-session', 'fixture prompt', () => calls.push('beforeSend')), { delivery: 'queued' });
  const catalog = '/api/session/modelCatalog';
  assert.deepEqual(calls, [
    `${bridge}/connect`, `${originA}${catalog}`,
    `${originA}${catalog}`, `${bridge}/connect`, `${originB}${catalog}`,
    `${originB}${catalog}`, `${bridge}/connect?refresh=1`, `${originA}${catalog}`,
    `${bridge}/connect`, 'beforeSend', `${originB}/api/session/prompt`,
  ]);
});

test('bridge legacy fallback, failed authorization, and ambiguous writes do not duplicate commands', async t => {
  let authorization: unknown = { token: cookie };
  let authStatus = 200;
  let response = '401';
  let before = 0;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const { origin } = new URL(input);
    if (origin === bridge) return Response.json(authorization, { status: authStatus });
    assert.equal(origin, originA);
    writes++;
    if (response === 'loss') throw new TypeError('connection reset after dispatch');
    if (response === '401') return new Response(null, { status: 401 });
    return result(JSON.parse(options!.body as string).rpcId, { accepted: false });
  });
  const client = new DshHttpClient(originA, '', bridge);
  await assert.rejects(new DshHttpClient('', '', bridge).modelCatalog(), /Web GUI/);
  authStatus = 502;
  await assert.rejects(client.prompt('fixture', 'fixture', () => before++), /授权/);
  authStatus = 200;
  authorization = { token: cookie, origin: 'http://example.invalid' };
  await assert.rejects(client.prompt('fixture', 'fixture', () => before++), /loopback/);
  assert.equal(writes, 0);
  assert.equal(before, 0);
  authorization = { token: cookie };
  await assert.rejects(client.prompt('fixture', 'fixture', () => before++), /401/);
  response = 'loss';
  await assert.rejects(client.prompt('fixture', 'fixture', () => before++), /connection reset/);
  response = 'rejected';
  await assert.rejects(client.prompt('fixture', 'fixture', () => before++), /未确认/);
  assert.equal(writes, 3);
  assert.equal(before, 3);
});

test('catalog remembers the working endpoint, switches back on 404, and does not fall back on other errors', async t => {
  const oldEndpoint = '/api/session/modelCatalog';
  const newEndpoint = '/api/models/catalog';
  const calls: string[] = [];
  let supported = newEndpoint;
  let failure = 404;
  const catalog = { default: { provider: 'fixture', model: 'fixture' }, groups: [], routableProviders: [], failures: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const { origin, pathname } = new URL(input);
    if (origin === bridge) return Response.json({ origin: originA, token: cookie });
    calls.push(pathname);
    if (pathname !== supported) return new Response(null, { status: failure });
    const request = JSON.parse(options!.body as string);
    assert.equal(request.method, pathname.slice('/api/'.length));
    assert.deepEqual(request.payload.args, {});
    return result(request.rpcId, catalog);
  });
  const client = new DshHttpClient('', '', bridge);
  assert.deepEqual(await client.modelCatalog(), catalog);
  assert.deepEqual(await client.modelCatalog(), catalog);
  supported = oldEndpoint;
  assert.deepEqual(await client.modelCatalog(), catalog);
  assert.deepEqual(await client.modelCatalog(), catalog);
  supported = newEndpoint;
  failure = 403;
  await assert.rejects(client.modelCatalog(), /HTTP 403/);
  assert.deepEqual(calls, [oldEndpoint, newEndpoint, newEndpoint, newEndpoint, oldEndpoint, oldEndpoint, oldEndpoint]);
});

test('modern readiness rediscovers the GUI even when its old port responds and fails when the bridge is offline', async t => {
  let bridgeOnline = true;
  let current = originA;
  let legacy = false;
  let oldResponse: Response;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const { origin, pathname } = new URL(input);
    calls.push(origin);
    if (origin === bridge) {
      if (!bridgeOnline) throw new Error('bridge offline');
      return Response.json({ ...(!legacy && { origin: current }), token: cookie });
    }
    assert.equal(pathname, '/api/session/modelCatalog');
    if (!legacy && origin !== current) return oldResponse;
    return result(JSON.parse(options!.body as string).rpcId, []);
  });
  const client = new DshHttpClient('', '', bridge);
  await client.modelCatalog(true);
  current = originB;
  oldResponse = new Response('gone', { status: 404 });
  await client.modelCatalog(true);
  current = originA;
  oldResponse = new Response('<html/>');
  await client.modelCatalog(true);
  current = originB;
  oldResponse = result('wrong-id', []);
  await client.modelCatalog(true);
  bridgeOnline = false;
  await assert.rejects(client.modelCatalog(true), /bridge offline/);
  bridgeOnline = true;
  current = originA;
  await client.modelCatalog(true);
  assert.deepEqual(calls, [bridge, originA, bridge, originB, bridge, originA, bridge, originB, bridge, bridge, originA]);

  calls.length = 0;
  legacy = true;
  const legacyClient = new DshHttpClient(originA, '', bridge);
  await legacyClient.modelCatalog(true);
  await legacyClient.modelCatalog(true);
  assert.deepEqual(calls, [bridge, originA, originA]);
});

test('paired Node publishes bridge readiness changes for the same DSH session without restarting', { timeout: 28_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-dsh-readiness-'));
  const dshRoot = path.join(dir, 'sessions');
  const sessionDir = path.join(dshRoot, 'project', 'test-dsh');
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl'),
    `${JSON.stringify({ type: 'session', version: 4, id: 'test-dsh', cwd: 'fixture', createdAt: 1 })}\n`);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  await fs.writeFile(path.join(dir, 'node.json'),
    JSON.stringify({ deviceId: 'fixture-device', token: 'fixture-token', hub: `ws://127.0.0.1:${addr.port}` }));
  await fs.writeFile(path.join(dir, 'dsh.json'), JSON.stringify({ bridgeUrl: bridge }));
  const marker = path.join(dir, 'online');
  // Run real Node polling and metadata sync while mocking DSH transport only.
  const entry = new URL('../agent/src/index.ts', import.meta.url);
  const source = `
    import fs from 'node:fs';
    import {main} from ${JSON.stringify(entry.href)};
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.origin === ${JSON.stringify(bridge)}) {
        if (!fs.existsSync(${JSON.stringify(marker)})) throw new Error('bridge offline');
        return Response.json({origin: ${JSON.stringify(originA)}, token: ${JSON.stringify(cookie)}});
      }
      if (url.pathname === '/api/session/modelCatalog') return new Response(null, {status: 404});
      if (url.pathname !== '/api/models/catalog') throw new Error('unexpected write');
      return Response.json({rpcId: JSON.parse(options.body).rpcId, result: {ok: true, value: []}});
    };
    await main({configDir: ${JSON.stringify(dir)}});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
    env: { SystemRoot: process.env.SystemRoot, DSH_SESSIONS_ROOT: dshRoot, AGENTHUB_ADAPTERS: 'dsh', AGENTHUB_POLL_MS: '100' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  child.stdout.resume();
  const done = once(child, 'close');
  t.after(async () => {
    child.kill();
    await done;
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const states: { session: { localId: string; controls: unknown }; generation: string; baseline: boolean }[] = [];
  wss.on('connection', socket => socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.name === 'session.upsert') states.push(frame.payload);
  }));
  async function state(index: number) {
    const deadline = Date.now() + 12_000;
    while (!states[index] && child.exitCode === null && Date.now() < deadline) await delay(25);
    assert.ok(states[index], output);
    return states[index];
  }
  const offline = await state(0);
  assert.deepEqual(offline.session.controls, { send: false, stop: false, model: false });
  await fs.writeFile(marker, '');
  const online = await state(1);
  assert.deepEqual(online.session.controls, { send: true, stop: true, model: true });
  await fs.unlink(marker);
  const dropped = await state(2);
  assert.deepEqual(dropped.session.controls, offline.session.controls);
  for (const next of [online, dropped]) {
    assert.equal(next.session.localId, offline.session.localId);
    assert.equal(next.generation, offline.generation);
    assert.equal(next.baseline, false);
  }
});
