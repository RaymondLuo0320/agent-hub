import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as wait } from 'node:timers/promises';
import { CodexAppServerClient, CodexRpcError } from '../agent/src/codex-app-server.ts';
import { CodexWriters } from '../agent/src/codex-writers.ts';
import { CodexDesktopClient, useMacDesktopQueue } from '../agent/src/codex-desktop.ts';
import { OrcaWriterBusyError } from '../shared/types.ts';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const one = { localId: uid(1), cwd: 'fixture', originator: 'agenthub' };
const two = { ...one, localId: uid(2) };
const activeWriter = (method: string) => new CodexRpcError(method, 'fixture thread already has an active writer');
const closing = () => new CodexRpcError('thread/resume', 'thread fixture is closing; retry thread/resume after the thread is closed');
type Params = Record<string, unknown>;

class Client extends CodexAppServerClient {
  online = true;
  calls: Array<[string, Params]> = [];
  handle: (method: string, params: Params) => unknown;

  constructor(handle: Client['handle']) { super(); this.handle = handle; }
  override get isReady() { return this.online; }
  override async request<T>(method: string, params: Params = {}): Promise<T> {
    this.calls.push([method, params]);
    return await this.handle(method, params) as T;
  }
  complete(threadId: string, id: string, status = 'completed') {
    this.emit('turn/completed', { threadId, turn: { id, status } });
  }
  closed(threadId: string) { this.emit('thread/closed', { threadId }); }
  disconnect() { this.online = false; this.emit('disconnected'); }
  methods() { return this.calls.map(([method]) => method); }
}

test('initial prompt owns its writer; early completion releases before a fast same-ID follow-up', async () => {
  let starts = 0, resumes = 0;
  const writers = new CodexWriters(async () => client, () => undefined);
  const client = new Client((method, params) => {
    switch (method) {
      case 'thread/start': return { thread: { id: one.localId, cwd: one.cwd } };
      case 'thread/resume':
        if (++resumes === 1) throw closing();
        return { thread: { id: one.localId } };
      case 'turn/start': {
        const id = uid(10 + ++starts);
        client.complete(one.localId, uid(99));
        if (starts === 1) client.complete(one.localId, id);
        return { turn: { id } };
      }
      case 'thread/unsubscribe':
        client.closed(one.localId); // The notification can precede the RPC reply.
        return { status: 'unsubscribed' };
      default: assert.fail(method);
    }
  });
  let followup: ReturnType<CodexWriters['send']> | undefined;
  await writers.create(one.cwd, 'initial fixture', thread => {
    assert.equal(thread.id, one.localId);
    followup = writers.send(one, 'follow-up fixture');
  });
  assert.ok(followup);
  await followup;
  assert.deepEqual(client.methods(), ['thread/start', 'turn/start', 'thread/unsubscribe', 'thread/resume', 'thread/resume', 'turn/start']);
  assert.equal(writers.canCancel(one.localId), true);
  client.complete(one.localId, uid(12), 'failed');
  await wait();
  await writers.send(one, 'third fixture');
  assert.deepEqual(client.methods().slice(-3), ['thread/unsubscribe', 'thread/resume', 'turn/start']);
  assert.deepEqual(client.calls[0][1].config, { thread_unload_delay_secs: 0 });
  for (const [method, params] of client.calls.slice(1)) {
    assert.equal(params.threadId, one.localId);
    if (method === 'thread/resume') assert.deepEqual(params.config, { thread_unload_delay_secs: 0 });
    if (method === 'thread/unsubscribe') assert.deepEqual(params, { threadId: one.localId });
  }
});

test('empty first send retains the writer; cancel ack, stale and nonterminal events do not release', async () => {
  const writers = new CodexWriters(async () => client, () => undefined);
  const client = new Client((method, params) => {
    if (method === 'thread/start') return { thread: { id: one.localId } };
    if (method === 'turn/start') return { turn: { id: uid(11) } };
    if (method === 'turn/interrupt') {
      assert.deepEqual(params, { threadId: one.localId, turnId: uid(11) });
      return {};
    }
    if (method === 'thread/unsubscribe') return { status: 'notSubscribed' };
    assert.fail(method);
  });
  await writers.create(one.cwd, undefined, () => {});
  client.complete(one.localId, uid(11));
  await wait();
  assert.deepEqual(client.methods(), ['thread/start']);
  await writers.send(one, 'first fixture');
  await writers.cancel(one);
  client.complete(one.localId, uid(12), 'interrupted');
  client.complete(one.localId, uid(11), 'inProgress');
  await wait();
  assert.deepEqual(client.methods(), ['thread/start', 'turn/start', 'turn/interrupt']);
  assert.equal(writers.canCancel(one.localId), true);
  client.complete(one.localId, uid(11), 'interrupted');
  client.complete(one.localId, uid(11), 'interrupted');
  await wait();
  assert.equal(writers.canCancel(one.localId), false);
  assert.equal(client.methods().filter(method => method === 'thread/unsubscribe').length, 1);
  await assert.rejects(writers.cancel(one), /活动 turn/);
});

test('an explicit send during an active Codex turn can merge and shares one release', async () => {
  const turn = uid(11);
  const input: string[] = [];
  const client = new Client((method, params) => {
    if (method === 'thread/resume') return { thread: { id: params.threadId } };
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (method === 'turn/start') {
      const [{ text }] = params.input as { text: string }[];
      input.push(text);
      if (input.length === 2) client.complete(one.localId, turn);
      return { turn: { id: turn } };
    }
    assert.fail(method);
  });
  const writers = new CodexWriters(async () => client, () => undefined);
  await writers.send(one, 'start fixture');
  await writers.send(one, 'merge fixture');
  await wait();
  assert.deepEqual(input, ['start fixture', 'merge fixture']);
  assert.deepEqual(client.methods(), ['thread/resume', 'turn/start', 'turn/start', 'thread/unsubscribe']);
  assert.equal(writers.canCancel(one.localId), false);
});

test('a definite rejection releases only an idle resumed writer, not an active or unsent one', async () => {
  const turn = uid(11);
  const client = new Client((method, params) => {
    if (method === 'thread/start') return { thread: { id: one.localId } };
    if (method === 'thread/resume') return { thread: { id: params.threadId } };
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (method === 'turn/start') {
      const [{ text }] = params.input as { text: string }[];
      if (text === 'accepted fixture') return { turn: { id: turn } };
      throw new CodexRpcError(method, 'explicit fixture rejection');
    }
    assert.fail(method);
  });
  const writers = new CodexWriters(async () => client, () => undefined);
  await writers.create(one.cwd, undefined, () => {});
  await assert.rejects(writers.send(one, 'empty fixture rejection'), /RPC/);
  await wait();
  assert.deepEqual(client.methods(), ['thread/start', 'turn/start']);
  await writers.send(one, 'accepted fixture');
  await assert.rejects(writers.send(one, 'active fixture rejection'), /RPC/);
  assert.equal(writers.canCancel(one.localId), true);
  await wait();
  assert.deepEqual(client.methods(), ['thread/start', 'turn/start', 'turn/start', 'turn/start']);
  await assert.rejects(writers.send(two, 'idle resumed fixture rejection'), /RPC/);
  await wait();
  assert.deepEqual(client.calls.filter(([method]) => method === 'thread/unsubscribe'), [['thread/unsubscribe', { threadId: two.localId }]]);
  client.complete(one.localId, turn);
  await wait();
  assert.deepEqual(client.calls.filter(([method]) => method === 'thread/unsubscribe'), [
    ['thread/unsubscribe', { threadId: two.localId }],
    ['thread/unsubscribe', { threadId: one.localId }],
  ]);
});

test('different threads are independent; disconnect and closed notifications invalidate only their client and thread', async () => {
  let finishRelease!: (result: unknown) => void;
  const release = new Promise<unknown>(resolve => { finishRelease = resolve; });
  const handle = (method: string, params: Params) => {
    if (method === 'thread/resume') return { thread: { id: params.threadId } };
    if (method === 'turn/start') return { turn: { id: params.threadId === one.localId ? uid(11) : uid(12) } };
    if (method === 'thread/unsubscribe') return release;
    assert.fail(method);
  };
  const old = new Client(handle);
  let current = old;
  const writers = new CodexWriters(async () => current, () => undefined);
  await writers.send(one, 'first fixture');
  old.complete(one.localId, uid(11));
  await writers.send(two, 'other fixture');
  assert.deepEqual(old.methods(), ['thread/resume', 'turn/start', 'thread/unsubscribe', 'thread/resume', 'turn/start']);
  assert.equal(writers.canCancel(two.localId), true);
  old.closed(one.localId);
  assert.equal(writers.canCancel(two.localId), true);
  old.disconnect();
  assert.equal(writers.canCancel(two.localId), false);
  current = new Client(handle);
  await writers.send(two, 'reconnected fixture');
  old.complete(two.localId, uid(12));
  old.closed(two.localId);
  finishRelease({ status: 'notLoaded' });
  await wait();
  assert.equal(writers.canCancel(two.localId), true);
  assert.deepEqual(current.methods(), ['thread/resume', 'turn/start']);
});

test('MCP approvals belong to one live Codex turn and expire on resolution or interruption', async () => {
  const replies: unknown[] = [];
  const client = new Client((method) => {
    if (method === 'thread/resume') return { thread: { id: one.localId } };
    if (method === 'turn/start') return { turn: { id: uid(11) } };
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    assert.fail(method);
  });
  client.respond = (id, result) => { replies.push({ id, result }); };
  const writers = new CodexWriters(async () => client, () => undefined);
  const prompts = writers.prompts;
  const request = (id: number, turnId: string | null, threadId = one.localId) => client.emit('serverRequest', {
    id, method: 'mcpServer/elicitation/request', params: { threadId, turnId, serverName: 'fixture',
      mode: 'form', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'view_sample' } },
  });
  await writers.send(one, 'fixture');
  request(0, uid(11), two.localId);
  assert.deepEqual(prompts.list(two.localId), []);
  for (const turnId of [null, uid(12)]) {
    request(1, turnId);
    const prompt = prompts.list(one.localId)[0];
    assert.deepEqual(prompt.questions[0].options, [{ label: '拒绝' }]);
    await assert.rejects(prompts.answer(one.localId, prompt.id, ['允许本次']));
    client.emit('serverRequest/resolved', { threadId: one.localId, requestId: 1 });
    assert.deepEqual(prompts.list(one.localId), []);
  }
  request(0, uid(11));
  const valid = prompts.list(one.localId)[0];
  assert.equal(valid.questions[0].options[0].label, '允许本次');
  await assert.rejects(prompts.answer(two.localId, valid.id, ['允许本次']));
  client.complete(one.localId, uid(11), 'interrupted');
  await wait();
  assert.deepEqual(prompts.list(one.localId), []);
  await assert.rejects(prompts.answer(one.localId, valid.id, ['允许本次']));
  assert.deepEqual(replies, []);
});

test('Codex Work history never starts a writer or uses the desktop bridge', async () => {
  const writers = new CodexWriters(async () => assert.fail('unexpected CLI'), () => assert.fail('unexpected bridge'), undefined, false);
  const session = { ...one, originator: 'codex_work_desktop' };
  await assert.rejects(writers.send(session, 'fixture'), /只读/);
  await assert.rejects(writers.send(session, 'fixture', undefined, true, undefined, true), /只读/);
});

test('Work sends to the same thread with settings and owns approvals and interrupt only until completion', async () => {
  const session = { ...one, originator: 'codex_work_desktop' };
  const settings = { model: 'fixture', effort: 'high' };
  const client = new Client((method, params) => {
    assert.equal(params.threadId, one.localId);
    if (method === 'thread/resume') return { thread: { id: one.localId } };
    if (method === 'turn/start') {
      assert.deepEqual(params, { threadId: one.localId, input: [{ type: 'text', text: 'fixture' }], ...settings });
      return { turn: { id: uid(11) } };
    }
    if (method === 'turn/interrupt') { assert.equal(params.turnId, uid(11)); return {}; }
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    assert.fail(method);
  });
  const writers = new CodexWriters(async () => client, () => undefined, undefined, true);
  assert.equal(await writers.send(session, 'fixture', undefined, true, settings), 'accepted');
  assert.equal(writers.canCancel(one.localId), true);
  client.emit('serverRequest', { id: 1, method: 'item/commandExecution/requestApproval',
    params: { threadId: one.localId, turnId: uid(11), command: 'echo fixture' } });
  assert.equal(writers.prompts.list(one.localId)[0].kind, 'approval');
  await writers.cancel(session);
  client.complete(one.localId, uid(11), 'interrupted');
  await wait();
  assert.deepEqual(client.methods(), ['thread/resume', 'turn/start', 'turn/interrupt', 'thread/unsubscribe']);
  assert.equal(writers.canCancel(one.localId), false);
  assert.deepEqual(writers.prompts.list(one.localId), []);
});

test('busy Work queues once after revalidation, checks receipts and never drops settings or steals a writer', async () => {
  const session = { ...one, originator: 'codex_work_desktop' };
  let checked = false;
  const client = new Client((method, params) => {
    if (method === 'thread/resume') throw activeWriter(method);
    assert.equal(method, 'thread/queue/add');
    assert.equal(checked, true);
    assert.equal(params.threadId, one.localId);
    assert.deepEqual(params.input, [{ type: 'text', text: 'attachment path' }]);
    return { queuedSubmission: { id: uid(42), clientUserMessageId: params.clientUserMessageId } };
  });
  const writers = new CodexWriters(async () => client, () => assert.fail('bridge'), () => 'free', true);
  assert.equal(await writers.send(session, 'attachment path', () => { checked = true; }, true), 'queued');
  assert.equal(writers.canCancel(one.localId), false);
  await assert.rejects(writers.send(session, 'stale', () => { throw new Error('changed'); }), /changed/);
  await assert.rejects(writers.send(session, 'configured', undefined, true, { model: 'fixture', effort: 'high' }), /模型 默认/);
  await assert.rejects(writers.send(session, 'handoff', undefined, true, undefined, true), /释放/);
  assert.equal(client.methods().filter(m => m === 'thread/queue/add').length, 1);
  for (const result of [undefined, { id: uid(1), clientUserMessageId: 'wrong' }, new Error('timeout')]) {
    client.calls = [];
    client.handle = method => {
      if (method === 'thread/resume') throw activeWriter(method);
      if (result instanceof Error) throw result;
      return { queuedSubmission: result };
    };
    await assert.rejects(writers.send(session, 'uncertain'), /回执|timeout/);
    assert.deepEqual(client.methods(), ['thread/resume', 'thread/queue/add']);
  }
});

test('only macOS without an explicit app-tools or daemon transport uses the Desktop queue', () => {
  assert.equal(useMacDesktopQueue('darwin', {}), true);
  assert.equal(useMacDesktopQueue('darwin', { CODEX_APP_TOOLS_PIPE_PATH: 'explicit' }), false);
  assert.equal(useMacDesktopQueue('darwin', { CODEX_USE_DAEMON: '1' }), false);
  assert.equal(useMacDesktopQueue('win32', {}), false);
  assert.equal(useMacDesktopQueue('linux', {}), false);
});

test('macOS queues once on the original Desktop thread without taking its writer or probing app-tools', async t => {
  t.mock.property(process, 'platform', 'darwin');
  t.mock.property(process, 'env', {});
  const session = { ...one, originator: 'Codex Desktop' };
  let checked = false;
  const client = new Client((method, params) => {
    assert.equal(method, 'thread/queue/add');
    assert.equal(params.threadId, session.localId);
    assert.equal(checked, true);
    assert.deepEqual(params.input, [{ type: 'text', text: 'fixture' }]);
    return { queuedSubmission: { id: uid(42), clientUserMessageId: params.clientUserMessageId } };
  });
  const writers = new CodexWriters(async () => client, () => assert.fail('unexpected pipe'), () => 'busy');
  assert.equal(await writers.send(session, 'fixture', () => { checked = true; }, true), 'queued');
  assert.equal(writers.canCancel(session.localId), false);
  await assert.rejects(writers.send(session, 'stale', () => { throw new Error('changed'); }), /changed/);
  await assert.rejects(writers.send(session, 'configured', undefined, true, { model: 'm', effort: 'high' }), /消息未发送/);
  await assert.rejects(writers.send(session, 'handoff', undefined, true, undefined, true), /仍被占用/);
  assert.deepEqual(client.methods(), ['thread/queue/add']);
});

test('macOS never replays an unconfirmed queue submission or switches to the pipe', async t => {
  t.mock.property(process, 'platform', 'darwin');
  t.mock.property(process, 'env', {});
  const session = { ...one, originator: 'Codex Desktop' };
  for (const result of [undefined, { id: uid(1), clientUserMessageId: 'wrong' }, new Error('EOF'), new Error('timeout')]) {
    const client = new Client(() => {
      if (result instanceof Error) throw result;
      return { queuedSubmission: result };
    });
    const writers = new CodexWriters(async () => client, () => assert.fail('unexpected pipe'));
    await assert.rejects(writers.send(session, 'fixture'), /回执|EOF|timeout/);
    assert.deepEqual(client.methods(), ['thread/queue/add']);
  }
});

test('AgentHub falls back on pre-turn conflicts without probing; Orca needs Desktop confirmation', async t => {
  t.mock.property(process, 'env', { CODEX_APP_TOOLS_PIPE_PATH: 'explicit' });
  const delivered: string[][] = [];
  let err = activeWriter('thread/resume');
  let bridge = true, failDesktop = false;
  const client = new Client(method => { assert.equal(method, 'thread/resume'); throw err; });
  const writers = new CodexWriters(async () => client, () => bridge ? { async hasLoadedThread() { return false; }, async sendMessage(id, text) {
    delivered.push([id, text]);
    if (failDesktop) throw new Error('desktop fixture timeout');
  } } : undefined);

  await writers.send(one, 'same original');
  assert.deepEqual(delivered, [[one.localId, 'same original']]);
  assert.equal(writers.canCancel(one.localId), false);
  await writers.send({ ...two, originator: 'Codex Desktop' }, 'native desktop');
  assert.deepEqual(client.methods(), ['thread/resume']);
  await assert.rejects(writers.send({ ...one, originator: 'codex_exec' }, 'no fallback'), /占用/);
  await assert.rejects(writers.send({ ...one, originator: 'orca_desktop' }, 'no fork'), /Orca.*未投递/);
  bridge = false;
  await assert.rejects(writers.send(one, 'no bridge'), /占用/);
  bridge = true;
  failDesktop = true;
  await assert.rejects(writers.send(one, 'bridge timed out'), /fixture timeout/);
  assert.deepEqual(delivered, [[one.localId, 'same original'], [two.localId, 'native desktop'], [one.localId, 'bridge timed out']]);
  err = new CodexRpcError('thread/resume', 'fixture generic rejection');
  await assert.rejects(writers.send(one, 'no generic fallback'), /RPC/);
  assert.equal(delivered.length, 3);
  assert.ok(client.calls.every(([method, p]) => method === 'thread/resume' && p.threadId === one.localId));
});

test('Orca handoff checks the exact local Desktop thread every time, never replays an uncertain send', async () => {
  const session = { ...one, originator: 'orca_desktop' };
  const client = new Client(method => { throw activeWriter(method); });
  const desktop = new CodexDesktopClient('fixture');
  let available = true;
  const writers = new CodexWriters(async () => client, () => available ? desktop : undefined);
  const thread = (type: string, id = one.localId, hostId = 'local') => ({ id, hostId, status: { type } });
  let response: unknown, success = true, timeout = false;
  const checks: string[] = [], sent: string[] = [];
  desktop.request = async (method, raw, _timeout, beforeSend) => {
    const params = raw as any;
    assert.equal(method, 'tools/call');
    assert.equal(params.threadId, one.localId);
    if (params.tool === 'read_thread') {
      checks.push(params.threadId);
      assert.deepEqual(params.arguments, { threadId: one.localId, includeTurns: false });
      if (response instanceof Error) throw response;
      return { success, contentItems: [{ type: 'inputText', text: typeof response === 'string' ? response : JSON.stringify({ thread: response }) }] };
    }
    assert.equal(params.tool, 'send_message_to_thread');
    assert.equal(params.arguments.threadId, one.localId);
    beforeSend?.();
    sent.push(params.arguments.prompt);
    if (timeout) throw new Error('desktop timeout');
    return { success: true };
  };
  for (response of [thread('notLoaded'), thread('systemError'), thread('idle', two.localId),
    thread('idle', one.localId, 'remote'), {}, 'bad-json', new Error('read timeout')]) {
    await assert.rejects(writers.send(session, 'unconfirmed'), OrcaWriterBusyError);
  }
  response = thread('idle');
  success = false;
  await assert.rejects(writers.send(session, 'unsuccessful read'), OrcaWriterBusyError);
  success = true;
  await writers.send(session, 'after takeover');
  response = thread('active');
  await writers.send(session, 'active followup');
  await assert.rejects(writers.send(session, 'attachment', () => { throw new Error('generation changed'); }), /generation changed/);
  timeout = true;
  await assert.rejects(writers.send(session, 'once'), /desktop timeout/);
  available = false;
  await assert.rejects(writers.send(session, 'no desktop'), OrcaWriterBusyError);
  assert.deepEqual(sent, ['after takeover', 'active followup', 'once']);
  assert.equal(checks.length, 12);
  assert.deepEqual(client.methods(), Array(13).fill('thread/resume'));
  assert.equal(writers.canCancel(one.localId), false);
});

test('the desktop bridge reports approval and user input waits without requesting turn contents', async () => {
  const desktop = new CodexDesktopClient('fixture');
  for (const [type, activeFlags, expected] of [
    ['active', ['waitingOnApproval'], 'waiting_input'], ['active', ['waitingOnUserInput'], 'waiting_input'],
    ['active', [], 'running'], ['idle', [], 'idle'], ['notLoaded', [], undefined],
  ] as const) {
    desktop.request = async (_method, params: any) => {
      assert.equal(params.tool, 'read_thread');
      assert.deepEqual(params.arguments, { threadId: one.localId, includeTurns: false });
      const thread = { id: one.localId, hostId: 'local', status: { type, activeFlags } };
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ thread }) }] };
    };
    assert.equal(await desktop.threadStatus(one.localId), expected);
  }
});

test('no send retry or desktop fallback after turn dispatch, malformed reply, or a resume timeout', async () => {
  let resumeError: Error | undefined = new Error('resume fixture timeout');
  let turnError: Error | undefined = activeWriter('turn/start');
  let malformed = true;
  const client = new Client((method, params) => {
    if (method === 'thread/resume') {
      if (resumeError) throw resumeError;
      return { thread: { id: params.threadId } };
    }
    if (method === 'turn/start') {
      if (turnError) throw turnError;
      return { turn: { id: malformed ? 'malformed' : uid(11) } };
    }
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    assert.fail(method);
  });
  const writers = new CodexWriters(async () => client, () => ({
    async hasLoadedThread() { assert.fail('unexpected probe'); },
    async sendMessage() { assert.fail('unexpected fallback'); },
  }));
  await assert.rejects(writers.send(one, 'resume timeout'), /fixture timeout/);
  resumeError = undefined;
  await assert.rejects(writers.send(one, 'post-dispatch conflict'), /占用/);
  turnError = undefined;
  await assert.rejects(writers.send(one, 'malformed response'), /turn id/);
  await wait();
  assert.deepEqual(client.methods(), ['thread/resume', 'thread/resume', 'turn/start', 'thread/unsubscribe', 'thread/resume', 'turn/start']);
  malformed = false;
  await writers.send(one, 'explicit follow-up');
  client.complete(one.localId, uid(11));
  await wait();
  assert.deepEqual(client.methods().slice(-2), ['turn/start', 'thread/unsubscribe']);
});

test('Codex error notifications never disconnect other threads or expose error details', t => {
  const client = new CodexAppServerClient();
  const warn = t.mock.method(console, 'warn', () => {});
  const completed: string[] = [];
  client.on('turn/completed', p => completed.push(p.threadId));
  const feed = (msg: unknown) => client['onData'](JSON.stringify(msg) + '\n');
  const params = { threadId: 'a', error: { codexErrorInfo: 'usageLimitExceeded', message: 'private' }, willRetry: false };
  feed({ method: 'error', params });
  feed({ method: 'turn/completed', params: { threadId: 'a', turn: { status: 'failed' } } });
  feed({ method: 'error', params: { willRetry: true } });
  feed({ method: 'turn/completed', params: { threadId: 'b', turn: { status: 'completed' } } });
  assert.deepEqual(completed, ['a', 'b']);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ['[codex-app-server] usage limit reached'], ['[codex-app-server] turn error'],
  ]);
  let reported: unknown;
  client.on('codex/error', p => { reported = p; });
  feed({ method: 'error', params });
  assert.deepEqual(reported, params);
});

test('Codex catalog validates model choices and app-server receives selected model and effort', async () => {
  const client = new Client(method => {
    if (method === 'model/list') return { data: [
      { model: 'fixture-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' },
      { model: 'hidden-model', hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' },
    ] };
    if (method === 'thread/resume') return { thread: { id: one.localId } };
    if (method === 'turn/start') return { turn: { id: uid(11) } };
    assert.fail(method);
  });
  const writers = new CodexWriters(async () => client, () => undefined);
  assert.deepEqual(await writers.models(), [{ model: 'fixture-model', efforts: ['high'], defaultEffort: 'high' }]);
  const settings = { model: 'fixture-model', effort: 'high' };
  await assert.rejects(writers.send({ ...one, originator: 'Codex Desktop' }, 'test', undefined, true, settings), /桌面端/);
  await writers.send(one, 'test', undefined, true, settings);
  await assert.rejects(writers.send(one, 'no merge', undefined, true, settings), /当前 Codex 任务/);
  assert.deepEqual(client.calls.filter(([method]) => method === 'turn/start'), [['turn/start', {
    threadId: one.localId, input: [{ type: 'text', text: 'test' }], ...settings,
  }]]);
});

test('explicit Desktop handoff honors busy and unknown locks and releases the original thread after a turn', async () => {
  let lock: 'busy' | 'missing' | 'free' = 'busy';
  let raced = false;
  const calls: string[] = [];
  const desktopSession = { ...one, originator: 'Codex Desktop' };
  const client = new Client((method, params) => {
    assert.equal(params.threadId, one.localId);
    calls.push(method);
    switch (method) {
      case 'thread/resume':
        if (raced) throw activeWriter(method);
        return { thread: { id: one.localId, cwd: one.cwd } };
      case 'turn/start': return { turn: { id: uid(11) } };
      case 'thread/unsubscribe': return { status: 'unsubscribed' };
      default: assert.fail(method);
    }
  });
  const writers = new CodexWriters(async () => client, () => ({
    async sendMessage() { assert.fail('handoff must not use the Desktop bridge'); },
    async hasLoadedThread() { assert.fail('handoff must not probe the Desktop bridge'); },
  }), () => lock);
  const send = () => writers.send(desktopSession, 'fixture', undefined, true, undefined, true);
  assert.throws(() => writers.checkHandoff(one.localId), /仍被占用/);
  await assert.rejects(send(), /仍被占用/);
  lock = 'missing';
  await assert.rejects(send(), /无法确认/);
  assert.deepEqual(calls, []);
  lock = 'free';
  writers.checkHandoff(one.localId);
  raced = true;
  await assert.rejects(send(), /刚被其他/);
  assert.deepEqual(calls, ['thread/resume']);
  raced = false;
  await send();
  await assert.rejects(send(), /上一条消息/);
  assert.deepEqual(calls, ['thread/resume', 'thread/resume', 'turn/start']);
  client.complete(one.localId, uid(11));
  await wait();
  assert.equal(calls.at(-1), 'thread/unsubscribe');
});
