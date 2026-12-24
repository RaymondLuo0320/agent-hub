import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const [chat, quiet, resume, id, query, prompt] = args;
assert.deepEqual([args.length, chat, quiet, resume, query], [6, 'chat', '-Q', '--resume', '-q']);
const home = process.env.HOME;
const profile = path.join(home, '.hermes');
assert.equal(process.env.HERMES_HOME, profile);
const cwd = process.cwd();
const calls = path.join(home, 'hermes-calls.jsonl');
fs.appendFileSync(calls, JSON.stringify({ id, cwd, prompt }) + '\n');

async function waitForRelease(ready, release) {
  fs.writeFileSync(path.join(home, ready), '');
  const file = path.join(home, release);
  const deadline = Date.now() + 12_000;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${release}`);
    await delay(20);
  }
}

if (prompt === 'FIXTURE_HERMES_RECOVERY') await waitForRelease('recovery-ready', 'recovery-write');

const attachment = prompt.split('\n').find(line => line.startsWith('- '))?.slice(2);
if (attachment) {
  const inbox = path.join(cwd, '.agenthub', 'inbox', 'hermes', id);
  const relative = path.relative(inbox, attachment);
  const segments = relative.split(path.sep);
  assert.equal(segments.length, 2);
  assert.ok(segments[0] && segments[0] !== '..' && !path.isAbsolute(relative), 'Unexpected attachment location');
}
// Simulate the CLI resolving a different session between the final check and execution.
const redirected = attachment && path.basename(attachment) === 'hermes redirect.bin';
if (attachment) {
  const exportDir = path.join(process.env.AGENTHUB_NODE_CONFIG_DIR, 'feishu-exports', 'hermes', id);
  const turnDirectory = prompt.split('\n').at(-1)?.split('\uff1a').at(-1);
  assert.equal(path.dirname(turnDirectory), exportDir, 'Unexpected export directory');
  const name = redirected ? 'hermes unverified.bin' : 'hermes result.bin';
  fs.writeFileSync(path.join(turnDirectory, name), Buffer.concat([Buffer.from([0xf2, 0, 0x13]), fs.readFileSync(attachment)]),
    { flag: 'wx' });
}
const receipt = redirected ? '20261220_100003_beef03' : id;
const answer = redirected ? 'FIXTURE_HERMES_WRONG_ANSWER'
  : attachment ? 'FIXTURE_HERMES_ATTACHMENT_ANSWER' : `answer to ${prompt}`;
const db = new DatabaseSync(path.join(profile, 'state.db'));
try {
  assert.equal(db.prepare('SELECT cwd FROM sessions WHERE id=?').get(id)?.cwd, cwd);
  assert.equal(db.prepare('SELECT cwd FROM sessions WHERE id=?').get(receipt)?.cwd, cwd);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE session_id=? AND role='assistant' AND content=?")
    .get(id, 'FIXTURE_HERMES_EXISTING_ANSWER'));
  const write = db.prepare('INSERT INTO messages(session_id, role, content, timestamp, active) VALUES (?,?,?,?,?)');
  const time = Date.now() / 1000;
  db.exec('BEGIN');
  write.run(receipt, 'user', prompt, time, 1);
  write.run(receipt, 'tool', 'FIXTURE_HERMES_PRIVATE_TOOL', time, 1);
  write.run(receipt, 'assistant', 'FIXTURE_HERMES_PRIVATE_INACTIVE', time, 0);
  write.run(receipt, 'assistant', answer, time, 1);
  db.exec('COMMIT');
} finally {
  db.close();
}
if (redirected) await waitForRelease('redirect-written', 'redirect-receipt');
console.log('FIXTURE_HERMES_STDOUT_MUST_NOT_BE_PUBLISHED');
console.error(`session_id: ${receipt}`);
