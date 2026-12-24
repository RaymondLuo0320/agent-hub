import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HubDB } from '../server/src/db.ts';
import { parseFeishuEvent, type FeishuTransport } from '../server/src/feishu.ts';
import { FeishuTopics } from '../server/src/feishu-topics.ts';
import { CodexAppServerClient } from '../agent/src/codex-app-server.ts';
import { CodexPrompts } from '../agent/src/codex-prompts.ts';
import type { SessionInput } from '../shared/types.ts';

const scope = { appId: 'cli_test', owner: 'ou_owner' };
const chat = 'oc_owner';
const id = 'd:s';
function fixture(t: test.TestContext) {
  const db = new HubDB(':memory:');
  t.after(() => db.db.close());
  db.upsertSession({ id, deviceId: 'd', localId: 's', agent: 'codex', title: 'Fixture', cwd: '/test',
    createdAt: 1, updatedAt: 1, lastSeq: 0, status: 'running' });
  const submissions: unknown[] = [];
  const cards = new Map<string, any>();
  const attempts: string[] = [];
  const transport: FeishuTransport = {
    async createRoot() { return { root: 'om_root', thread: 'omt_root', chat }; },
    async updateRoot(message, card) { cards.set(message, card); },
    async reply() { assert.fail('unexpected text fallback'); },
    async replyCard(root, card, uuid) {
      assert.equal(root, 'om_root');
      attempts.push(uuid);
      const message = 'om_input_' + attempts.length;
      cards.set(message, card);
      return { message, thread: 'omt_root' };
    },
  };
  const topics = new FeishuTopics(db, {
    async sendToSession() { assert.fail('unexpected new turn'); },
    async stopSession() { assert.fail('unexpected stop'); },
    async answerInput(...args) { submissions.push(args); },
  }, transport, scope);
  topics.setMode(id, 'active');
  function sync(inputs: SessionInput[]) { topics.observe({ id, cause: 'update', inputs }); }
  function act(value: unknown, message = 'om_input_1', input?: string, chatId = chat, owner = scope.owner) {
    const event = parseFeishuEvent(scope, 'action', {
      app_id: scope.appId, event_id: randomUUID(), operator: { open_id: owner },
      context: { open_chat_id: chatId, open_message_id: message }, action: { value, input_value: input },
    });
    if (event) return topics.dispatch(event);
  }
  const control = (message = 'om_input_1', tag = 'button') =>
    cards.get(message).body.elements.find((e: any) => e.tag === tag)?.behaviors[0].value;
  return { cards, topics, db, submissions, sync, act, control, transport, attempts };
}

const prompt: SessionInput = { id: 'req-1', kind: 'question', blocking: true, questions: [
  { title: '语言', text: '选择语言', options: [{ label: '中文', description: '中文文档' }, { label: '英文' }] },
  { title: '标题', text: '自定义标题', options: [], allowText: true },
] };
const approval: SessionInput = { id: 'req-2', kind: 'approval', blocking: true,
  questions: [{ title: '确认执行', text: 'npm test', options: [{ label: '允许本次' }, { label: '拒绝' }] }] };

test('multi-question callbacks rotate tokens, collect text and submit only once to the original request', async t => {
  const { cards, topics, db, submissions, sync, act, control, attempts } = fixture(t);
  sync([prompt, approval]);
  await topics.flush();
  await topics.flush();
  assert.match(JSON.stringify(cards.get('om_input_1')), /1\/2.*中文文档/);
  assert.match(JSON.stringify(cards.get('om_input_2')), /请求确认.*npm test/);
  const first = control();
  assert.deepEqual(Object.keys(first).sort(), ['command', 'token']);
  await act(first, 'om_root');
  await act(first, 'om_input_2');
  await act(first, undefined, undefined, 'oc_other');
  await act(first, undefined, undefined, chat, 'ou_other');
  assert.deepEqual(control(), first);
  await act(first, undefined, '不可覆盖选项');
  assert.match(JSON.stringify(cards.get('om_input_1')), /2\/2.*自定义标题/);
  const text = control('om_input_1', 'input');
  sync([prompt, approval]);
  await topics.flush();
  assert.equal(attempts.length, 2);
  await act(first);
  await act(text, undefined, '  ');
  assert.deepEqual(submissions, []);
  await Promise.all([act(text, undefined, '标题甲'), act(text, undefined, '标题乙')]);
  assert.deepEqual(submissions, [[id, prompt.id, ['中文', '标题甲']]]);
  assert.doesNotMatch(JSON.stringify(cards.get('om_input_1')), /callback/);
  assert.match(JSON.stringify(cards.get('om_input_1')), /已提交.*标题甲/);
  assert.ok(!db.db.serialize().includes(Buffer.from('标题甲')));
  await act(control('om_input_2'), 'om_input_2');
  assert.deepEqual(submissions[1], [id, approval.id, ['允许本次']]);
});

test('resolved requests, paused topics and superseded cards cannot answer a new request', async t => {
  const { topics, sync, control, act, submissions } = fixture(t);
  sync([approval]);
  await topics.flush();
  const first = control();
  sync([]);
  await act(first);
  sync([approval]);
  await topics.flush();
  const second = control('om_input_2');
  await act(first, 'om_input_2');
  topics.setMode(id, 'paused');
  topics.setMode(id, 'active');
  await act(second, 'om_input_2');
  sync([approval]);
  await topics.flush();
  const third = control('om_input_3');
  topics.observe({ id, cause: 'replacement', rewritten: true });
  await act(third, 'om_input_3');
  assert.deepEqual(submissions, []);
});

test('a failed card delivery retries with the same key, but never after resolution', async t => {
  const { transport, topics, sync } = fixture(t);
  const keys: string[] = [];
  const notices: string[] = [];
  transport.reply = async (_root, text) => { notices.push(text); };
  transport.replyCard = async (_root, _card, key) => { keys.push(key); throw new Error('offline'); };
  sync([approval]);
  const now = Date.now();
  await topics.flush(now);
  await topics.flush(now + 100);
  await topics.flush(now + 10000);
  sync([]);
  await topics.flush(now + 30000);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /卡片发送失败/);
});

test('concurrent Codex requests stay tied to the initiating client and disappear on provider cleanup', async () => {
  const replies: unknown[] = [];
  const client = new CodexAppServerClient();
  client.respond = (id, result) => { replies.push({ id, result }); };
  const prompts = new CodexPrompts();
  prompts.attach(client, id => id === 'a' || id === 'b');
  const request = (threadId: string, id: string | number) => client.emit('serverRequest', {
    method: 'item/commandExecution/requestApproval', id, params: { threadId, turnId: 't', command: 'npm test' },
  });
  request('a', 1); request('b', '1'); request('other', 3);
  assert.equal(prompts.list('other').length, 0);
  const a = prompts.list('a')[0];
  await assert.rejects(prompts.answer('b', a.id, ['允许本次']));
  client.emit('serverRequest/resolved', { threadId: 'b', requestId: '1' });
  assert.equal(prompts.list('b').length, 0);
  await prompts.answer('a', a.id, ['拒绝']);
  await assert.rejects(prompts.answer('a', a.id, ['允许本次']));
  assert.deepEqual(replies, [{ id: 1, result: { decision: 'decline' } }]);
  request('a', 4); request('b', 5);
  client.emit('turn/completed', { threadId: 'a', turn: { id: 't', status: 'interrupted' } });
  assert.equal(prompts.list('a').length, 0);
  assert.equal(prompts.list('b').length, 1);
  client.emit('disconnected');
  assert.equal(prompts.list('b').length, 0);
  assert.equal(replies.length, 1);
});
