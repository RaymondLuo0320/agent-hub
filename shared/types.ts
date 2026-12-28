// AgentHub 共享类型（server / agent / web / connector 通用）

export type SessionStatus = 'running' | 'idle' | 'waiting_input' | 'done' | 'error';

// Raised only when resume was refused before sending any turn.
export class OrcaWriterBusyError extends Error {
  static code = 'orca_writer_busy';
  constructor() {
    super('这是 Orca 会话，仍在其他应用中打开。本次消息未投递，请在 Orca 原会话继续，或等释放后重试。');
  }
}

/** turn 的结果（与 phase 分离，参考 Orca 的 state/outcome 分离） */
export type TurnOutcome = 'success' | 'failure' | 'cancellation' | 'unverifiable';
export interface SessionTurnResult { seq: number; startSeq: number; outcome: TurnOutcome }
export type CodexTurnSettings = { model: string; effort: string };
export type CodexModel = { model: string; efforts: string[]; defaultEffort: string };
export const codexSettingValue = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.test(value);

export class CodexSettingsRejected extends Error {
  static readonly code = 'codexSettingsRejected';
}

export class CodexHandoffRejected extends Error {
  static readonly code = 'codexHandoffRejected';
}

export class DoubaoDeliveryError extends Error {
  static readonly code = 'doubaoDelivery';
}

export interface SessionControls { send: boolean; stop: boolean; model: boolean; create?: boolean; codexHandoff?: boolean }

/** A live prompt, separate from public transcript rows. The provider RPC id stays on the Node. */
export interface SessionInput {
  id: string;
  kind: 'question' | 'approval';
  blocking: boolean;
  questions: {
    title: string;
    text: string;
    options: { label: string; description?: string }[];
    allowText?: boolean;
  }[];
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string; // win32 | linux | darwin
  adapters: string[]; // ["dsh"]
  lastSeenAt: number;
  online?: boolean;
}

export interface SessionMeta {
  id: string; // "<deviceId>:<localId>"
  deviceId: string;
  localId: string;
  agent: string; // "dsh" | "codex"
  title: string;
  cwd: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  originator?: string; // Codex: "Codex Desktop" | "codex_exec" | "codex_work_desktop"
  createdVia?: string; // 通过 AgentHub 创建时选择的目标分组（如 "codex" | "codex-cli"）
  outcome?: TurnOutcome; // turn 结果（与 status 分离）
  controls?: SessionControls;
}

export interface SessionMessage {
  sessionId: string;
  seq: number;
  kind: string; // user | assistant | tool | status | ...
  role: string;
  text: string;
  data?: unknown; // 原始事件
  time: number;
}

// Hidden rows disappear without changing the sequence of any public rows.
export function publicMessage({ sessionId, seq, kind, role, text, time }: SessionMessage): SessionMessage | null {
  const envelope = { sessionId, seq, time };
  if (text === '（私有事件已隐藏）') return null;
  if (kind === 'tool' && role === 'tool') {
    if (!['工具调用', '工具已返回'].includes(text)) return null;
    return { ...envelope, kind, role, text };
  }
  if (kind === 'status' && role === 'system' && !/<\/?[\w-]+/.test(text) && !/PRIVATE/i.test(text)) return { ...envelope, kind, role, text };
  const dialogue = (role === 'user' || role === 'assistant') && kind === role;
  const privateMarker = /^\s*(?:💭|📥|#\s*(?:AGENTS\.md|Task and user intent)\b)|<\/?(?:system[-_]reminder|environment_context|developer_instructions|instructions|skill|skills_instructions|subagent_notification|system_instruction|turn_aborted|permission_instructions|collaboration_mode|local-command-caveat|local-command-stdout|think|reasoning|send_user_message_question_reply)\b/i;
  if (dialogue && !privateMarker.test(text)) return { ...envelope, kind, role, text };
  return null;
}

export interface HistoryReadOptions {
  beforeSeq?: number;
  fromSeq?: number;
  limit?: number;
}

export interface HistoryPage {
  messages: SessionMessage[];
  generation: string;
  throughSeq: number;
  hasMore: boolean;
  nextBeforeSeq?: number;
}

export interface Envelope<T = unknown> {
  id: string;
  type: 'event' | 'command' | 'ack' | 'error';
  name: string;
  ts: number;
  payload: T;
}

export interface HelloPayload {
  device: Omit<DeviceInfo, 'lastSeenAt'>;
  history: true;
  feishuChunks?: true;
  hermesCreate?: true;
  peers?: PeerBinding[];
  peerIp?: string;
}

export interface PeerBinding {
  peerId: string;
  ownerId?: string;
  pages?: boolean;
  perCase?: boolean;
  agent: 'claude-code' | 'codex';
  session: string;
  project?: string;
  service?: string;
  addresses?: string[];
  description?: string;
  environment?: string;
  role?: string;
  alias?: string;
}

// One address for the directory, mailbox and wire. A qualified address is already complete.
export function peerAddress(peerId: string, ownerId?: string) {
  const split = peerId.indexOf('/');
  if (split > 0) return { peerId, ownerId: peerId.slice(0, split) };
  return ownerId ? { peerId: `${ownerId}/${peerId}`, ownerId } : { peerId };
}

export interface NodeHermesCreatePayload {
  deviceId: string;
  agent: 'hermes';
  source: 'feishu';
  cwd: string;
  localId: string;
}

export interface NodeHermesCreateResult {
  localId: string;
  agent: 'hermes';
  cwd: string;
  generation: string;
}

export interface SessionUpsertPayload {
  session: SessionMeta;
  generation: string;
  baseline: boolean;
}

export interface SessionAppendPayload {
  sessionId: string; // Global ID sent to Web subscribers.
  messages: SessionMessage[];
  replace: boolean;
  throughSeq?: number; // May advance even when no dialogue was emitted.
}

export interface NodeSessionAppendPayload {
  sessionId: string; // Agent-local ID.
  agent: string;
  generation: string;
  messages: SessionMessage[];
  lastSeq: number;
  replace?: false;
  results?: SessionTurnResult[];
}

/** Synthetic completions are not history records and must not advance a history cursor. */
interface NodeSyntheticFinishedPayload {
  sessionId: string;
  generation: string;
  outcome: 'success' | 'failure' | 'unverifiable';
  startSeq: number;
  seq: number;
}

export interface NodeClaudeFinishedPayload extends NodeSyntheticFinishedPayload {
  agent: 'claude-code';
}

export interface NodeHermesFinishedPayload extends NodeSyntheticFinishedPayload {
  agent: 'hermes';
  exportId?: string;
}

export interface SessionSendPayload {
  sessionId: string;
  text: string;
  source?: string; // web | feishu | wechat
}

export interface SessionReadPayload extends HistoryReadOptions {
  sessionId: string;
}

export interface SessionStatusPayload {
  sessionId: string;
  status: SessionStatus;
}

export function envelope<T>(name: string, payload: T, type: Envelope['type'] = 'event'): Envelope<T> {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    type,
    name,
    ts: Date.now(),
    payload,
  };
}

// ---- 扩展：实时状态 / 新建会话 / 模型配置 ----

export interface LiveState {
  active: boolean;
  running: boolean;
  pendingInput: string[];
}

export interface SessionLiveStatePayload {
  sessionId: string; // local id（Node 侧）或全局 id（Hub 侧）
  state: LiveState;
}

export interface SessionCreatePayload {
  agent: string;   // dsh | codex
  cwd: string;
  agentPreset?: string;
}

export interface SessionCreateResultPayload {
  agent: string;
  cwd: string;
  localId: string;
  sessionId: string; // 全局 id
}

export interface SessionSelectModelPayload {
  sessionId: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ModelCatalogPayload {
  catalog: unknown; // DSH modelCatalog 原始结构
}
