import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DshHttpClient } from '../agent/src/dsh-http.ts';
import { CodexAppServerClient } from '../agent/src/codex-app-server.ts';
import { codexCommand } from '../agent/src/codex-cli.ts';

const origin = 'http://127.0.0.1:12345';

test('DSH read-only and invalid origin never fetch', async t => {
  const calls = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
  for (const url of ['http://example.org', 'http://localhost.example', 'https://user@localhost', 'http://[::2]', `${origin}?token=fixture`]) {
    assert.throws(() => new DshHttpClient(url, 'fixture'));
  }
  await assert.rejects(new DshHttpClient(origin, '').prompt('fixture', 'test'), /只读/);
  assert.equal(calls.mock.callCount(), 0);
});

test('DSH official exchange, correlated receipts and live state projection', async t => {
  let connects = 0, wrongId = false, receipt: unknown = { accepted: true };
  t.mock.method(globalThis, 'fetch', async (input: URL | string, options: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    if (url.pathname === '/connect') {
      assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
      assert.equal(url.searchParams.get('token'), 'fixture'); connects++;
      return new Response(null, { status: 302, headers: { 'Set-Cookie': 'dsh-auth-fixture=v2.fixture; HttpOnly', Location: 'https://example.invalid/' } });
    }
    assert.equal(options.redirect, 'error'); assert.equal(options.method, 'POST');
    assert.equal(new Headers(options.headers).get('Cookie'), 'dsh-auth-fixture=v2.fixture');
    const request = JSON.parse(options.body as string);
    const value = url.pathname.endsWith('/state') ? { active: true, running: false, pendingInput: ['approval', 'SECRET'], queue: [{ text: 'SECRET' }] } : receipt;
    return Response.json({ rpcId: wrongId ? 'wrong' : request.rpcId, result: { ok: true, value } });
  });
  const client = new DshHttpClient(origin, 'fixture');
  assert.deepEqual(await client.prompt('session', 'private fixture'), { delivery: 'queued' });
  assert.deepEqual(await client.getState('session'), { active: true, running: false, pendingInput: ['approval'] });
  for (receipt of [null, {}, false, { accepted: false }]) await assert.rejects(client.prompt('session', 'fixture'), /未确认/);
  wrongId = true; await assert.rejects(client.getState('session'), /回执/);
  assert.equal(connects, 1);
});

test('Codex app-server requires a valid turn id and matching resumed thread', async t => {
  const client = new CodexAppServerClient(), thread = randomUUID(), turn = randomUUID();
  let result: unknown;
  t.mock.method(client, 'request', async () => result);
  for (result of [null, {}, { turn: { id: ' ' } }, { turn: { id: 12 } }, { turn: { id: 'invalid' } }]) {
    await assert.rejects(client.turnStart(thread, 'fixture'), /turn id/);
  }
  result = { turn: { id: turn } };
  assert.equal(await client.turnStart(thread, 'fixture'), turn);
  result = { thread: { id: turn } };
  await assert.rejects(client.threadResume(thread, '/fixture'), /不匹配/);
  assert.throws(() => codexCommand(['app-server'], 'win32', ''), /官方/);
});
