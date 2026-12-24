import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const [print, operation, id, format, json] = process.argv.slice(2);
assert.equal(print, '-p');
assert.equal(format, '--output-format');
assert.equal(json, 'json');
assert.match(id, /^[0-9a-f-]{36}$/);
const cwd = process.cwd();
const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-z0-9]/gi, '-'));
const file = path.join(project, `${id}.jsonl`);
const parts = [];
for await (const chunk of process.stdin) parts.push(chunk);
const prompt = Buffer.concat(parts).toString('utf8');
let answer;
if (operation === '--session-id') {
  assert.match(prompt, /remember the test code [0-9A-F]{16}/);
  assert.equal(fs.existsSync(file), false);
  answer = 'ACK';
  fs.mkdirSync(project, { recursive: true });
} else {
  assert.equal(operation, '--resume');
  assert.doesNotMatch(prompt, /[0-9A-F]{16}/);
  const user = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
  answer = /remember the test code ([0-9A-F]{16})/.exec(user.message.content)[1];
  if (process.env.CLAUDE_LIVE_SMOKE_FIXTURE_FAIL === '1') answer = 'WRONG';
}
const row = (type, content) => ({
  type, sessionId: id, cwd, timestamp: new Date().toISOString(), message: { role: type, content },
});
const rows = [
  row('user', prompt),
  row('assistant', [{ type: 'thinking', thinking: 'HIDDEN' }]),
  row('assistant', [{ type: 'text', text: answer }]),
];
fs.appendFileSync(file, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
