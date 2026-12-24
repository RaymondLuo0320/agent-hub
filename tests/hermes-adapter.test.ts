import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { HermesAdapter } from '../agent/src/hermes-adapter.ts';

const started = 1_760_000_000;
const hidden = 'FIXTURE_PRIVATE_833';

function fixture(t: TestContext, wal = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hermes-'));
  const file = path.join(dir, 'state #.db');
  const db = new DatabaseSync(file);
  let closed = false;
  const close = () => {
    if (!closed) { db.close(); closed = true; }
  };
  t.after(() => { close(); fs.rmSync(dir, { recursive: true, force: true }); });
  if (wal) db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, source TEXT, cwd TEXT, git_repo_root TEXT, title TEXT,
    started_at REAL, ended_at REAL, archived INTEGER
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER
  );
  CREATE INDEX messages_lookup ON messages (session_id, active, id);`);
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertMessage = db.prepare('INSERT INTO messages(session_id, role, content, timestamp, active) VALUES (?, ?, ?, ?, ?)');
  const session = (id = 'first', source = 'cli', cwd: string | null = null, root: string | null = null,
    title: string | null = null, archived = 0, endedAt: number | null = null) =>
    insertSession.run(id, source, cwd, root, title, started, endedAt, archived);
  const message = (role: string, content: string | object, active = 1, id = 'first') =>
    Number(insertMessage.run(id, role, typeof content === 'string' ? content : JSON.stringify(content), started + 1.25, active).lastInsertRowid);
  return { db, file, close, session, message, adapter: new HermesAdapter(file) };
}

test('Hermes indexes metadata without reading message bodies or creating an absent database', t => {
  const f = fixture(t);
  f.session('first', 'cli', '/work/tree', '/work', 'Visible title');
  f.session('second', 'tui', null, '/work/other');
  f.session('third', 'cron', null, null, `<system-reminder>${hidden}`, 0, started + 3);
  f.session('fourth', 'cli');
  f.session('archived', 'cli', null, null, null, 1);
  f.message('user', hidden, 0);
  const last = f.message('tool', hidden);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const indexed = new Map(f.adapter.list().map(meta => [meta.localId, meta]));
  assert.deepEqual([...indexed.keys()], ['first', 'second', 'third', 'fourth']);
  assert.equal(indexed.get('first')?.cwd, '/work/tree');
  assert.equal(indexed.get('first')?.title, 'Visible title');
  assert.equal(indexed.get('first')?.lastSeq, last);
  assert.equal(indexed.get('first')?.updatedAt, (started + 1.25) * 1000);
  assert.equal(indexed.get('first')?.createdAt, started * 1000);
  assert.equal(indexed.get('second')?.cwd, '/work/other');
  assert.equal(indexed.get('third')?.cwd, 'hermes://cron');
  assert.equal(indexed.get('third')?.title, 'Hermes (cron)');
  assert.equal(indexed.get('third')?.updatedAt, (started + 3) * 1000);
  assert.equal(indexed.get('fourth')?.cwd, 'hermes://cli');
  assert.equal(indexed.get('fourth')?.lastSeq, 0);
  assert.equal(prepare.mock.callCount(), 1);
  const sql = String(prepare.mock.calls[0].arguments[0]);
  assert.doesNotMatch(sql, /\bcontent\b/i);
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
  assert.equal(plan.match(/SEARCH messages USING COVERING INDEX messages_lookup/g)?.length, 2);
  assert.doesNotMatch(plan, /SCAN messages|TEMP B-TREE/);
  const calls = prepare.mock.callCount();
  f.adapter.list(() => true);
  f.adapter.list(() => false);
  assert.equal(prepare.mock.callCount(), calls, 'unchanged polls reuse metadata, even when watches change');
  const missing = `${f.file}.absent`;
  assert.deepEqual(new HermesAdapter(missing).list(), []);
  assert.equal(fs.existsSync(missing), false);
});

test('Hermes projects only visible active dialogue and pages it with exclusive cursors', t => {
  const f = fixture(t);
  f.session();
  const dialog = [];
  for (let n = 1; n <= 7; n++) {
    f.message('user', '<system-reminder>' + hidden);
    dialog.push(f.message('user', n === 7 ? [
      { type: 'text', text: `<memory-context>${hidden}</memory-context>` },
      { type: 'input_text', text: `question ${n} 你好` },
      { type: 'tool_result', text: hidden },
    ] : `question ${n}`));
    f.message('tool', hidden);
    f.message('assistant', hidden, 0);
    f.message('assistant', `<thinking>${hidden}</thinking>`);
    const reply = f.message('assistant', [
      { type: 'reasoning', text: hidden },
      { type: 'tool_use', text: hidden },
      { type: 'output_text', text: `answer ${n}` },
    ]);
    dialog.push(reply);
    f.message('assistant', { tool_calls: [{ content: hidden }] });
  }
  const tail = f.message('system', hidden);
  const [row] = f.adapter.list();
  f.adapter.discard('first', f.file, row.revision);
  const page = (options = {}) => f.adapter.readHistory('first', f.file, row.generation!, options);
  const recent = page();
  assert.deepEqual(recent.messages.map(message => message.seq), dialog.slice(-8));
  assert.equal(recent.messages.at(-2)?.text, 'question 7 你好');
  assert.equal(recent.messages.at(-1)?.text, 'answer 7');
  assert.equal(recent.messages.at(-1)?.time, (started + 1.25) * 1000);
  assert.equal(recent.throughSeq, tail);
  assert.equal(recent.hasMore, true);
  assert.equal(recent.nextBeforeSeq, dialog[6]);
  assert.deepEqual(page({ beforeSeq: recent.nextBeforeSeq, limit: 3 }).messages.map(message => message.seq), dialog.slice(3, 6));
  assert.deepEqual(page({ fromSeq: dialog[1], limit: 3 }).messages.map(message => message.seq), dialog.slice(2, 5));
  assert.equal(page({ fromSeq: dialog[1], limit: 3 }).nextBeforeSeq, undefined);
  assert.equal(page({ beforeSeq: dialog[0] }).hasMore, false);
  assert.equal(page({ fromSeq: tail }).hasMore, false);
  assert.equal(page({ limit: 2 }).messages.length, 2);
  assert.ok(!JSON.stringify([recent, f.adapter.checkpoints()]).includes(hidden));
});

test('Hermes never treats unrecognized JSON objects or private text blocks as dialogue', t => {
  const f = fixture(t);
  f.session();
  const plain = f.message('user', '[ordinary text]');
  for (const data of [
    { reasoning: hidden }, { analysis: hidden }, { tool_call: { arguments: hidden } },
    { tool_result: { content: hidden } }, { reasoning_content: hidden },
    { metadata: { internal: hidden }, text: hidden }, { type: 'analysis', text: hidden },
    { type: 'message', role: 'tool', content: [{ type: 'text', text: hidden }] },
  ]) f.message('assistant', data);
  const structured = f.message('assistant', {
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'text', text: `<task-notification>${hidden}</task-notification>` },
      { type: 'text', text: `<teammate-message>${hidden}</teammate-message>` },
      { type: 'text', text: `before <tool_calls>${hidden}</tool_calls> after` },
      { type: 'text', text: 'only visible text' },
      { type: 'analysis', text: hidden },
    ],
  });
  const [row] = f.adapter.list();
  const { messages } = f.adapter.readHistory('first', f.file, row.generation!, {});
  assert.deepEqual(messages.map(({ seq, text }) => [seq, text]), [
    [plain, '[ordinary text]'],
    [structured, 'only visible text'],
  ]);
});

test('Hermes history does not consume live changes, and followed sessions resume safely', t => {
  const f = fixture(t, true);
  f.session();
  f.session('other', 'cron');
  f.message('assistant', 'before watching');
  f.message('assistant', 'other history', 1, 'other');
  const get = (adapter: HermesAdapter, watched: boolean) => adapter.list(id => watched && id === 'first')
    .find(session => session.localId === 'first')!;
  const baseline = get(f.adapter, true);
  assert.deepEqual(f.adapter.readNew('first', f.file, baseline.revision), []);
  const first = f.message('user', 'watched prompt');
  f.message('assistant', hidden, 0);
  const last = f.message('assistant', 'watched answer');
  f.message('assistant', 'never followed', 1, 'other');
  assert.equal(f.adapter.readHistory('first', f.file, baseline.generation!, {}).throughSeq, last);
  const live = get(f.adapter, true);
  assert.equal(live.generation, baseline.generation);
  assert.deepEqual(f.adapter.readNew('first', f.file, live.revision).map(message => message.seq), [first, last]);
  assert.deepEqual(f.adapter.readNew('first', f.file, live.revision), []);
  assert.deepEqual(f.adapter.readNew('other', f.file), []);
  assert.deepEqual(f.adapter.takeResults(f.file), []);
  const restarted = new HermesAdapter(f.file);
  restarted.restoreCheckpoints(JSON.parse(JSON.stringify(f.adapter.checkpoints())));
  assert.equal(get(restarted, false).generation, baseline.generation);
  f.message('assistant', 'reconnect baseline');
  const still = get(restarted, false);
  restarted.discard('first', f.file, still.revision);
  f.message('assistant', 'new after reconnect');
  const newLive = get(restarted, true);
  assert.equal(newLive.generation, baseline.generation);
  assert.deepEqual(restarted.readNew('first', f.file).map(message => message.text), ['new after reconnect']);
  f.close();
  const saved = fs.readFileSync(f.file);
  assert.ok(restarted.readHistory('first', f.file, baseline.generation!, {}).messages.length);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), [path.basename(f.file)], 'idle WAL source must not acquire sidecars');
  assert.deepEqual(fs.readFileSync(f.file), saved, 'source database bytes remain intact');
});

test('Hermes confirmed history ignores pending SQLite writes and temporary watch boundaries', t => {
  const f = fixture(t, true);
  f.session();
  const confirmed = f.message('assistant', 'confirmed history');
  const [baseline] = f.adapter.list(() => true);
  f.adapter.discard('first', f.file, baseline.revision);

  f.message('assistant', 'append while paused');
  const [resubscribed] = f.adapter.list(() => true);
  f.adapter.deferWatchBoundary('first', f.file, resubscribed.revision);
  const live = f.message('assistant', 'append after watching');
  const [current] = f.adapter.list(() => true);
  const pending = f.adapter.readConfirmedHistory('first', {});
  assert.equal(pending.throughSeq, confirmed);
  assert.deepEqual(pending.messages.map(message => message.seq), [confirmed]);
  assert.deepEqual(f.adapter.readConfirmedHistory('first', { fromSeq: confirmed }).messages, []);
  const restarted = new HermesAdapter(f.file);
  restarted.restoreCheckpoints(JSON.parse(JSON.stringify(f.adapter.checkpoints())));
  assert.equal(restarted.readConfirmedHistory('first', {}).throughSeq, confirmed);

  assert.deepEqual(f.adapter.readNew('first', f.file, current.revision).map(message => message.seq), [live]);
  assert.equal(f.adapter.readHistory('first', f.file, current.generation!, {}).throughSeq, live);
});

test('Hermes compaction rotates generation without replaying surviving messages', t => {
  const f = fixture(t);
  f.session();
  f.message('user', 'original prompt');
  const retired = f.message('assistant', 'old tail');
  const [baseline] = f.adapter.list(() => true);
  f.adapter.discard('first', f.file, baseline.revision);
  f.db.prepare('UPDATE messages SET active = 0 WHERE id = ?').run(retired);
  const replacement = f.message('assistant', 'new tail');
  assert.throws(() => f.adapter.readHistory('first', f.file, baseline.generation!, {}), /history changed/i);
  const [current] = f.adapter.list(() => true);
  assert.notEqual(current.generation, baseline.generation);
  assert.deepEqual(f.adapter.readNew('first', f.file, current.revision), []);
  assert.deepEqual(f.adapter.readHistory('first', f.file, current.generation!, {}).messages.map(m => m.seq), [1, replacement]);
  f.db.prepare('UPDATE messages SET active = 0 WHERE id = ?').run(replacement);
  const [rewound] = f.adapter.list();
  assert.equal(rewound.lastSeq, 1);
  assert.notEqual(rewound.generation, current.generation);
});
