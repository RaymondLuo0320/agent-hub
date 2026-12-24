import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ClaudeAdapter } from '../agent/src/claude-adapter.ts';

const stamp = '2026-01-01T00:00:00Z';
const row = (role: 'user' | 'assistant', content: unknown, extra: object = {}) => ({
  type: role, message: { role, content }, timestamp: stamp, ...extra,
});
const line = (value: unknown, newline = '\n') => JSON.stringify(value) + newline;
const jsonl = (...values: unknown[]) => values.map(value => line(value)).join('');
const texts = (rows: { text: string }[]) => rows.map(row => row.text);
const length = (s: string) => Buffer.byteLength(s);

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '-home-example-project');
  fs.mkdirSync(dir);
  const id = 'claude-main';
  const file = path.join(dir, `${id}.jsonl`);
  return { root, dir, file, id, adapter: new ClaudeAdapter(root) };
}

test('Claude indexes top-level main sessions and pages only visible dialogue by byte offset', t => {
  const { adapter, file, dir, id } = fixture(t);
  const tool = { type: 'tool_result', tool_use_id: 'secret-id', content: 'PRIVATE_TOOL' };
  const plain = (text: string) => ({ type: 'text', text });
  const parts = [
    line(row('user', [plain('prompt \u4e00')], { cwd: '/home/example/project' }), '\r\n'),
    line(row('assistant', [{ type: 'thinking', thinking: 'PRIVATE_THOUGHT' }, plain('answer \ud83d\ude80')])),
    line(row('user', [tool])),
    line(row('user', 'PRIVATE_SIDECHAIN', { isSidechain: true })),
    line(row('user', 'PRIVATE_META', { isMeta: true })),
    line(row('assistant', 'PRIVATE_SUMMARY', { isCompactSummary: true })),
    line(row('user', '<system-reminder>PRIVATE_INJECTION</system-reminder>')),
    line(row('user', '<command-name>/private-command</command-name>')),
    line(row('user', [tool, plain('prompt two')])),
    line(row('assistant', 'answer two')),
    line(row('user', 'prompt three')),
    line(row('assistant', 'answer three')),
    line(row('user', 'prompt four')),
    line(row('assistant', 'answer four')),
    line(row('user', 'prompt five')),
    line(row('assistant', 'answer five')),
    line({ type: 'custom-title', customTitle: 'Renamed conversation' }),
  ];
  const ends = parts.map((_, i) => length(parts.slice(0, i + 1).join('')));
  const partial = line(row('assistant', 'NOT_COMPLETE'), '');
  fs.writeFileSync(file, parts.join('') + partial);
  fs.mkdirSync(path.join(dir, id, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'subagents', 'agent-private.jsonl'), jsonl(row('assistant', 'PRIVATE_SUBAGENT')));
  fs.writeFileSync(path.join(dir, 'fallback.jsonl'), jsonl(row('user', 'fallback path')));

  const all = adapter.list();
  assert.deepEqual(all.map(x => x.localId).sort(), ['claude-main', 'fallback']);
  assert.equal(all.find(x => x.localId === 'fallback')?.cwd, 'Claude Code/-home-example-project');
  const meta = all.find(x => x.localId === id)!;
  assert.equal(meta.title, 'Renamed conversation');
  assert.equal(meta.cwd, '/home/example/project');
  assert.equal(meta.createdAt, Date.parse(stamp));
  assert.equal(meta.lastSeq, length(parts.join('') + partial));
  const generation = meta.generation!;
  adapter.discard(id, file, meta.revision);
  assert.deepEqual(adapter.readNew(id, file), []);
  const latest = adapter.readHistory(id, file, generation, {});
  assert.deepEqual(texts(latest.messages), [2, 3, 4, 5].flatMap(n => {
    const word = ['two', 'three', 'four', 'five'][n - 2];
    return [`prompt ${word}`, `answer ${word}`];
  }));
  assert.equal(latest.hasMore, true);
  assert.equal(latest.nextBeforeSeq, ends[8]);
  const previous = adapter.readHistory(id, file, generation, { beforeSeq: latest.nextBeforeSeq });
  assert.equal(previous.hasMore, false);
  assert.deepEqual(texts(previous.messages), ['prompt \u4e00', 'answer \ud83d\ude80']);
  assert.deepEqual(previous.messages.map(x => x.seq), ends.slice(0, 2));
  assert.ok(previous.messages.every(x => x.time === Date.parse(stamp) && x.sessionId === id && !('data' in x)));
  const newer = adapter.readHistory(id, file, generation, { fromSeq: ends[1], limit: 2 });
  assert.deepEqual(texts(newer.messages), ['prompt two', 'answer two']);
  assert.equal(newer.hasMore, true);
  assert.equal(newer.nextBeforeSeq, undefined);
  assert.deepEqual(texts(adapter.readHistory(id, file, generation, { fromSeq: ends[0] + 3, limit: 1 }).messages), ['answer \ud83d\ude80']);
  assert.deepEqual(texts(adapter.readHistory(id, file, generation, { beforeSeq: ends[1] + 1, limit: 1 }).messages), ['answer \ud83d\ude80']);
  assert.deepEqual(adapter.readHistory(id, file, generation, { beforeSeq: 0 }).messages, []);
});

test('Claude internal textual wrappers cannot become dialogue or titles, including in mixed rows', t => {
  const { adapter, file, id } = fixture(t);
  const hidden = ['task-notification', 'teammate-message', 'thinking', 'analysis', 'tool_result', 'tool-result',
    'tool_call', 'tool-call', 'tool-use', 'tool-output', 'local-command-stderr', 'system-reminder'];
  const wrapped = hidden.map((tag, i) => `<${tag} reason="fixture">PRIVATE_${i}</${tag}>`);
  const plain = (text: string) => ({ type: 'text', text });
  fs.writeFileSync(file, jsonl(
    ...wrapped.map(text => row('user', text)),
    ...wrapped.map(text => row('assistant', `A private text wrapper follows: ${text}`)),
    row('user', [...wrapped.map(plain), plain('Visible first prompt'), { type: 'tool_result', content: 'PRIVATE_TOOL' }]),
    row('assistant', [plain('Visible response one'), ...wrapped.map(plain), plain('Visible response two')]),
    ...wrapped.map(text => ({ type: 'custom-title', customTitle: text })),
  ));
  let [meta] = adapter.list();
  assert.equal(meta.title, 'Visible first prompt');
  assert.deepEqual(texts(adapter.readHistory(id, file, meta.generation!, {}).messages),
    ['Visible first prompt', 'Visible response one\nVisible response two']);
  adapter.discard(id, file, meta.revision);
  fs.appendFileSync(file, jsonl({ type: 'custom-title', customTitle: 'Visible title' },
    row('assistant', [plain(wrapped[0]), plain('Visible live response'), plain(wrapped[1])])));
  [meta] = adapter.list(() => true);
  assert.equal(meta.title, 'Visible title');
  assert.deepEqual(texts(adapter.readNew(id, file, meta.revision)), ['Visible live response']);
});

test('Claude API error records are not titles, visible dialogue, or evidence of a reply', t => {
  const { adapter, file, id } = fixture(t);
  const error = { isApiErrorMessage: true, cwd: '/not-a-real-project' };
  fs.writeFileSync(file, jsonl(
    row('user', 'fixture raw error title', error),
    row('assistant', 'fixture raw error body', error),
    { type: 'custom-title', customTitle: 'fixture raw alternate title', ...error },
    row('user', 'This is the visible title', { cwd: '/real-fixture' }),
  ));
  let [meta] = adapter.list();
  assert.equal(meta.title, 'This is the visible title');
  assert.equal(meta.cwd, '/real-fixture');
  assert.deepEqual(texts(adapter.readHistory(id, file, meta.generation!, {}).messages), ['This is the visible title']);
  adapter.discard(id, file, meta.revision);
  const before = meta.lastSeq;
  fs.appendFileSync(file, jsonl(
    row('user', 'The submitted prompt'),
    row('assistant', [{ type: 'text', text: 'fixture raw API error' }], error),
  ));
  [meta] = adapter.list();
  assert.ok(meta.lastSeq > before);
  assert.deepEqual(texts(adapter.readNew(id, file, meta.revision)), ['The submitted prompt']);
  const turn = adapter.readHistory(id, file, meta.generation!, { fromSeq: before, limit: 500 });
  assert.ok(turn.messages.every(message => message.role !== 'assistant'), 'A zero-exit CLI still has no successful reply');
});

test('Claude indexes bounded samples, caches unchanged files, and reads only a needed history window', t => {
  const { adapter, file, id } = fixture(t);
  const long = 'x'.repeat(5 * 1024 * 1024);
  fs.writeFileSync(file, jsonl(row('user', 'original prompt', { cwd: '/project' }),
    row('assistant', [{ type: 'tool_use', input: long }]),
    row('assistant', 'following huge hidden line'), { type: 'custom-title', customTitle: 'Tail title' },
    ...Array.from({ length: 40 }, (_, i) => row('assistant', `tail ${i + 1}`))));
  let readCount = 0;
  const read = fs.readSync;
  mockRead(t);
  function mockRead(context: TestContext) {
    context.mock.method(fs, 'readSync', (...args: Parameters<typeof read>) => {
      const n = Reflect.apply(read, fs, args) as number;
      readCount += n;
      return n;
    });
  }
  const [meta] = adapter.list(() => true);
  assert.equal(meta.title, 'Tail title');
  assert.ok(readCount < 25 * 1024, `initial indexed bytes: ${readCount}`);
  readCount = 0;
  assert.equal(adapter.list()[0].generation, meta.generation);
  adapter.discard(id, file, meta.revision);
  assert.equal(readCount, 0);

  const latest = adapter.readHistory(id, file, meta.generation!, { limit: 3 });
  assert.deepEqual(texts(latest.messages), ['tail 38', 'tail 39', 'tail 40']);
  assert.ok(readCount < 80 * 1024, `recent read bytes: ${readCount}`);
  assert.deepEqual(texts(adapter.readHistory(id, file, meta.generation!, { fromSeq: 0, limit: 2 }).messages),
    ['original prompt', 'following huge hidden line']);
});

test('Claude recovers an external cwd between samples without using internal rows or replaying history', t => {
  const { adapter, root, file, id } = fixture(t);
  const cwd = '/real-fixture-project';
  const content = jsonl(
    row('user', 'internal', { isSidechain: true, cwd: '/wrong-project', padding: 'x'.repeat(20 * 1024) }),
    row('user', 'original external prompt', { cwd, padding: 'x'.repeat(20 * 1024) }),
    row('assistant', 'original external answer', { padding: 'x'.repeat(10 * 1024) }),
  );
  fs.writeFileSync(file, content);
  let readCount = 0;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof read>) => {
    const bytes = Reflect.apply(read, fs, args) as number;
    readCount += bytes;
    return bytes;
  });
  const [meta] = adapter.list();
  assert.equal(meta.cwd, cwd);
  assert.equal(meta.title, 'original external prompt');
  assert.equal(meta.lastSeq, length(content));
  adapter.discard(id, file, meta.revision);
  readCount = 0;
  assert.deepEqual(adapter.list(), [meta]);
  assert.equal(readCount, 0);

  const restored = new ClaudeAdapter(root);
  restored.restoreCheckpoints(JSON.parse(JSON.stringify(adapter.checkpoints())));
  const [reloaded] = restored.list();
  assert.equal(reloaded.cwd, cwd);
  assert.equal(reloaded.generation, meta.generation);
  assert.deepEqual(restored.readNew(id, file, reloaded.revision), []);
  assert.deepEqual(texts(restored.readHistory(id, file, reloaded.generation!, {}).messages),
    ['original external prompt', 'original external answer']);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('Claude does not recover cwd from unfinished or out-of-budget records', t => {
  const { adapter, file, id } = fixture(t);
  const fallback = 'Claude Code/-home-example-project';
  const cwd = '/real-fixture-project';
  fs.writeFileSync(file, line(row('user', 'incomplete first turn', { cwd, padding: 'x'.repeat(20 * 1024) }), ''));
  const [partial] = adapter.list();
  assert.equal(partial.cwd, fallback);
  adapter.discard(id, file, partial.revision);
  fs.appendFileSync(file, '\n');
  const [completed] = adapter.list();
  assert.equal(completed.cwd, cwd);
  assert.equal(completed.generation, partial.generation);

  const pad = 'x'.repeat(5 * 1024 * 1024);
  fs.writeFileSync(file, jsonl(
    row('user', 'oversized first turn', { cwd: '/oversized-record', padding: pad }),
    row('assistant', 'outside the bounded prefix', { cwd }),
    row('assistant', 'tail without cwd', { padding: 'x'.repeat(10 * 1024) }),
  ));
  let readCount = 0;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof read>) => {
    const bytes = Reflect.apply(read, fs, args) as number;
    readCount += bytes;
    return bytes;
  });
  const [bounded] = adapter.list();
  assert.equal(bounded.cwd, fallback);
  assert.ok(readCount < 4 * 1024 * 1024 + 25 * 1024, `fallback read bytes: ${readCount}`);
  readCount = 0;
  assert.deepEqual(adapter.list(), [bounded]);
  assert.equal(readCount, 0);
});

test('Claude boundaries survive partial appends, reconnects and history replacement without replay', t => {
  const { adapter, root, file, id } = fixture(t);
  let content = jsonl(row('user', 'seed', { cwd: '/one' }));
  fs.writeFileSync(file, content);
  let [meta] = adapter.list();
  const generation = meta.generation!;
  adapter.discard(id, file, meta.revision);
  const word = Buffer.from(line(row('assistant', 'watched \ud83d\udc9a')));
  const split = word.indexOf(Buffer.from('\ud83d\udc9a')) + 2;
  fs.appendFileSync(file, word.subarray(0, split));
  [meta] = adapter.list();
  assert.equal(meta.generation, generation);
  assert.deepEqual(adapter.readNew(id, file, meta.revision), []);
  assert.deepEqual(texts(adapter.readHistory(id, file, generation, {}).messages), ['seed']);

  const restored = new ClaudeAdapter(root);
  restored.restoreCheckpoints(JSON.parse(JSON.stringify(adapter.checkpoints())));
  fs.appendFileSync(file, word.subarray(split));
  content += word.toString();
  [meta] = restored.list();
  assert.equal(meta.generation, generation);
  // Reconnect establishes a new live boundary at current metadata.
  restored.discard(id, file, meta.revision);
  assert.deepEqual(restored.readNew(id, file, meta.revision), []);
  assert.deepEqual(texts(restored.readHistory(id, file, generation, {}).messages), ['seed', 'watched \ud83d\udc9a']);

  const next = line(row('assistant', 'one live answer'), '');
  fs.appendFileSync(file, next);
  [meta] = restored.list();
  assert.deepEqual(restored.readNew(id, file, meta.revision), []);
  fs.appendFileSync(file, '\n');
  [meta] = restored.list();
  const live = restored.readNew(id, file, meta.revision);
  content += `${next}\n`;
  assert.equal(meta.generation, generation);
  assert.deepEqual(texts(live), ['one live answer']);
  assert.equal(live[0].seq, length(content));
  assert.deepEqual(restored.readNew(id, file, meta.revision), []);
  fs.appendFileSync(file, line({ type: 'custom-title', customTitle: 'Live title' }));
  [meta] = restored.list();
  assert.equal(meta.title, 'Live title');
  restored.discard(id, file, meta.revision);

  fs.writeFileSync(file, jsonl(row('user', 'rewind', { cwd: '/two' })));
  assert.throws(() => restored.readHistory(id, file, generation, {}), /history changed/);
  [meta] = restored.list();
  const truncated = meta.generation!;
  assert.notEqual(truncated, generation);
  assert.equal(meta.cwd, '/two');
  assert.deepEqual(restored.readNew(id, file, meta.revision), []);
  const grownRewrite = jsonl(row('user', 'rewritten', { cwd: '/new-home' }), row('assistant', 'grows on same inode'));
  fs.writeFileSync(file, grownRewrite);
  [meta] = restored.list();
  assert.notEqual(meta.generation, truncated);
  assert.equal(meta.cwd, '/new-home');
  assert.deepEqual(restored.readNew(id, file, meta.revision), []);
  assert.deepEqual(texts(restored.readHistory(id, file, meta.generation!, {}).messages), ['rewritten', 'grows on same inode']);
  const replacement = `${file}.old`;
  fs.renameSync(file, replacement);
  fs.writeFileSync(file, grownRewrite);
  const [rotated] = restored.list();
  assert.notEqual(rotated.generation, meta.generation);
  assert.equal(rotated.lastSeq, meta.lastSeq);
});
