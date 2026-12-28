import type { SessionMeta } from '../../shared/types.ts';

export const isWritableAgent = (agent: string) => agent === 'codex' || agent === 'dsh' || agent === 'antigravity' || agent === 'doubao-work';
// These agents have no generic write controls, but individual sessions can support Feishu text.
export const isHistoryOnlyAgent = (agent: string) => agent === 'claude-code' || agent === 'hermes';
export const isKnownAgent = (agent: string) => isWritableAgent(agent) || isHistoryOnlyAgent(agent);
export const isManagedClaudeSession = (session: Pick<SessionMeta, 'agent' | 'controls'>) =>
  session.agent === 'claude-code' && session.controls?.send === true;
export const isSendableHermesSession = (session: Pick<SessionMeta, 'agent' | 'controls'>) =>
  session.agent === 'hermes' && session.controls?.send === true;
export const isFeishuTextSession = (session: Pick<SessionMeta, 'agent' | 'controls'>) =>
  isManagedClaudeSession(session) || isSendableHermesSession(session);
export const isReadOnlySession = (session: Pick<SessionMeta, 'agent' | 'controls'>) =>
  (isHistoryOnlyAgent(session.agent) && !isFeishuTextSession(session)) || session.controls?.send === false;

export function agentName(agent: string, legacySlugs = false) {
  if (agent === 'claude-code') return 'Claude Code';
  if (agent === 'hermes') return 'Hermes';
  if (agent === 'antigravity') return 'Antigravity';
  if (agent === 'doubao-work') return '豆包工作';
  if (!legacySlugs && agent === 'codex') return 'Codex';
  if (!legacySlugs && agent === 'dsh') return 'DSH';
  return agent;
}
