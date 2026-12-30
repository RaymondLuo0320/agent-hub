import type { SessionInput } from '../../shared/types.ts';

type Prompt = { input: Omit<SessionInput, 'id'>; result: (answers: string[]) => unknown };
type Question = SessionInput['questions'][number];
type CodexQuestion = {
  id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean;
  options: Question['options'] | null;
};
type Change = { path: string; kind: { type: string; move_path?: string | null } };

function userInput(questions: CodexQuestion[], blocking: boolean): Prompt {
  return {
    input: {
      kind: 'question', blocking,
      questions: questions.map((q): Question => {
        if (q.isSecret) return {
          title: '敏感信息', text: '请勿在飞书中填写敏感信息。可以跳过此题。',
          options: [{ label: '跳过此题' }],
        };
        const options = (q.options ?? []).map(({ label, description }) => ({ label, description }));
        return { title: q.header, text: q.question, options, allowText: !options.length || !!q.isOther };
      }),
    },
    // One server request covers the entire set. Skipped questions have no answer.
    result: answers => ({
      answers: Object.fromEntries(questions.flatMap((q, i) => q.isSecret ? [] : [[q.id, { answers: [answers[i]] }]])),
    }),
  };
}

function approval(title: string, text: string, choices: { label: string; result: unknown }[]): Prompt {
  const options = choices.map(({ label }) => ({ label }));
  return {
    input: { kind: 'approval', blocking: true, questions: [{ title, text, options }] },
    result: ([answer]) => {
      const choice = choices.find(({ label }) => label === answer);
      if (!choice) throw new Error('请选择卡片中的操作');
      return choice.result;
    },
  };
}

// Show the permission scope but keep the native profile on the originating client.
function permissionDetails({ network, fileSystem }: any): string[] {
  const details: string[] = [];
  if (network?.enabled) details.push('允许访问网络');
  for (const path of fileSystem?.read ?? []) details.push(`读取 ${path}`);
  for (const path of fileSystem?.write ?? []) details.push(`写入 ${path}`);
  for (const { path, access } of fileSystem?.entries ?? []) {
    const target = path.path ?? path.pattern ?? [path.value?.path ?? path.value?.kind, path.value?.subpath].filter(Boolean).join('/');
    const label = access === 'write' ? '写入' : access === 'read' ? '读取' : '禁止访问';
    details.push(`${label} ${target}`);
  }
  return [...new Set(details)];
}

const accept = { label: '允许本次', result: { decision: 'accept' } };
const decline = { label: '拒绝', result: { decision: 'decline' } };
const cancel = { label: '取消本轮', result: { decision: 'cancel' } };
const decisions = [accept, decline, cancel];

// Codex uses an empty MCP form for a single tool call. Other elicitations can
// contain login URLs, challenges or form data that do not belong on a card.
function mcpElicitation(params: any, activeTurn: boolean): Prompt {
  const { serverName, environmentId, _meta: meta, requestedSchema: schema } = params;
  const tool = meta?.codex_approval_kind === 'mcp_tool_call' ? meta.tool_name : undefined;
  const server = typeof serverName === 'string' && serverName.trim();
  const name = typeof tool === 'string' && tool.trim();
  const emptyForm = params.mode === 'form' && schema?.type === 'object' &&
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) &&
    !Object.keys(schema.properties).length && (schema.required === undefined ||
      (Array.isArray(schema.required) && !schema.required.length));
  const lines = [];
  if (server) lines.push(`服务 ${server}`);
  if (name) lines.push(`工具 ${name}`);
  if (environmentId) lines.push(`环境 ${environmentId}`);
  const choices = [];
  if (!activeTurn) lines.push('无法核对当前任务，不能在飞书批准。');
  else if (!server || !name || !emptyForm) lines.push('此请求需要在支持该操作的客户端处理，无法在飞书单次批准。');
  else {
    // Only show argument names. Values may include credentials or private documents.
    const keys = Array.isArray(meta.tool_params_display)
      ? meta.tool_params_display.map((p: any) => p?.name).filter((key: unknown) => typeof key === 'string' && key) : [];
    if (keys.length) lines.push(`参数名 ${keys.join('、')}（值未显示）`);
    choices.push({ label: '允许本次', result: { action: 'accept', content: {}, _meta: null } });
  }
  choices.push({ label: '拒绝', result: { action: 'decline', content: null, _meta: null } });
  return approval(choices.length > 1 ? '允许本次 MCP 工具调用？' : 'MCP 请求待处理', lines.join('\n'), choices);
}

export function codexInput(method: string, params: any, changes?: Change[], activeTurn = false): Prompt | undefined {
  if (method === 'mcpServer/elicitation/request') return mcpElicitation(params, activeTurn);
  if (method === 'item/tool/requestUserInput') {
    return params.questions?.length ? userInput(params.questions, params.isBlocking ?? true) : undefined;
  }

  const lines: string[] = [];
  if (params.reason) lines.push(params.reason);
  if (params.environmentId) lines.push(`环境 ${params.environmentId}`);
  if (params.cwd) lines.push(`工作目录 ${params.cwd}`);
  let title: string;
  let complete: boolean;
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const network = params.networkApprovalContext;
      title = network ? '允许网络访问？' : params.kind === 'writeStdin' ? '允许向终端输入内容？' : '允许执行命令？';
      if (params.command) lines.push(`命令 ${params.command}`);
      if (network?.host) lines.push(`访问 ${network.protocol}://${network.host}`);
      if (params.additionalPermissions) lines.push(...permissionDetails(params.additionalPermissions));
      complete = network ? !!network.host : !!params.command;
      break;
    }
    case 'item/fileChange/requestApproval': {
      title = '允许修改文件？';
      if (params.grantRoot) lines.push(`请求写入目录 ${params.grantRoot}`);
      for (const { path, kind } of changes ?? []) {
        const action = kind.type === 'add' ? '新增' : kind.type === 'delete' ? '删除' : '修改';
        lines.push(`${action} ${path}${kind.move_path ? ' → ' + kind.move_path : ''}`);
      }
      complete = !!changes?.length;
      break;
    }
    case 'item/permissions/requestApproval': {
      const { network, fileSystem } = params.permissions ?? {};
      const permissions = { ...(network && { network }), ...(fileSystem && { fileSystem }) };
      const details = permissionDetails(permissions);
      lines.push(...(details.length ? details : ['未收到具体权限范围。']));
      const choices = [];
      if (details.length) choices.push({ label: '允许本轮', result: { permissions, scope: 'turn' } });
      choices.push({ label: '拒绝', result: { permissions: {}, scope: 'turn' } });
      return approval('允许本轮使用额外权限？', lines.join('\n'), choices);
    }
    default: return undefined;
  }

  // Do not turn a policy amendment or a session-wide grant into a one-off approval.
  const available: unknown[] = params.availableDecisions ?? decisions.map(d => d.result.decision);
  const choices = available.flatMap(decision => {
    const choice = decisions.find(d => d.result.decision === decision);
    return choice && (complete || choice !== accept) ? [choice] : [];
  });
  if (!complete) lines.push('未收到完整操作内容，无法在此批准。');
  else if (!choices.includes(accept)) lines.push('Codex 未提供单次授权选项。');
  return approval(title, lines.join('\n'), choices.length ? choices : [cancel]);
}
