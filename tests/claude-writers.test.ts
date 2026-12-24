import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ClaudeAdapter } from '../agent/src/claude-adapter.ts';
import { ClaudeWriters } from '../agent/src/claude-writers.ts';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-claude-writer-'));
  const cwd = path.join(dir, 'project');
  const root = path.join(dir, 'claude', 'projects');
  const project = path.join(root, '-fixture-project');
  const state = path.join(dir, 'claude-writers.json');
  const script = path.join(dir, 'fixture.mjs');
  const calls = path.join(dir, 'calls.jsonl');
  fs.mkdirSync(cwd);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    const text = fs.readFileSync(0, 'utf8');
    const cwd = process.cwd();
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd, text }) + '\\n');
    process.stdout.write('not a transcript response');
    if (text === 'synthetic failure') process.exit(2);
    const f = ${JSON.stringify(project)} + '/' + args[2] + '.jsonl';
    const answer = text.length < 6000 ? 'visible fixture answer' : [
      { type: 'thinking', thinking: 'x'.repeat(9000) },
      { type: 'text', text: 'visible fixture answer' },
    ];
    for (const [type, content] of [['user', text], ['assistant', answer]]) {
      fs.appendFileSync(f, JSON.stringify({ type, cwd, message: { role: type, content } }) + '\\n');
    }
  `);
  const previous = process.env.AGENTHUB_CLAUDE_BIN;
  process.env.AGENTHUB_CLAUDE_BIN = script;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTHUB_CLAUDE_BIN;
    else process.env.AGENTHUB_CLAUDE_BIN = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cwd, root, state, calls };
}

test('Claude ownership survives a restart and launches first send then resume using stdin and exact cwd', async t => {
  const { dir, cwd, root, state, calls } = fixture(t);
  const device = 'fixture-device';
  const original = new ClaudeWriters(dir, device);
  assert.equal(original.canCreate(cwd), true);
  assert.equal(original.canCreate(path.join(cwd, 'missing')), false);
  assert.equal(original.canCreate('relative'), false);
  const owner = original.create(cwd);
  assert.equal(owner.phase, 'pending');
  assert.equal(fs.existsSync(calls), false);

  const writers = new ClaudeWriters(dir, device);
  assert.deepEqual(writers.get(owner.id), owner);
  assert.equal(writers.canSend(owner), true);
  let adapter = new ClaudeAdapter(root);
  adapter.seedGeneration(owner.id, owner.generation);
  const complete = Promise.withResolvers<void>();
  const transcriptChecks: boolean[] = [];
  const startSeqs: number[] = [];
  const seen: string[] = [];
  const verify: Parameters<ClaudeWriters['send']>[3]['verify'] = (turn, failed) => {
    const [row] = adapter.list();
    transcriptChecks.push(!failed && writers.original(turn.owner, row));
    startSeqs.push(turn.startSeq);
    seen.push(...adapter.readNew(row.localId, row.file, row.revision).map(message => message.text));
    return 'success';
  };
  const firstPrompt = 'synthetic first prompt ' + '\u4e2d'.repeat(6000);
  await writers.send(owner.id, undefined, firstPrompt, { verify, settled: () => complete.resolve() });
  assert.equal(writers.running(owner.id), true);
  const interrupted = new ClaudeWriters(dir, device);
  assert.equal(interrupted.get(owner.id)?.inFlight, true);
  await assert.rejects(writers.send(owner.id, undefined, 'must not run', { verify, settled: () => {} }), /already running/);
  await complete.promise;
  assert.equal(writers.running(owner.id), false);
  assert.equal(writers.result(owner.id)?.outcome, 'success');
  assert.deepEqual(seen, [firstPrompt, 'visible fixture answer']);
  const restoredAdapter = new ClaudeAdapter(root);
  restoredAdapter.restoreCheckpoints(adapter.checkpoints());
  adapter = restoredAdapter;
  const [row] = adapter.list();
  assert.equal(row.cwd, fs.realpathSync.native(cwd), 'The incomplete samples must not lose real cwd after a restart');
  assert.equal(writers.canSend(writers.get(owner.id)!, row), true);
  assert.equal(interrupted.canSend(interrupted.get(owner.id)!, row), false);
  assert.equal(writers.canSend(writers.get(owner.id)!), false);
  assert.equal(writers.canSend(writers.get(owner.id)!, { ...row, cwd: path.dirname(cwd) }), false);
  assert.equal(writers.canSend(writers.get(owner.id)!, { ...row, generation: 'rewritten' }), false);

  const afterRestart = new ClaudeWriters(dir, device);
  const verifiedAgain = Promise.withResolvers<void>();
  await afterRestart.send(owner.id, row, 'synthetic second prompt', { verify, settled: () => verifiedAgain.resolve() });
  await verifiedAgain.promise;
  assert.deepEqual(transcriptChecks, [true, true]);
  assert.deepEqual(startSeqs, [1, row.lastSeq + 1]);
  assert.deepEqual(seen, [firstPrompt, 'visible fixture answer', 'synthetic second prompt', 'visible fixture answer']);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    [{
      args: ['-p', '--session-id', owner.id, '--output-format', 'json'],
      cwd: fs.realpathSync.native(cwd), text: firstPrompt,
    }, {
      args: ['-p', '--resume', owner.id, '--output-format', 'json'],
      cwd: fs.realpathSync.native(cwd), text: 'synthetic second prompt',
    }]);
  assert.doesNotMatch(fs.readFileSync(state, 'utf8'), /prompt|answer|transcript/);
});

test('Claude failure with no transcript settles and never becomes a fresh first send', async t => {
  const { dir, cwd, root, calls } = fixture(t);
  const writers = new ClaudeWriters(dir, 'fixture-device');
  const owner = writers.create(cwd);
  const zeroFileFailure = Promise.withResolvers<boolean>();
  const settled = Promise.withResolvers<void>();
  const callbacks: Parameters<ClaudeWriters['send']>[3] = {
    verify(turn, failed) {
      zeroFileFailure.resolve(failed && turn.startSeq === 1);
      return 'failure';
    },
    settled: () => settled.resolve(),
  };
  await writers.send(owner.id, undefined, 'synthetic failure', callbacks);
  await settled.promise;
  assert.equal(await zeroFileFailure.promise, true);
  assert.deepEqual(new ClaudeAdapter(root).list(), []);
  const restored = new ClaudeWriters(dir, 'fixture-device');
  assert.equal(restored.get(owner.id)?.phase, 'started');
  await assert.rejects(restored.send(owner.id, undefined, 'must not retry', callbacks), /cannot continue/);
  assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1);
});

test('Claude resumes an indexed external transcript in place and persists identity only on send', async t => {
  const { dir, cwd, root, state, calls } = fixture(t);
  const device = 'fixture-device';
  const id = '00000000-0000-4000-8000-000000000199';
  const file = path.join(root, '-fixture-project', `${id}.jsonl`);
  const timestamp = '2026-01-23T08:00:00.000Z';
  const prefix = JSON.stringify({ type: 'user', cwd, timestamp, message: { role: 'user', content: 'existing prompt' } }) + '\n';
  fs.writeFileSync(file, prefix);
  const adapter = new ClaudeAdapter(root);
  const [row] = adapter.list();
  adapter.discard(id, file, row.revision);
  const writer = new ClaudeWriters(dir, device);
  const selected = writer.resolve(id, row);
  assert.deepEqual(selected, { id, generation: row.generation, cwd, createdAt: Date.parse(timestamp),
    phase: 'started', inFlight: false, external: true });
  assert.equal(writer.get(id), undefined);
  assert.equal(fs.existsSync(state), false);
  assert.equal(writer.resolve(id, { ...row, localId: 'mismatch' }), undefined);
  assert.equal(writer.resolve(id, { ...row, cwd: path.join(cwd, 'missing') }), undefined);
  assert.equal(writer.resolve(id, { ...row, generation: undefined }), undefined);
  assert.equal(writer.resolve('not-a-uuid', { ...row, localId: 'not-a-uuid' }), undefined);
  const failed = Promise.withResolvers<void>();
  await writer.send(id, row, 'synthetic failure', {
    verify: (turn, failed) => {
      assert.equal(turn.owner.generation, row.generation);
      assert.equal(turn.startSeq, Buffer.byteLength(prefix) + 1);
      assert.equal(failed, true);
      return 'failure';
    },
    settled: () => failed.resolve(),
  });
  const interrupted = new ClaudeWriters(dir, device);
  assert.equal(interrupted.resolve(id, row)?.inFlight, true);
  await failed.promise;
  assert.equal(writer.result(id)?.outcome, 'failure');
  assert.equal(fs.readFileSync(file, 'utf8'), prefix);

  const afterRestart = new ClaudeWriters(dir, device);
  assert.deepEqual(afterRestart.get(id), selected);
  assert.equal(afterRestart.resolve(id), undefined, 'Missing history cannot become a provisional first send');
  const replaced = { ...row, generation: '00000000-0000-4000-8000-000000000200' };
  assert.equal(afterRestart.resolve(id, replaced), undefined, 'A persisted origin cannot fall back to another generation');
  const finished = Promise.withResolvers<void>();
  await assert.rejects(afterRestart.send(id, replaced, 'must not run', {
    verify: () => 'unverifiable', settled: () => {},
  }), /cannot continue/);
  await afterRestart.send(id, row, 'external followup', {
    verify: (turn, failed) => {
      assert.equal(failed, false);
      const [current] = adapter.list();
      assert.equal(afterRestart.original(turn.owner, current), true);
      assert.deepEqual(adapter.readNew(id, file, current.revision).map(m => m.text), ['external followup', 'visible fixture answer']);
      return 'success';
    },
    settled: () => finished.resolve(),
  });
  await finished.promise;
  assert.equal(afterRestart.result(id)?.outcome, 'success');
  assert.ok(fs.readFileSync(file, 'utf8').startsWith(prefix));
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line).args),
    Array(2).fill(['-p', '--resume', id, '--output-format', 'json']));
});

test('Claude invalid isolated state disables creation without touching the state or history', t => {
  const { dir, cwd, root, state } = fixture(t);
  fs.writeFileSync(state, 'not-json');
  t.mock.method(console, 'warn', () => {});
  const writer = new ClaudeWriters(dir, 'fixture-device');
  assert.equal(writer.available(), false);
  assert.deepEqual([...writer.entries()], []);
  assert.throws(() => writer.create(cwd), /is unavailable/);
  assert.equal(fs.readFileSync(state, 'utf8'), 'not-json');
  assert.deepEqual(new ClaudeAdapter(root).list(), []);
});

test('Claude sync shares project checks by cwd and fresh checks see directory changes', t => {
  const { dir, cwd } = fixture(t);
  const writers = new ClaudeWriters(dir, 'fixture-device');
  const missing = path.join(dir, 'missing');
  const counts = new Map<string, number>();
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file: fs.PathLike, ...args: unknown[]) => {
    if (typeof file === 'string') counts.set(file, (counts.get(file) ?? 0) + 1);
    return Reflect.apply(stat, fs, [file, ...args]);
  });
  const scan = writers.projectChecks();
  for (let i = 0; i < 50; i++) {
    assert.equal(writers.canCreate(cwd, scan), true);
    assert.equal(writers.canCreate(missing, scan), false);
  }
  assert.equal(counts.size, 3, 'one CLI check and two distinct cwd checks');
  assert.ok([...counts.values()].every(n => n === 1));

  fs.rmdirSync(cwd);
  fs.mkdirSync(missing);
  const next = writers.projectChecks();
  assert.equal(writers.canCreate(cwd, next), false);
  assert.equal(writers.canCreate(missing, next), true);
  assert.equal(writers.canCreate(cwd), false, 'out-of-scan calls must not use a stale capability');
});
