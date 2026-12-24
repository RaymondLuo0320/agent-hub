import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HermesAdapter, type HermesTarget } from '../agent/src/hermes-adapter.ts';
import { HermesWriters } from '../agent/src/hermes-writers.ts';

function temp(t: TestContext, beforeRemove?: () => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub Hermes writers '));
  t.after(() => {
    beforeRemove?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return fs.realpathSync.native(dir);
}

test('Hermes write preflight excludes redirects without opening individual databases or reading message bodies', t => {
  const dir = temp(t, () => db.close());
  const file = path.join(dir, 'state.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, git_repo_root TEXT, title TEXT,
    started_at REAL, ended_at REAL, archived INTEGER, parent_session_id TEXT, end_reason TEXT, model_config TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
    content TEXT, timestamp REAL, active INTEGER);
    CREATE INDEX message_lookup ON messages(session_id, active, id);
    CREATE INDEX lineage_lookup ON sessions(parent_session_id);`);
  const session = db.prepare(`INSERT INTO sessions
    (id, source, started_at, cwd, git_repo_root, parent_session_id, end_reason, model_config) VALUES (?,?,?,?,?,?,?,?)`);
  const add = (id: string, options: { source?: string; cwd?: string; parent?: string; end?: string; model?: string; at?: number } = {}) =>
    session.run(id, options.source ?? 'cli', options.at ?? 1, options.cwd ?? dir, dir,
      options.parent ?? null, options.end ?? null, options.model ?? null);
  const message = db.prepare(`INSERT INTO messages(session_id, role, content, timestamp, active) VALUES (?, ?, ?, 2, ?)`);
  add('plain');
  add('archive', { end: 'compression' });
  add('empty_compression_tip', { parent: 'archive' });
  add('ancestor');
  add('intermediate', { parent: 'ancestor', at: 3 });
  add('descendant', { parent: 'intermediate' });
  message.run('descendant', 'user', 'inactive still counts for the resolver', 0);
  add('eligible');
  for (const [id, model] of [['branched', '{"_branched_from": "eligible"}'], ['delegated', '{"_delegate_from": true}']]) {
    add(id, { parent: 'eligible', model });
    message.run(id, 'assistant', 'excluded', 1);
  }
  add('tool', { source: 'tool', parent: 'eligible' });
  message.run('tool', 'assistant', 'excluded', 1);
  add('gateway', { source: 'telegram' });
  add('missing', { cwd: path.join(dir, 'absent') });
  add('no_cwd', { cwd: '' });
  add('relative_cwd', { cwd: '.' });

  const adapter = new HermesAdapter(file);
  const list = () => new Map(adapter.list(() => true, true).map(row => [row.localId, row]));
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const rows = list();
  assert.equal(prepare.mock.callCount(), 3);
  for (const call of prepare.mock.calls) assert.doesNotMatch(String(call.arguments[0]), /\bcontent\b/);
  const get = (id: string) => adapter.sendTarget(rows.get(id)!);
  for (const id of ['plain', 'eligible', 'empty_compression_tip', 'descendant']) assert.ok(get(id), id);
  for (const id of ['archive', 'ancestor', 'intermediate', 'gateway', 'tool', 'missing', 'no_cwd', 'relative_cwd']) {
    assert.equal(get(id), undefined, id);
  }
  const plain = get('plain')!;
  adapter.verifySendTarget(plain, rows.get('plain')!);
  add('later', { parent: plain.id });
  message.run('later', 'assistant', 'a redirect after the scan', 1);
  assert.throws(() => adapter.verifySendTarget(plain, rows.get('plain')!), /history changed/i);
  assert.equal(adapter.sendTarget(list().get('plain')!), undefined);

  const eligible = get('eligible')!;
  adapter.discard(eligible.id, file, rows.get(eligible.id)!.revision);
  message.run('eligible', 'assistant', 'late response from before this turn', 1);
  const prompt = Number(message.run('eligible', 'user', 'actual message', 1).lastInsertRowid);
  message.run('eligible', 'assistant', '<thinking>not a visible response</thinking>', 1);
  assert.equal(adapter.verifyTurn(eligible, list().get(eligible.id)!, 'actual message'), undefined);
  const answer = Number(message.run('eligible', 'assistant', 'visible response', 1).lastInsertRowid);
  message.run('eligible', 'user', '<system-reminder>an independent local prompt</system-reminder>', 1);
  message.run('eligible', 'assistant', 'reply to a later prompt', 1);
  const current = list().get(eligible.id)!;
  assert.equal(adapter.verifyTurn(eligible, current, 'some other message'), undefined);
  const verified = adapter.verifyTurn(eligible, current, 'actual message');
  assert.ok(verified);
  assert.deepEqual([verified.startSeq, verified.seq], [prompt, answer]);
  assert.deepEqual(adapter.takeVerifiedTurn(eligible.id, file, current.revision, verified).map(row => row.text),
    ['actual message', 'visible response']);
  assert.deepEqual(adapter.readNew(eligible.id, file, current.revision), []);
  message.run('eligible', 'user', 'actual message', 1);
  message.run('eligible', 'assistant', 'another reply to the same text', 1);
  assert.equal(adapter.verifyTurn(eligible, list().get(eligible.id)!, 'actual message'), undefined);
  db.prepare('UPDATE sessions SET cwd = ? WHERE id = ?').run(path.dirname(dir), eligible.id);
  assert.equal(adapter.verifyTurn(eligible, list().get(eligible.id)!, 'actual message'), undefined);
});

test('Hermes creation only checkpoints its verified empty CLI session during another turn', t => {
  const dir = temp(t, () => db.close());
  const file = path.join(dir, 'state.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, git_repo_root TEXT, title TEXT,
    started_at REAL, ended_at REAL, archived INTEGER, parent_session_id TEXT, end_reason TEXT, model_config TEXT, user_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
    content TEXT, timestamp REAL, active INTEGER);`);
  const session = db.prepare('INSERT INTO sessions(id, source, cwd, started_at, user_id) VALUES (?,?,?,?,?)');
  const message = db.prepare('INSERT INTO messages(session_id, role, content, timestamp, active) VALUES (?,?,?,2,?)');
  const writer = new HermesWriters(dir, 'fixture-device');
  const owner = writer.createOwner();
  const other = 'existing';
  const made = '20261220_000000_abcdef';
  const unowned = '20261220_000000_123abc';
  const inactive = '20261220_000000_ff1234';
  session.run(other, 'cli', dir, 1, null);
  message.run(other, 'assistant', 'already confirmed', 1);

  const adapter = new HermesAdapter(file);
  const list = () => new Map(adapter.list(() => true, true).map(row => [row.localId, row]));
  const original = list().get(other)!;
  adapter.discard(other, file, original.revision);
  const baseline = adapter.checkpoints()[0];

  message.run(other, 'user', 'pending user', 1);
  message.run(other, 'assistant', 'pending answer', 1);
  session.run(made, 'cli', dir, 2, owner);
  session.run(unowned, 'cli', dir, 2, null);
  session.run(inactive, 'cli', dir, 2, owner);
  message.run(inactive, 'assistant', 'retired history', 0);
  const rows = list();
  for (const id of [unowned, inactive]) {
    const row = rows.get(id)!;
    assert.throws(() => adapter.establishCreated(adapter.sendTarget(row)!, row, owner), /history changed/i);
  }
  const row = rows.get(made)!;
  const target = adapter.sendTarget(row)!;
  adapter.establishCreated(target, row, owner);
  assert.deepEqual(adapter.checkpoints(), [baseline, { ...baseline, id: made, first: 0, last: 0, generation: target.generation }]);
  assert.deepEqual(adapter.readConfirmedHistory(made, {}), {
    messages: [], generation: target.generation, throughSeq: 0, hasMore: false, nextBeforeSeq: undefined,
  });
  assert.deepEqual(adapter.readConfirmedHistory(other, {}).messages.map(row => row.text), ['already confirmed']);

  const restarted = new HermesAdapter(file);
  restarted.restoreCheckpoints(adapter.checkpoints());
  const empty = restarted.list(() => true, true).find(row => row.localId === made)!;
  restarted.establishCreated(restarted.sendTarget(empty)!, empty, owner);
  assert.equal(empty.generation, target.generation);

  message.run(made, 'user', 'first prompt', 1);
  message.run(made, 'assistant', 'first reply', 1);
  const finished = list().get(made)!;
  assert.equal(finished.generation, target.generation);
  const verified = adapter.verifyTurn(target, finished, 'first prompt');
  assert.ok(verified);
  assert.deepEqual(adapter.takeVerifiedTurn(made, file, finished.revision, verified).map(row => row.text),
    ['first prompt', 'first reply']);
  assert.deepEqual(adapter.readConfirmedHistory(other, {}).messages.map(row => row.text), ['already confirmed']);
  assert.throws(() => adapter.establishCreated(adapter.sendTarget(finished)!, finished, owner), /history changed/i);
});

test('Hermes writer isolates receipt, preserves the project profile, and recovers after an unconfirmed restart', async t => {
  const dir = temp(t);
  const profile = path.join(dir, '.hermes');
  const file = path.join(dir, 'hermes-fixture.mjs');
  const record = path.join(dir, 'invocations.jsonl');
  const release = path.join(dir, 'release');
  const journal = path.join(dir, 'hermes-writers.json');
  const target: HermesTarget = { id: '20261220_000000_abcdef', generation: 'generation', cwd: dir,
    directory: dir, profile, startSeq: 1 };
  fs.writeFileSync(journal, JSON.stringify({ deviceId: 'fixture-device', attempts: [{ id: target.id, generation: target.generation }] }));
  fs.writeFileSync(file, `
    import fs from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    const argv = process.argv.slice(2);
    const text = argv.at(-1).replace(/^-q=/, '');
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, cwd: process.cwd(), profile: process.env.HERMES_HOME }) + '\\n');
    if (text === 'hold' || text.startsWith('hold redirect ')) {
      const expires = Date.now() + 5000;
      while (Date.now() < expires && !fs.existsSync(${JSON.stringify(release)})) await setTimeout(20);
    }
    console.log('session_id: ' + argv[3]);
    if (text === 'redirect') console.error('session_id: another-id');
    else if (text.startsWith('hold redirect ')) console.error('session_id: ' + text.slice('hold redirect '.length));
    else if (text === 'duplicate') console.error('session_id: ' + argv[3] + '\\nsession_id: ' + argv[3]);
    else if (text !== 'missing') console.error('session_id: ' + argv[3]);
    if (text === 'failure') process.exitCode = 9;
  `);
  const previous = process.env.AGENTHUB_HERMES_BIN;
  process.env.AGENTHUB_HERMES_BIN = file;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTHUB_HERMES_BIN;
    else process.env.AGENTHUB_HERMES_BIN = previous;
  });
  const writer = new HermesWriters(dir, 'fixture-device');
  assert.equal(writer.interrupted(target.id, target.generation), true);
  assert.equal(writer.unattributed(target.id), true);
  assert.equal(writer.available(), true);
  assert.equal(writer.canCreate(), false);
  await assert.rejects(writer.create(target.id, target), /creation is unavailable/);
  const resume = async (text: string) => {
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    await writer.send(target, text, () => assert.equal(writer.running(target.id), target), {
      verify: (current, receipt) => {
        assert.equal(current, target);
        if (text === 'redirect') assert.deepEqual([...receipt.alternates], ['another-id']);
        assert.equal(receipt.unknownDestination, ['missing', 'duplicate'].includes(text));
        return receipt.outcome;
      },
      settled: () => resolve(writer.result(target.id, target.generation)?.outcome),
    });
    return promise;
  };
  assert.equal(await resume('-example'), 'success');
  assert.equal(writer.interrupted(target.id, target.generation), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(journal, 'utf8')).attempts, []);
  assert.equal(await resume('redirect'), 'unverifiable');
  assert.equal(await resume('missing'), 'unverifiable');
  assert.equal(await resume('duplicate'), 'unverifiable');
  assert.equal(await resume('failure'), 'failure');
  const held = resume('hold');
  const deadline = Date.now() + 3_000;
  let pid: number | undefined;
  while (Date.now() < deadline) {
    const attempt = JSON.parse(fs.readFileSync(journal, 'utf8')).attempts[0];
    if (attempt?.pid) { pid = attempt.pid; break; }
    await delay(10);
  }
  let restarted: HermesWriters;
  try {
    assert.ok(pid);
    restarted = new HermesWriters(dir, 'fixture-device');
    assert.equal(restarted.recovering(target.id), true);
    assert.equal(restarted.anyRecovering(), true);
    assert.equal(restarted.unattributed(target.id), false);
    await assert.rejects(restarted.send(target, 'not launched', () => {}, {
      verify: (_, receipt) => receipt.outcome, settled: () => {},
    }), /already running/);
  } finally {
    fs.writeFileSync(release, '');
    assert.equal(await held, 'success');
  }
  assert.equal(restarted!.recovering(target.id), false);
  assert.equal(restarted!.interrupted(target.id, target.generation), true);
  fs.unlinkSync(release);
  const parallel = { ...target, id: '20261220_000000_fedcba' };
  const closed: Array<{ id: string; overlapping: boolean }> = [];
  const begin = async (selected: HermesTarget, text: string) => {
    const { resolve, promise } = Promise.withResolvers<void>();
    await writer.send(selected, text, () => {}, {
      verify: (current, receipt) => {
        if (current.id === parallel.id) assert.deepEqual([...receipt.alternates], [target.id]);
        closed.push({ id: current.id, overlapping: receipt.overlapping });
        return receipt.overlapping ? 'unverifiable' : receipt.outcome;
      },
      settled: resolve,
    });
    return { closed: promise };
  };
  const redirectText = `hold redirect ${target.id}`;
  const redirecting = await begin(parallel, redirectText);
  const ordinary = await begin(target, 'simultaneous');
  fs.writeFileSync(release, '');
  await Promise.all([redirecting.closed, ordinary.closed]);
  assert.deepEqual(closed.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: target.id, overlapping: true },
    { id: parallel.id, overlapping: false },
  ]);
  assert.equal(writer.result(target.id, target.generation)?.outcome, 'unverifiable');
  const invocations = fs.readFileSync(record, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(invocations.slice(0, 6), ['-example', 'redirect', 'missing', 'duplicate', 'failure', 'hold'].map(text => ({
    argv: ['chat', '-Q', '--resume', target.id, ...(text.startsWith('-') ? [`-q=${text}`] : ['-q', text])],
    cwd: dir, profile,
  })));
  assert.deepEqual(new Set(invocations.slice(6).map(({ argv }) => argv.at(-1))), new Set([redirectText, 'simultaneous']));
});
