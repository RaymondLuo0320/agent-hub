import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DoubaoCliAdapter } from '../agent/src/doubao-work-cli.ts';

const id = '38412345678901237';
const uid = '137900008888';
function fixture() {
  const config = { executable: 'fake', account: createHash('sha256').update(uid).digest('hex') };
  const state = { uid, turns: [{ query: '问题 1', response: '回答 1' }], sends: 0, exports: 0,
    unavailable: false, wrongReceipt: false };
  const adapter = () => new DoubaoCliAdapter(config, '.', async (args, text) => {
    if (args[0] === 'auth') return '用户 ID：' + state.uid;
    if (args[0] === '--list') return JSON.stringify({ result: { sessions: [
      { session_id: id, title: '问题 1', updated_at: '2026-12-28T14:32:05+08:00' },
    ] } });
    assert.equal(args[1], id);
    if (args[0] === '--export') {
      state.exports++;
      if (state.unavailable) throw new Error('private diagnostic');
      return JSON.stringify(state.turns);
    }
    assert.deepEqual(args, ['--resume', id, '-p', '-', '--json']);
    state.sends++;
    await delay(25);
    if (!state.wrongReceipt) state.turns.push({ query: text!, response: '回答 2' });
    return JSON.stringify({ session_id: state.wrongReceipt ? 'different' : id, subtype: 'success', is_error: false });
  });
  return { state, adapter };
}

test('Doubao CLI indexes titles, fetches on open and resumes the same 64-bit ID without passing prompts as arguments', async () => {
  const { state, adapter } = fixture();
  const a = adapter();
  await a.refresh();
  const row = a.list()[0];
  assert.equal(row.localId, id);
  assert.equal(row.cwd, '豆包 CLI');
  assert.equal(state.exports, 0);
  await a.open(id);
  a.discard(id);
  const input = '问题 2\n第二行';
  const task = a.send(row, input, () => {});
  await assert.rejects(a.send(row, 'duplicate', () => {}), /上一轮/);
  await task;
  assert.equal(state.sends, 1);
  assert.equal(a.list()[0].lastSeq, 4);
  assert.deepEqual(a.readNew(id).map(m => m.text), [input, '回答 2']);
  assert.deepEqual(a.takeResults(row.file), [{ seq: 4, startSeq: 3, outcome: 'success' }]);
  assert.deepEqual(a.readNew(id), []);
  const checkpoint = a.checkpoints();
  assert.ok(!JSON.stringify(checkpoint).includes(input));
  const b = adapter();
  b.restoreCheckpoints(checkpoint);
  await b.refresh();
  await b.open(id);
  assert.equal(b.list()[0].generation, row.generation);
  assert.deepEqual(b.readNew(id), []);
  assert.deepEqual(b.readHistory(id, row.file, row.generation!, { beforeSeq: 3, limit: 2 }).messages.map(m => m.text),
    ['问题 1', '回答 1']);
  state.turns[0].response = '替换';
  await b.open(id, true);
  assert.notEqual(b.list()[0].generation, row.generation);
});

test('Doubao CLI keeps changed identities, missing sessions and uncertain receipts out of desktop delivery', async () => {
  const { state, adapter } = fixture();
  const a = adapter();
  await a.refresh();
  const row = a.list()[0];
  state.uid = '729898';
  await assert.rejects(a.send(row, 'test', () => {}), /账号已变更/);
  state.uid = uid;
  state.unavailable = true;
  await assert.rejects(a.send(row, 'test', () => {}), /原会话/);
  assert.equal(state.sends, 0);
  state.unavailable = false;
  state.wrongReceipt = true;
  await assert.rejects(a.send(row, 'test', () => {}), /未确认/);
  assert.equal(state.sends, 1);
});

test('Doubao CLI acknowledges a long turn through the new assignment before model completion', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-doubao-receipt-'));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = dir;
  t.after(() => {
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const system = path.join(dir, 'doubao_cli', 'agent_mode', uid, 'workspace', '.sessions', id, 'agents', 'm_123', 'system');
  fs.mkdirSync(system, { recursive: true });
  const file = path.join(system, 'assignment.md');
  fs.writeFileSync(file, '# Assignment\n');
  const pending = Promise.withResolvers<string>();
  const config = { executable: 'fake', account: createHash('sha256').update(uid).digest('hex') };
  const a = new DoubaoCliAdapter(config, dir, async (args, input) => {
    if (args[0] === 'auth') return '用户 ID: ' + uid;
    if (args[0] === '--list') return JSON.stringify({ result: { sessions: [{ session_id: id, title: 'test' }] } });
    if (args[0] === '--export') return '[]';
    fs.appendFileSync(file, '## [2026-12-28T06:42:57.349538307Z] 需求\n' + input + '\n');
    return pending.promise;
  });
  await a.refresh();
  await a.send(a.list()[0], 'exact prompt', () => {});
  assert.equal(a.list()[0].status, 'running');
  pending.resolve(JSON.stringify({ session_id: id, subtype: 'success', is_error: false }));
  await delay(5);
  assert.equal(a.list()[0].status, 'idle');
});
