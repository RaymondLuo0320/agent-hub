import { randomUUID } from 'node:crypto';
import type { LiveState, SessionControls } from '../../shared/types.ts';
import { guiOrigin } from './dsh-http.ts';

type Activity = { running: boolean; fileVersion: number };
type ChildRoute = { kind: 'child'; parentSessionId?: string; continuable: boolean; activity?: Activity };
type SessionRoute = { kind: 'main'; activity?: Activity } | ChildRoute;

type ApiMethod = 'session.list' | 'session.prompt' | 'session.cancel' | 'session.create' | 'session.selectModel'
  | 'subagent.list' | 'subagent.prompt' | 'subagent.interrupt' | 'llm.models';

export class DshApiProxyClient {
  private origin: string;
  private sessions = new Map<string, SessionRoute>();
  private created = new Set<string>();
  private parentRequests = new Map<string, object>();
  available = false;

  constructor(baseUrl: string) { this.origin = guiOrigin(baseUrl); }

  private async rpc(method: ApiMethod, payload: object, beforeSend?: () => void) {
    const rpcId = randomUUID();
    beforeSend?.();
    const res = await fetch(`${this.origin}/api/${method}`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`DSH ${method} HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data?.type !== 'server-response' || data.rpcId !== rpcId || data.result?.ok !== true) {
      throw new Error(`DSH ${method} 没有有效回执`);
    }
    return data.result.value;
  }

  async refresh(fileVersion = 0, publish = () => {}) {
    const alreadyCreated = new Set(this.created);
    const next = new Map<string, SessionRoute>();
    const parents = new Map<string, Map<string, ChildRoute>>();
    try {
      const { items } = await this.rpc('session.list', {});
      if (!Array.isArray(items)) throw new Error('DSH session.list 未返回会话列表');
      for (const row of items) {
        const id = row?.sessionId;
        if (typeof id !== 'string' || !id) continue;
        if (row.origin === 'subagent') {
          const parentSessionId = typeof row.parentSessionId === 'string' && row.parentSessionId ? row.parentSessionId : undefined;
          const previous = this.sessions.get(id);
          const child: ChildRoute = previous?.kind === 'child' && previous.parentSessionId === parentSessionId
            ? previous : { kind: 'child', parentSessionId, continuable: false };
          next.set(id, child);
          if (parentSessionId) {
            let children = parents.get(parentSessionId);
            if (!children) parents.set(parentSessionId, children = new Map());
            children.set(id, child);
          }
        } else {
          next.set(id, { kind: 'main', activity: typeof row.running === 'boolean' ? { running: row.running, fileVersion } : undefined });
        }
      }
      this.sessions = next;
      this.available = true;
    } catch {
      this.sessions.clear();
      this.parentRequests.clear();
      this.available = false;
    }
    // Only a read that started after the create ack can supersede its temporary route.
    for (const id of alreadyCreated) this.created.delete(id);
    publish();
    if (!this.available) return;
    for (const [parentSessionId, children] of parents) void this.refreshParent(parentSessionId, children, fileVersion, publish);
  }

  private async refreshParent(parentSessionId: string, children: Map<string, ChildRoute>, fileVersion: number, publish: () => void) {
    if (this.parentRequests.has(parentSessionId)) return;
    const request = {};
    this.parentRequests.set(parentSessionId, request);
    const entries = new Map<string, { continuable: boolean; activity?: Activity }>();
    try {
      const result = await this.rpc('subagent.list', { parentSessionId });
      if (result?.parentAvailable === true && Array.isArray(result.entries)) {
        for (const entry of result.entries) {
          if (entry?.kind !== 'child' || !children.has(entry.id)) continue;
          const activity = entry.activity === 'running' || entry.activity === 'inactive'
            ? { running: entry.activity === 'running', fileVersion } : undefined;
          entries.set(entry.id, { continuable: entry.mode === 'continuable', activity });
        }
      }
    } catch { /* Failed ownership lookup leaves only this parent's children read-only. */ }
    if (this.parentRequests.get(parentSessionId) !== request) return;
    this.parentRequests.delete(parentSessionId);
    for (const [id, child] of children) {
      // Unchanged routes retain their identity across list reads; old ownership cannot be restored.
      if (this.sessions.get(id) !== child) continue;
      const entry = entries.get(id);
      child.continuable = entry?.continuable ?? false;
      child.activity = entry?.activity;
    }
    publish();
  }

  private route(sessionId: string): SessionRoute | undefined {
    // A just-created session can receive a prompt before it appears in the list or on disk.
    return this.sessions.get(sessionId) ?? (this.created.has(sessionId) ? { kind: 'main' } : undefined);
  }

  controls(sessionId: string): SessionControls {
    const route = this.route(sessionId);
    const main = route?.kind === 'main';
    const writable = main || (route?.kind === 'child' && route.continuable && !!route.parentSessionId);
    return { send: writable, stop: writable, model: main };
  }

  activity(sessionId: string) { return this.route(sessionId)?.activity; }

  async getState(sessionId: string, projectedRunning?: boolean): Promise<LiveState> {
    const activity = this.activity(sessionId);
    if (!activity) throw new Error('DSH 会话实时状态不可用');
    const running = projectedRunning ?? activity.running;
    return { active: running, running, pendingInput: [] };
  }

  private writableRoute(sessionId: string) {
    const route = this.route(sessionId);
    if (route?.kind === 'main') return { kind: 'main' as const, sessionId };
    if (route?.kind === 'child' && route.continuable && route.parentSessionId) {
      return { kind: 'child' as const, parentSessionId: route.parentSessionId, childSessionId: sessionId, mode: 'continuable' as const };
    }
    throw new Error('DSH 会话当前只读');
  }

  async prompt(sessionId: string, text: string, beforeSend?: () => void) {
    const { kind, ...target } = this.writableRoute(sessionId);
    const content = [{ type: 'text', text }];
    if (kind === 'child') {
      const value = await this.rpc('subagent.prompt', { ...target, content }, beforeSend);
      if (typeof value?.messageId !== 'string' || !value.messageId.trim()) throw new Error('DSH 未确认子会话消息');
      return { delivery: 'accepted' as const };
    }
    const value = await this.rpc('session.prompt', { ...target, mode: 'queue', content }, beforeSend);
    if (value?.accepted !== true) throw new Error('DSH 未确认消息入队');
    return { delivery: 'queued' as const };
  }

  async cancel(sessionId: string) {
    const { kind, ...target } = this.writableRoute(sessionId);
    const value = await this.rpc(kind === 'child' ? 'subagent.interrupt' : 'session.cancel', target);
    if (value?.accepted !== true) throw new Error('DSH 未确认中断');
  }

  async createSession(cwd: string, agentPreset?: string): Promise<{ sessionId: string }> {
    const value = await this.rpc('session.create', { cwd, ...(agentPreset ? { agentPreset } : {}) });
    if (typeof value?.sessionId !== 'string' || !value.sessionId.trim()) throw new Error('DSH 未返回会话 id');
    this.created.add(value.sessionId);
    return { sessionId: value.sessionId };
  }

  async selectModel(sessionId: string, provider: string, model: string, reasoningEffort?: string) {
    if (this.route(sessionId)?.kind !== 'main') throw new Error('DSH 会话不支持切换模型');
    const value = await this.rpc('session.selectModel', { sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) });
    if (!value?.selected) throw new Error('DSH 未确认模型选择');
  }

  async modelCatalog() {
    const value = await this.rpc('llm.models', {});
    if (!Array.isArray(value?.groups) || !Array.isArray(value.failures)) throw new Error('DSH 未返回模型目录');
    return { default: { provider: '', model: '' }, groups: value.groups, failures: value.failures };
  }
}
