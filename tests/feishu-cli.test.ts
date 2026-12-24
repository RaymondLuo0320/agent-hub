import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { HubDB } from '../server/src/db.ts';
import { FeishuDM } from '../server/src/feishu-dm.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { FeishuConnector } from '../server/src/feishu.ts';

const profile = 'agenthub-feishu';
const appId = 'cli_fixture';
process.env.AGENTHUB_FEISHU_CLI_APP_ID = appId;
process.env.AGENTHUB_FEISHU_CLI_PROFILE = profile;
const { FeishuCliTransport, feishuCliIdle, parseFeishuCliEvent, resolveFeishuCli, startFeishuCli } =
  await import('../server/src/feishu-cli.ts');
const owner = 'ou_fixture';
const scope = { appId, owner };
const textKey = 'im.message.receive_v1';
const cardKey = 'card.action.trigger';
const chat = 'oc_fixture';
const profileRow = { name: profile, appId, brand: 'feishu' };
const appRow = { app_id: appId, owner: { owner_id: owner } };
const detailsRow = { ok: true, identity: 'bot', data: { app: appRow } };
const textEvent = { type: textKey, chat_type: 'p2p', sender_type: 'user', message_type: 'text',
  chat_id: chat, sender_id: owner, message_id: 'om_message', content: '/devices' };
const actionEvent = { type: cardKey, host: 'im_message', operator_id: owner, chat_id: chat,
  message_id: 'om_card', event_id: 'cli_callback', action_value: '{"command":"stop"}' };

function fakeCli(respond: (args: string[], input: string, cwd?: string) => unknown = () => undefined) {
  const calls: { args: string[]; input: string; cwd?: string }[] = [];
  const consumers = new Map<string, {
    emit: (event: unknown) => void; emitLine: (line: string) => void; ready: () => void; closed: boolean;
  }>();
  const start = (args: string[], cwd?: string) => {
    const call = { args, input: '', cwd };
    calls.push(call);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    child.stdin.setEncoding('utf8').on('data', (chunk: string) => { call.input += chunk; });
    const done = (response?: unknown) => {
      if (response && typeof response === 'object' && 'ok' in response && response.ok === false) {
        child.stdout.end();
        child.stderr.end(JSON.stringify(response));
        child.emit('close', 1);
        return;
      }
      child.stdout.end(response === undefined ? '' : JSON.stringify(response));
      child.stderr.end();
      child.emit('close', 0);
    };
    if (args[0] === 'event' && args[1] === 'consume') {
      const key = args[2];
      const emitLine = (line: string) => { child.stdout.write(`${line}\n`); };
      const consumer = {
        emit: (event: unknown) => emitLine(JSON.stringify(event)),
        emitLine,
        ready: () => child.stderr.write(`[event] ready event_key=${key}\n`),
        closed: false,
      };
      consumers.set(key, consumer);
      child.stdin.on('finish', () => { consumer.closed = true; done(); });
    } else {
      child.stdin.on('finish', () => done(respond(args, call.input, cwd)));
    }
    return child as unknown as ChildProcessWithoutNullStreams;
  };
  return { calls, consumers, start };
}

test('a separate CLI profile discovers its own owner, checks its bus and parses its events', async () => {
  const name = 'Work-Bot', id = 'cli_work';
  const old = { ...process.env };
  let custom;
  try {
    process.env.AGENTHUB_FEISHU_CLI_PROFILE = name;
    process.env.AGENTHUB_FEISHU_CLI_APP_ID = id;
    custom = await import('../server/src/feishu-cli.ts?work');
  } finally {
    for (const key of ['AGENTHUB_FEISHU_CLI_PROFILE', 'AGENTHUB_FEISHU_CLI_APP_ID']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  }
  const cli = fakeCli(args => args[0] === 'profile' ? [profileRow, { ...profileRow, name, appId: id }]
    : args[0] === 'event' ? { apps: [{ app_id: id, status: 'not_running', running: false }] }
    : { ...detailsRow, data: { app: { ...appRow, app_id: id } } });
  const config = await custom.resolveFeishuCli(cli.start, {});
  assert.deepEqual(config, { appId: id, owner });
  assert.equal(await custom.feishuCliIdle(cli.start), true);
  assert.ok(cli.calls.every(({ args }) => args.includes(name) && !args.includes(profile)));
  assert.ok(cli.calls[1].args.includes(`/open-apis/application/v6/applications/${id}`));
  assert.equal(custom.parseFeishuCliEvent(config, textKey, textEvent)?.kind, 'text');
  assert.equal(custom.parseFeishuCliEvent(scope, textKey, textEvent), undefined);
});

test('resolves the registered app owner using only the bot profile and a read request', async () => {
  const cli = fakeCli(args => args[0] === 'profile' ? [profileRow] : detailsRow);
  assert.deepEqual(await resolveFeishuCli(cli.start, {}), scope);
  assert.equal(cli.calls.length, 2);
  assert.ok(cli.calls.every(({ args }) => args.includes('--profile') && args.includes(profile)));
  assert.deepEqual(cli.calls[1].args, ['api', 'GET', `/open-apis/application/v6/applications/${appId}`,
    '--profile', profile, '--as', 'bot', '--params', '{"lang":"zh_cn","user_id_type":"open_id"}', '--format', 'json']);

  const explicit = fakeCli(() => [profileRow]);
  assert.deepEqual(await resolveFeishuCli(explicit.start, { FEISHU_APP_ID: appId, FEISHU_OWNER_OPEN_ID: owner }), scope);
  assert.equal(explicit.calls.length, 1);
});

test('does not bind an unproven, ambiguous, wrong-profile or tenant-scoped CLI identity', async () => {
  for (const [profiles, details] of [
    [[{ ...profileRow, brand: 'lark' }], detailsRow],
    [[profileRow, { ...profileRow, name: 'alias' }], detailsRow],
    [[profileRow], { ...detailsRow, ok: false }],
    [[profileRow], { ...detailsRow, identity: 'user' }],
    [[profileRow], { ...detailsRow, dry_run: true }],
    [[profileRow], { ...detailsRow, data: { app: { ...appRow, app_id: 'cli_other' } } }],
    [[profileRow], { ...detailsRow, data: { app: { ...appRow, owner: undefined } } }],
    [[profileRow], { ...detailsRow, data: { app: { ...appRow, owner: { owner_id: 'ou_' } } } }],
    [[profileRow], { ...detailsRow, data: { app: { ...appRow, owner: { owner_id: 'on_union' } } } }],
  ]) {
    const cli = fakeCli(args => args[0] === 'profile' ? profiles : details);
    assert.equal(await resolveFeishuCli(cli.start, {}), undefined);
  }
  const cli = fakeCli(() => [profileRow]);
  assert.equal(await resolveFeishuCli(cli.start, { FEISHU_TENANT_KEY: 'other_tenant' }), undefined);
  assert.equal(await resolveFeishuCli(cli.start, { FEISHU_APP_ID: 'cli_other' }), undefined);
  assert.equal(cli.calls.length, 0);
  assert.equal(await resolveFeishuCli(cli.start, { FEISHU_OWNER_OPEN_ID: owner }), undefined);
});

test('projects only the designated owner and preserves topic context', () => {
  assert.deepEqual(parseFeishuCliEvent(scope, textKey, textEvent), { kind: 'text', eventId: 'message:om_message',
    chat, message: 'om_message', related: false, root: undefined, thread: undefined, text: '/devices' });
  assert.equal(parseFeishuCliEvent(scope, textKey, { ...textEvent, reply_to: 'om_card' })?.kind, 'text');
  assert.deepEqual(parseFeishuCliEvent(scope, textKey, { ...textEvent, root_id: 'om_card', thread_id: 'omt_topic' }),
    { kind: 'text', eventId: 'message:om_message', chat, message: 'om_message', related: true,
      root: 'om_card', thread: 'omt_topic', text: '/devices' });
  assert.deepEqual(parseFeishuCliEvent(scope, cardKey, actionEvent),
    { kind: 'action', eventId: 'action:cli_callback', chat, root: 'om_card', action: 'stop', token: undefined });
  for (const change of [{ sender_id: 'ou_other' }, { chat_type: 'group' }, { sender_type: 'bot' },
    { message_type: 'interactive' }, { message_id: 'invalid' }, { content: '' }, { thread_id: 'invalid' }]) {
    assert.equal(parseFeishuCliEvent(scope, textKey, { ...textEvent, ...change }), undefined);
  }
  for (const change of [{ operator_id: 'ou_other' }, { host: 'im_top_notice' }, { chat_type: 'group' },
    { action_value: 'not JSON' }, { action_value: '{"command":"delete"}' }]) {
    assert.equal(parseFeishuCliEvent(scope, cardKey, { ...actionEvent, ...change }), undefined);
  }
});

test('will not claim a running or unidentified CLI bus', async () => {
  for (const [status, expected] of [
    [{ apps: [{ app_id: appId, status: 'not_running', running: false }] }, true],
    [{ apps: [{ app_id: appId, status: 'running', running: true }] }, false],
    [{ apps: [{ app_id: 'cli_other', status: 'not_running', running: false }] }, false],
    [{ apps: [] }, false],
  ] as const) {
    const cli = fakeCli(() => status);
    assert.equal(await feishuCliIdle(cli.start), expected);
    assert.deepEqual(cli.calls[0].args, ['event', 'status', '--current', '--profile', profile, '--json']);
  }
});

test('keeps the CLI text listener alive after deeply nested non-string content', t => {
  const cli = fakeCli();
  const messages: string[] = [];
  const stop = startFeishuCli(cli.start, scope, event => {
    if (event.kind === 'text') messages.push(event.text);
  });
  t.after(stop);
  const text = cli.consumers.get(textKey)!;
  text.ready();

  const malformed = JSON.stringify({ ...textEvent, content: undefined }).slice(0, -1)
    + `,"content":${'['.repeat(32_000)}0${']'.repeat(32_000)}}`;
  text.emitLine(malformed);
  assert.deepEqual(messages, []);
  text.emit(textEvent);
  assert.deepEqual(messages, ['/devices']);
});

test('ready owner DM returns real devices once; unauthorized events never reach the transport', async t => {
  const cli = fakeCli(() => ({ ok: true, identity: 'bot', data: { message_id: 'om_card', chat_id: chat } }));
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  assert.ok(db.exchangePairCode(db.createPairCode(), { name: 'Fixture laptop', platform: 'windows', adapters: ['codex'] }));
  const hub = { nodes: new Map(), async createSession() { assert.fail('Unexpected session creation'); },
    async sendToSession() { assert.fail('Unexpected agent request'); }, async stopSession() { assert.fail('Unexpected stop'); } };
  const transport = new FeishuCliTransport(cli.start, scope);
  const topics = new FeishuTopics(db, hub, transport, scope);
  const dm = new FeishuDM(db, hub, topics, transport, scope);
  let done: Promise<void> | undefined;
  const stop = startFeishuCli(cli.start, scope, event => { done = dm.dispatch(event) ?? done; });
  t.after(stop);
  const text = cli.consumers.get(textKey)!;
  text.emit(textEvent);
  assert.equal(cli.calls.length, 2);
  text.ready();
  cli.consumers.get(cardKey)!.ready();
  text.emit({ ...textEvent, sender_id: 'ou_other' });
  text.emit({ ...textEvent, chat_type: 'group' });
  cli.consumers.get(cardKey)!.emit(actionEvent);
  assert.equal(cli.calls.length, 2);
  text.emit(textEvent);
  text.emit(textEvent);
  await done;
  assert.equal(cli.calls.length, 3);
  const call = cli.calls[2];
  assert.match(call.input, /Fixture laptop/);
  assert.ok(call.args.includes(owner));
  assert.ok(!call.args.join(' ').includes('Fixture laptop'));
  await stop();
  await stop();
  assert.ok([...cli.consumers.values()].every(consumer => consumer.closed));
  assert.deepEqual(cli.calls.slice(3).map(({ args }) => args),
    [['event', 'stop', '--app-id', appId, '--profile', profile, '--json']]);
});

test('ready CLI sends a multiline post to its bound session exactly once', async t => {
  const sessionId = 'device:session';
  const root = 'om_topic';
  const thread = 'omt_topic';
  const cli = fakeCli(() => ({ ok: true, identity: 'bot', data: { message_id: root, chat_id: chat, thread_id: thread } }));
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  const now = Date.now();
  db.upsertSession({ id: sessionId, deviceId: 'device', agent: 'codex', localId: 'session', title: 'Fixture',
    cwd: 'fixture', status: 'idle', createdAt: now, updatedAt: now, lastSeq: 0 });
  const sent: string[][] = [];
  const hub = { nodes: new Map(), async createSession() { assert.fail('Unexpected session creation'); },
    async sendToSession(id: string, body: string, source: string) { sent.push([id, body, source]); return 'accepted' as const; },
    async stopSession() { assert.fail('Unexpected stop'); } };
  const transport = new FeishuCliTransport(cli.start, scope);
  const topics = new FeishuTopics(db, hub, transport, scope);
  const dm = new FeishuDM(db, hub, topics, transport, scope);
  topics.setMode(sessionId, 'active');
  await topics.flush(now);
  assert.equal(topics.info(sessionId).rootMessageId, root);

  let done: Promise<void> | undefined;
  const stop = startFeishuCli(cli.start, scope, event => { done = dm.dispatch(event); });
  t.after(stop);
  const input = cli.consumers.get(textKey)!;
  const content = 'First line\n\n  {"text":"literal JSON"}\nLast line';
  const post = { ...textEvent, message_type: 'post', root_id: root, thread_id: thread, reply_to: 'om_other_reply', content };
  input.emit(post);
  assert.equal(done, undefined);
  input.ready();
  for (const [i, change] of [
    { sender_id: 'ou_other' }, { chat_type: 'group' }, { thread_id: 'omt_wrong' },
    { thread_id: undefined }, { root_id: undefined, thread_id: undefined }, { message_type: 'image' },
    { content: ' \n ' }, { content: { text: 'not a rendered string' } }, { content: 'x'.repeat(16_001) },
  ].entries()) {
    input.emit({ ...post, message_id: `om_ignored_${i}`, ...change });
    assert.equal(done, undefined);
  }
  input.emitLine('{invalid JSON');
  assert.deepEqual(sent, []);

  input.emit(post);
  assert.ok(done);
  const first = done;
  input.emit({ ...post, event_id: 'delivery_retry' });
  assert.equal(done, undefined, 'deduplicates by message ID, not delivery event ID');
  await first;
  assert.deepEqual(sent, [[sessionId, content, 'feishu']]);
});

test('bot transport uses stdin for contents and retains topic replies, file upload and idempotence', async () => {
  const bytes = Buffer.from([0x00, 0xff, 0x90, 0x02]);
  const cli = fakeCli((args, input, cwd) => {
    if (args[1] === 'files') {
      assert.deepEqual(readFileSync(join(cwd!, 'payload')), bytes);
      assert.equal(JSON.parse(input).file_name, 'report.zip');
      return { ok: true, identity: 'bot', data: { file_key: 'file_fixture' } };
    }
    return { ok: true, identity: 'bot', data: { chat_id: chat, message_id: 'om_fixture', thread_id: 'omt_fixture' } };
  });
  const transport = new FeishuCliTransport(cli.start, scope);
  assert.deepEqual(await transport.createRoot({ schema: '2.0' }, 'create-key'), { chat, root: 'om_fixture', thread: 'omt_fixture' });
  await transport.updateRoot('om_fixture', { schema: '2.0' });
  assert.deepEqual(await transport.reply('om_fixture', 'private reply', 'text-key'), { thread: 'omt_fixture' });
  assert.deepEqual(await transport.replyCard('om_fixture', { schema: '2.0' }, 'card-key'),
    { message: 'om_fixture', thread: 'omt_fixture' });
  const fileKey = await transport.uploadFile('report.zip', bytes);
  await transport.replyFile('om_fixture', fileKey, 'file-key');
  assert.ok(cli.calls.every(({ args }) => args.includes(profile) && args.includes('bot')));
  assert.ok(cli.calls.filter(({ args }) => args[1] === '+messages-reply')
    .every(({ args }) => args.includes('--reply-in-thread') && args.includes('--idempotency-key')));
  assert.equal(JSON.parse(cli.calls[2].input).text, 'private reply');
  assert.ok(!cli.calls[2].args.includes('private reply'));
  assert.throws(() => readFileSync(join(cli.calls[4].cwd!, 'payload')), { code: 'ENOENT' });

  const wrongIdentity = fakeCli(() => ({ ok: true, identity: 'user', data: { chat_id: chat, message_id: 'om_fixture' } }));
  await assert.rejects(new FeishuCliTransport(wrongIdentity.start, scope).createRoot({}, 'stable-key'), /request failed/);
});

test('CLI forwards the answer input callback and keeps it bound to the child card', () => {
  const token = '00000000-0000-4000-8000-000000000001';
  const callback = { ...actionEvent, action_value: JSON.stringify({ command: 'answer', token }), input_value: '我的答案' };
  assert.deepEqual(parseFeishuCliEvent(scope, cardKey, callback), {
    kind: 'action', action: 'answer', token, chat, root: 'om_card', input: '我的答案', eventId: 'action:cli_callback',
  });
});

test('CLI uploads a large staged file in place with its display name and leaves cleanup to the caller', async t => {
  const work = await mkdtemp(join(tmpdir(), 'agenthub-feishu-cli-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const path = join(work, 'payload');
  const bytes = Buffer.alloc(9 * 1024 * 1024, 0xa7);
  await writeFile(path, bytes);
  let fail = false;
  const cli = fakeCli((args, input, cwd) => {
    assert.deepEqual(args.slice(0, 7), ['im', 'files', 'create', '--file', 'file=payload', '--data', '-']);
    assert.equal(cwd, work);
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(JSON.parse(input), { file_type: 'stream', file_name: 'large report.zip' });
    return fail ? { ok: false, identity: 'bot' } : { ok: true, identity: 'bot', data: { file_key: 'file_fixture' } };
  });
  const transport = new FeishuCliTransport(cli.start, scope);
  assert.equal(await transport.uploadFilePath('large report.zip', path), 'file_fixture');
  fail = true;
  await assert.rejects(transport.uploadFilePath('large report.zip', path), /request failed/);
  assert.deepEqual(readFileSync(path), bytes);
});

test('CLI reactions address the original message and delete only the returned reaction', async () => {
  const reactionId = 'ZCaCIjUBVVWSrm5L-3ZTw_fixture';
  const cli = fakeCli(args => ({ ok: true, identity: 'bot',
    data: args[2] === 'create' ? { reaction_id: reactionId } : {} }));
  const transport = new FeishuCliTransport(cli.start, scope);
  assert.equal(await transport.addReaction('om_inbound', 'Get'), reactionId);
  await transport.removeReaction('om_inbound', reactionId);
  assert.deepEqual(cli.calls.map(({ args, input }) => ({ args, input })), [
    { args: ['im', 'reactions', 'create', '--params', '{"message_id":"om_inbound"}', '--data', '-',
      '--profile', profile, '--as', 'bot', '--format', 'json'], input: '{"reaction_type":{"emoji_type":"Get"}}' },
    { args: ['im', 'reactions', 'delete', '--params', JSON.stringify({ message_id: 'om_inbound', reaction_id: reactionId }),
      '--profile', profile, '--as', 'bot', '--format', 'json'], input: '' },
  ]);
  const noId = fakeCli(() => ({ ok: true, identity: 'bot', data: {} }));
  await assert.rejects(new FeishuCliTransport(noId.start, scope).addReaction('om_inbound', 'Get'), /did not confirm/);

  for (const code of [231011, 231003]) {
    const gone = fakeCli(() => ({ ok: false, identity: 'bot', error: { code } }));
    await new FeishuCliTransport(gone.start, scope).removeReaction('om_inbound', reactionId);
  }
  const temporary = fakeCli(() => ({ ok: false, identity: 'bot', error: { code: 230001 } }));
  await assert.rejects(new FeishuCliTransport(temporary.start, scope).removeReaction('om_inbound', reactionId), /request failed/);
});

test('SDK reactions use the same original message and propagate failed requests', async () => {
  const calls: unknown[] = [];
  let code = 0;
  const transport = new FeishuConnector({ ...scope, appSecret: 'fixture' }, {
    async create() { assert.fail('unexpected message creation'); },
    async patch() { assert.fail('unexpected patch'); },
    async reply() { assert.fail('unexpected reply'); },
  }, undefined, {
    async create(payload) { calls.push(payload); return { code, data: { reaction_id: 'reaction_fixture' } }; },
    async delete(payload) {
      calls.push(payload);
      if (code === 231003) throw { response: { data: { code } } };
      return { code };
    },
  });
  const id = await transport.addReaction('om_inbound', 'Typing');
  await transport.removeReaction('om_inbound', id);
  assert.deepEqual(calls, [
    { path: { message_id: 'om_inbound' }, data: { reaction_type: { emoji_type: 'Typing' } } },
    { path: { message_id: 'om_inbound', reaction_id: 'reaction_fixture' } },
  ]);
  code = 403;
  await assert.rejects(transport.addReaction('om_inbound', 'Get'), /code 403/);
  await assert.rejects(transport.removeReaction('om_inbound', id), /code 403/);
  code = 231011;
  await transport.removeReaction('om_inbound', id);
  code = 231003;
  await transport.removeReaction('om_inbound', id);
});
