import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const bridge = process.env.TEST_BRIDGE === '1';
if (args.includes('--session-id') && !bridge) {
  assert.match(readFileSync(0, 'utf8'), /READY/);
  console.log(JSON.stringify({ session_id: args[args.indexOf('--session-id') + 1], result: 'READY' }));
  process.exit(0);
}
const create = args.includes('--session-id');
const session = args[args.indexOf(create ? '--session-id' : '--resume') + 1];
if (!bridge) {
  assert.equal(session, process.env.TEST_SESSION);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-5');
}
assert.equal(process.env.FEISHU_APP_SECRET, undefined);
assert.equal(process.env.AGENTPAGES_TOKEN, undefined);
const prompt = readFileSync(0, 'utf8');
const { message, minutes, notes } = JSON.parse(prompt.split('\n').at(-1));
appendFileSync('received.jsonl', JSON.stringify({ id: message.id, kind: message.kind,
  ...(bridge && { session, create, context: prompt.includes('local-context') }),
  notes: (notes ?? minutes?.discussion.filter(item => item.from === '@human') ?? []).map(item => item.text),
  through: message.through, mine: minutes?.mine.map(task => task.promise) }) + '\n');
const result = message.kind === 'ask' ? JSON.stringify({ reply: 'Keep status', todo: 'Test B17' }) : 'Noted';
console.log(JSON.stringify({ session_id: session, result }));
