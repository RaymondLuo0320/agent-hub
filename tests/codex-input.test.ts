import test from 'node:test';
import assert from 'node:assert/strict';
import { codexInput } from '../agent/src/codex-input.ts';

const ask = 'item/tool/requestUserInput';
const command = 'item/commandExecution/requestApproval';
const files = 'item/fileChange/requestApproval';
const permissions = 'item/permissions/requestApproval';
const elicitation = 'mcpServer/elicitation/request';
const toolCall = {
  threadId: 'thread', turnId: 'turn', serverName: 'fixture', environmentId: 'work', mode: 'form',
  message: 'PRIVATE', requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'view_sample', tool_description: 'PRIVATE',
    tool_params: { record_id: 'PRIVATE' }, tool_params_display: [{ name: 'record_id', value: 'PRIVATE' }] },
};
type Prompt = NonNullable<ReturnType<typeof codexInput>>;
const labels = ({ input }: Prompt) => input.questions[0].options.map(o => o.label);

test('Codex answers preserve question IDs, selected labels and free text in one RPC result', () => {
  const options = [{ label: '轻量版（推荐）', description: '仅安装核心功能' }, { label: '标准版', description: '全量安装' }];
  const prompt = codexInput(ask, { isBlocking: false, autoResolutionMs: 1, questions: [
    { id: 'edition', header: '版本', question: '安装哪个版本？', options },
    { id: 'folder', header: '位置', question: '安装到哪里？', options: null },
    { id: 'other', header: '备用版本', question: '还有偏好？', options, isOther: true },
  ] })!;
  assert.equal(prompt.input.kind, 'question');
  assert.equal(prompt.input.blocking, false);
  assert.deepEqual(prompt.input.questions[0], { title: '版本', text: '安装哪个版本？', options, allowText: false });
  assert.deepEqual(prompt.input.questions.map(q => q.allowText), [false, true, true]);
  assert.deepEqual(prompt.result([options[0].label, '/my folder', '便携版']), { answers: {
    edition: { answers: ['轻量版（推荐）'] }, folder: { answers: ['/my folder'] }, other: { answers: ['便携版'] },
  } });
  assert.equal(codexInput(ask, { questions: [] }), undefined);
  assert.equal(codexInput('item/tool/call', { questions: [{}] }), undefined);
});

test('secret prompts are replaced locally, and skipping one does not shift later answers', () => {
  const secret = { id: 'PRIVATE', header: 'PRIVATE', question: 'PRIVATE', isSecret: true, options: [{ label: 'PRIVATE' }] };
  const prompt = codexInput(ask, { questions: [secret, { id: 'next', header: '下一题', question: '填写名称', options: null }] })!;
  assert.equal(prompt.input.blocking, true);
  assert.doesNotMatch(JSON.stringify(prompt.input), /PRIVATE/);
  assert.deepEqual(labels(prompt), ['跳过此题']);
  assert.deepEqual(prompt.result(['跳过此题', '项目 A']), { answers: { next: { answers: ['项目 A'] } } });
  assert.deepEqual(codexInput(ask, { questions: [secret] })!.result(['跳过此题']), { answers: {} });
});

test('command approvals distinguish one-time decisions and never offer session or policy changes', () => {
  const prompt = codexInput(command, {
    command: 'npm ci', cwd: '/project', reason: '安装依赖', environmentId: 'build',
    additionalPermissions: { fileSystem: { write: ['/cache'] } }, commandActions: [{ command: 'PRIVATE' }],
    availableDecisions: ['accept', 'acceptForSession', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['PRIVATE'] } }, 'decline', 'cancel'],
  })!;
  assert.equal(prompt.input.kind, 'approval');
  assert.equal(prompt.input.blocking, true);
  const { text } = prompt.input.questions[0];
  for (const field of ['npm ci', '/project', '安装依赖', 'build', '/cache']) assert.ok(text.includes(field));
  assert.doesNotMatch(JSON.stringify(prompt.input), /PRIVATE/);
  assert.deepEqual(labels(prompt), ['允许本次', '拒绝', '取消本轮']);
  assert.deepEqual(prompt.result(['允许本次']), { decision: 'accept' });
  assert.deepEqual(prompt.result(['拒绝']), { decision: 'decline' });
  assert.deepEqual(prompt.result(['取消本轮']), { decision: 'cancel' });
  assert.throws(() => prompt.result([]));
  assert.throws(() => prompt.result(['acceptForSession']));
});

test('Codex MCP tool confirmations use single-call elicitation results and keep values on the Node', () => {
  const prompt = codexInput(elicitation, toolCall, undefined, true)!;
  assert.equal(prompt.input.kind, 'approval');
  assert.equal(prompt.input.blocking, true);
  assert.match(prompt.input.questions[0].text, /fixture.*view_sample.*work.*record_id/s);
  assert.doesNotMatch(JSON.stringify(prompt.input), /PRIVATE/);
  assert.deepEqual(labels(prompt), ['允许本次', '拒绝']);
  assert.deepEqual(prompt.result(['允许本次']), { action: 'accept', content: {}, _meta: null });
  assert.deepEqual(prompt.result(['拒绝']), { action: 'decline', content: null, _meta: null });
  assert.throws(() => prompt.result(['acceptForSession']));
});

test('MCP forms, URLs, verification and uncorrelated calls explain why approval is unavailable', () => {
  for (const change of [
    { mode: 'url', url: 'PRIVATE' }, { mode: 'openai/userVerification', challenge: 'PRIVATE' },
    { mode: 'openai/form' }, { requestedSchema: { type: 'object', properties: { PRIVATE: {} } } },
    { requestedSchema: { type: 'object', properties: {}, required: ['PRIVATE'] } },
    { requestedSchema: null }, { _meta: null }, { _meta: { tool_name: 'example' } },
    { _meta: { codex_approval_kind: 'mcp_tool_call' } }, { serverName: '' }, { turnId: null },
  ]) {
    const params = { ...toolCall, ...change };
    const prompt = codexInput(elicitation, params, undefined, !!params.turnId)!;
    assert.deepEqual(labels(prompt), ['拒绝']);
    assert.match(prompt.input.questions[0].text, /无法/);
    assert.doesNotMatch(JSON.stringify(prompt.input), /PRIVATE/);
    assert.throws(() => prompt.result(['允许本次']));
    assert.deepEqual(prompt.result(['拒绝']), { action: 'decline', content: null, _meta: null });
  }
});

test('network requests show their destination and respect the available decisions', () => {
  const networkApprovalContext = { protocol: 'https', host: 'registry.example' };
  const prompt = codexInput(command, { networkApprovalContext, availableDecisions: ['cancel', 'accept'] })!;
  assert.match(prompt.input.questions[0].text, /https:\/\/registry\.example/);
  assert.deepEqual(labels(prompt), ['取消本轮', '允许本次']);
  const special = codexInput(command, { networkApprovalContext, availableDecisions: ['acceptForSession', 'decline'] })!;
  assert.deepEqual(labels(special), ['拒绝']);
  assert.throws(() => special.result(['允许本次']));
  const persistentOnly = codexInput(command, { networkApprovalContext, availableDecisions: ['acceptForSession'] })!;
  assert.deepEqual(labels(persistentOnly), ['取消本轮']);
  assert.deepEqual(labels(codexInput(command, { reason: '执行命令' })!), ['拒绝', '取消本轮']);
});

test('file approvals describe paths and operations without exposing diffs', () => {
  const changes = [
    { path: 'old', kind: { type: 'update', move_path: 'new' }, diff: 'PRIVATE' },
    { path: 'docs', kind: { type: 'add' }, diff: 'PRIVATE' },
    { path: 'unused', kind: { type: 'delete' }, diff: 'PRIVATE' },
  ];
  const prompt = codexInput(files, { grantRoot: '/project', reason: '整理文件' }, changes)!;
  assert.match(prompt.input.questions[0].text, /整理文件.*\/project.*old → new.*新增 docs.*删除 unused/s);
  assert.doesNotMatch(JSON.stringify(prompt.input), /PRIVATE/);
  assert.deepEqual(prompt.result(['允许本次']), { decision: 'accept' });
  assert.deepEqual(labels(codexInput(files, { grantRoot: '/project' })!), ['拒绝', '取消本轮']);
});

test('permission prompts return the requested profile for this turn only or an empty grant', () => {
  const profile = { network: { enabled: true }, fileSystem: { read: ['/docs'], entries: [
    { access: 'write', path: { type: 'path', path: '/project' } },
    { access: 'read', path: { type: 'glob_pattern', pattern: '/out/*.log' } },
  ] } };
  const prompt = codexInput(permissions, { permissions: profile })!;
  assert.match(prompt.input.questions[0].text, /网络.*读取 \/docs.*写入 \/project.*读取 \/out\/\*\.log/s);
  assert.deepEqual(labels(prompt), ['允许本轮', '拒绝']);
  assert.deepEqual(prompt.result(['允许本轮']), { permissions: profile, scope: 'turn' });
  assert.deepEqual(prompt.result(['拒绝']), { permissions: {}, scope: 'turn' });
  assert.deepEqual(labels(codexInput(permissions, { permissions: { network: null, fileSystem: null } })!), ['拒绝']);
});
