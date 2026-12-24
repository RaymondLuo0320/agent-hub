import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = args.find(arg => arg === '--session-id' || arg === '--resume');
const id = args[args.indexOf(mode) + 1];
const outputIndex = args.indexOf('--output-format');
const cwd = process.cwd();
assert.ok(args.includes('-p') || args.includes('--print'));
assert.match(id, /^[a-f0-9-]{36}$/i);
const allowed = new Set(['-p', '--print', mode, id]);
if (outputIndex >= 0) {
  assert.equal(args[outputIndex + 1], 'json');
  allowed.add('--output-format');
  allowed.add('json');
}
assert.ok(args.every(arg => allowed.has(arg)), 'Prompt or unexpected option appeared on argv');

const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const prompt = Buffer.concat(input).toString('utf8').trim();
let answer;
if (mode === '--session-id') {
  assert.equal(prompt, 'FIXTURE_FIRST_PROMPT');
  answer = 'FIXTURE_FIRST_ANSWER';
} else if (prompt === 'FIXTURE_SECOND_PROMPT') {
  answer = 'FIXTURE_SECOND_ANSWER';
} else if (prompt === 'FIXTURE_EXTERNAL_FOLLOWUP') {
  answer = 'FIXTURE_EXTERNAL_FOLLOWUP_ANSWER';
} else {
  const exportDir = path.join(process.env.AGENTHUB_NODE_CONFIG_DIR, 'feishu-exports', 'claude-code', id);
  assert.ok(prompt.includes(fs.realpathSync(path.join(cwd, '.agenthub', 'inbox'))));
  assert.ok(prompt.includes(fs.realpathSync(exportDir)));
  fs.writeFileSync(path.join(exportDir, process.env.FIXTURE_CLAUDE_EXPORT_NAME),
    Buffer.from(process.env.FIXTURE_CLAUDE_EXPORT_BYTES, 'base64'), { flag: 'wx' });
  answer = 'FIXTURE_ATTACHMENT_ANSWER';
}

const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-z0-9]/gi, '-'));
const transcript = path.join(project, `${id}.jsonl`);
assert.equal(fs.existsSync(transcript), mode === '--resume');
if (id === '00000000-0000-4000-8000-000000000199') {
  assert.equal(mode, '--resume');
  assert.ok(fs.readFileSync(transcript, 'utf8').includes('FIXTURE_EXTERNAL_ANSWER'));
}
fs.appendFileSync(process.env.FIXTURE_CLAUDE_CALLS, `${JSON.stringify({ mode, id, cwd, prompt })}\n`);

const row = (type, content, rest = {}) => ({
  type, cwd, sessionId: id, timestamp: new Date().toISOString(), message: { role: type, content }, ...rest,
});
const rows = [
  row('user', prompt),
  row('assistant', [{ type: 'thinking', thinking: 'FIXTURE_HIDDEN_THINKING' }]),
  row('assistant', [{ type: 'tool_use', id: 'tool_fixture', name: 'Fixture', input: { text: 'FIXTURE_HIDDEN_TOOL' } }]),
  row('user', [{ type: 'tool_result', tool_use_id: 'tool_fixture', content: 'FIXTURE_HIDDEN_RESULT' }]),
  row('assistant', 'FIXTURE_HIDDEN_SIDECHAIN', { isSidechain: true }),
  row('assistant', [{ type: 'text', text: answer }]),
];
// Write a whole turn at once so the first poll cannot depend on an intermediate file state.
fs.appendFileSync(transcript, rows.map(value => `${JSON.stringify(value)}\n`).join(''));
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'FIXTURE_CLI_STDOUT', session_id: id }));
