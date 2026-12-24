import { randomUUID } from 'node:crypto';
import type { LiveState } from '../../shared/types.ts';

const pendingKinds = new Set(['approval', 'question', 'other']);
type CatalogEndpoint = 'session/modelCatalog' | 'models/catalog';

class DshHttpError extends Error {
  readonly status: number;

  constructor(endpoint: string, status: number) {
    super(`DSH ${endpoint} HTTP ${status}`);
    this.status = status;
  }
}

interface Connection {
  origin: string;
  cookie: string;
  originFromBridge?: boolean;
}

export function guiOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))) {
    throw new Error('DSH_GUI_URL 必须为本机 loopback origin');
  }
  return url.origin;
}

export class DshHttpClient {
  private origin?: string;
  private token: string;
  private connection?: Promise<Connection>;
  private connecting?: Promise<Connection>;
  private bridgeUrl?: string;
  private renewBridgeCookie = false;
  private bridgeProvidesOrigin = false;
  private catalogEndpoint: CatalogEndpoint = 'session/modelCatalog';

  constructor(baseUrl: string, token = process.env.DSH_LAUNCH_TOKEN ?? '', bridgeUrl = process.env.AGENTHUB_DSH_BRIDGE ?? '') {
    if (baseUrl) this.origin = guiOrigin(baseUrl);
    if (!baseUrl && !bridgeUrl) throw new Error('DSH 只读：未配置本机连接');
    this.token = token;
    if (bridgeUrl) {
      const bridge = new URL(bridgeUrl);
      if (bridge.protocol !== 'http:' || bridge.hostname !== '127.0.0.1' || bridge.pathname !== '/' || bridge.username || bridge.password || bridge.search || bridge.hash) throw new Error('AGENTHUB_DSH_BRIDGE 必须为本机 loopback origin');
      this.bridgeUrl = bridge.origin;
    }
  }

  private async connect(renew: boolean): Promise<Connection> {
    if (this.bridgeUrl) {
      const url = new URL('/connect', this.bridgeUrl);
      if (renew) url.searchParams.set('refresh', '1');
      const res = await fetch(url.href, { signal: AbortSignal.timeout(15_000) });
      const data = await res.json().catch(() => null);
      if (!res.ok || typeof data?.token !== 'string' || !/^dsh-auth-[\w-]+=[\w.-]+$/.test(data.token)) throw new Error('DSH 本机连接插件未提供有效授权');
      const origin = data.origin === undefined ? this.origin : guiOrigin(data.origin);
      if (!origin) throw new Error('DSH 本机连接插件未提供 Web GUI 地址');
      return { origin, cookie: data.token, originFromBridge: data.origin !== undefined };
    }
    if (!this.origin || !this.token.trim()) throw new Error('DSH 只读：需要显式设置 DSH_LAUNCH_TOKEN');
    const origin = this.origin;
    const url = new URL('/connect', origin);
    url.searchParams.set('token', this.token);
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const pair = res.headers.getSetCookie().map(v => v.split(';', 1)[0]).find(v => /^dsh-auth-[\w-]+=[\w.-]+$/.test(v));
    await res.body?.cancel();
    if (res.status !== 302 || !pair) throw new Error('DSH /connect 授权失败');
    return { origin, cookie: pair };
  }

  private credentials(refresh: boolean): Promise<Connection> {
    if (this.connecting) return this.connecting;
    if (refresh || !this.connection) {
      const renew = this.renewBridgeCookie;
      const pending = this.connect(renew).then(connection => {
        this.bridgeProvidesOrigin = connection.originFromBridge === true;
        if (renew) this.renewBridgeCookie = false;
        return connection;
      }).catch(error => {
        if (this.connection === pending) this.connection = undefined;
        throw error;
      }).finally(() => { this.connecting = undefined; });
      this.connection = this.connecting = pending;
    }
    return this.connection;
  }

  private async rpc(endpoint: string, args: unknown, { read = false, beforeSend }: {
    read?: boolean; beforeSend?: () => void;
  } = {}) {
    for (let attempt = 0; ; attempt++) {
      const pending = this.credentials(Boolean(this.bridgeUrl && !read));
      const { origin, cookie } = await pending;
      const rpcId = randomUUID();
      const forget = (unauthorized = false) => {
        if (this.connection !== pending) return;
        this.connection = undefined;
        if (unauthorized && this.bridgeUrl) this.renewBridgeCookie = true;
      };
      beforeSend?.();
      let res: Response;
      try {
        res = await fetch(`${origin}/api/${endpoint}`, {
          method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        forget();
        if (read && attempt === 0) continue;
        throw error;
      }
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 401) {
          forget(true);
          if (read && attempt === 0) continue;
        }
        throw new DshHttpError(endpoint, res.status);
      }
      const data = await res.json();
      if (data?.rpcId !== rpcId || data?.result?.ok !== true) throw new Error(`DSH ${endpoint} 没有有效回执`);
      return data.result.value;
    }
  }

  async prompt(sessionId: string, text: string, beforeSend?: () => void) {
    const value = await this.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] } }, { beforeSend });
    if (value?.accepted !== true) throw new Error('DSH 未确认消息入队');
    return { delivery: 'queued' as const };
  }

  async getState(sessionId: string): Promise<LiveState> {
    const state = await this.rpc('session/state', { request: { sessionId } }, { read: true });
    if (typeof state?.active !== 'boolean' || typeof state.running !== 'boolean' || !Array.isArray(state.pendingInput)) throw new Error('无效 DSH 状态');
    return { active: state.active, running: state.running, pendingInput: state.pendingInput.filter((v: unknown) => typeof v === 'string' && pendingKinds.has(v)) };
  }

  async createSession(cwd: string, agentPreset?: string): Promise<{ sessionId: string }> {
    const value = await this.rpc('session/create', { request: { cwd, ...(agentPreset ? { agentPreset } : {}) } });
    if (typeof value?.sessionId !== 'string' || !value.sessionId.trim()) throw new Error('DSH 未返回会话 id');
    return { sessionId: value.sessionId };
  }

  selectModel(sessionId: string, provider: string, model: string, reasoningEffort?: string) {
    return this.rpc('session/selectModel', { request: { sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } });
  }

  async modelCatalog(checkBridge = false) {
    // Modern bridges report the current origin and reuse their in-memory grant.
    // Avoid repeatedly exchanging credentials with a legacy bridge.
    if (checkBridge && this.bridgeProvidesOrigin) await this.credentials(true);
    const endpoint = this.catalogEndpoint;
    try { return await this.rpc(endpoint, {}, { read: true }); }
    catch (error) {
      if (!(error instanceof DshHttpError) || error.status !== 404) throw error;
      const alternate = endpoint === 'session/modelCatalog' ? 'models/catalog' : 'session/modelCatalog';
      const value = await this.rpc(alternate, {}, { read: true });
      this.catalogEndpoint = alternate;
      return value;
    }
  }
  cancel(sessionId: string) { return this.rpc('session/cancel', { request: { sessionId } }); }
}
