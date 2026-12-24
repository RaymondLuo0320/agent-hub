// 与 Hub 通讯：REST + WebSocket
export interface Device {
  id: string; name: string; platform: string; adapters: string[];
  lastSeenAt: number; online: boolean;
}
export interface Session {
  id: string; deviceId: string; localId: string; agent: string;
  title: string; cwd: string; status: string; createdVia?: string; originator?: string;
  outcome?: 'success' | 'failure' | 'cancellation' | 'unverifiable';
  controls?: { send: boolean; stop: boolean; model: boolean };
  createdAt: number; updatedAt: number; lastSeq: number;
}
export interface Message {
  sessionId: string; seq: number; kind: string; role: string;
  text: string; time: number;
}
export interface HistoryPage {
  messages: Message[];
  generation: string;
  throughSeq: number;
  hasMore: boolean;
  nextBeforeSeq?: number;
  offline: boolean;
  cached?: boolean;
}

export interface FeishuTopic {
  state: 'disabled' | 'unbound' | 'paused' | 'pending' | 'retrying' | 'syncing' | 'active' | 'needs_attention';
  chatId?: string;
  rootMessageId?: string;
}

const token = () => localStorage.getItem('agenthub_token') ?? 'dev-token';
export const setAccessToken = (value: string) => localStorage.setItem('agenthub_token', value.trim());

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}`, ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let detail = await res.text();
    try {
      const body = JSON.parse(detail);
      if (typeof body?.error === 'string') detail = body.error;
    } catch { /* Keep the plain-text HTTP error. */ }
    throw new Error(`${res.status}: ${detail || res.statusText}`);
  }
  return res.json();
}

export const fetchDevices = () => api<{ devices: Device[] }>('/api/devices').then(r => r.devices);
export async function fetchSessions(signal?: AbortSignal): Promise<Session[]> {
  const limit = 500;
  const sessions = new Map<string, Session>();
  for (let offset = 0; ; offset += limit) {
    const page = await api<{ sessions: Session[] }>(`/api/sessions?offset=${offset}&limit=${limit}`, { signal });
    const count = sessions.size;
    for (const session of page.sessions) sessions.set(session.id, session);
    if (page.sessions.length < limit || sessions.size === count) return [...sessions.values()];
  }
}
export function fetchHistory(id: string, beforeSeq?: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ id });
  if (beforeSeq !== undefined) query.set('before', String(beforeSeq));
  return api<HistoryPage>(`/api/session/messages?${query}`, { signal, cache: 'no-store' });
}
export const sendMessage = (sessionId: string, text: string) =>
  api<{ ok: true; delivery: 'accepted' | 'queued' }>('/api/session/send', { method: 'POST', body: JSON.stringify({ sessionId, text }) });

export const fetchFeishuTopic = (id: string, signal?: AbortSignal) =>
  api<FeishuTopic>(`/api/session/feishu-topic?id=${encodeURIComponent(id)}`, { signal });
export const setFeishuTopic = (id: string, mode: 'active' | 'paused' | 'unbound') =>
  api<FeishuTopic>(`/api/session/feishu-topic?id=${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ mode }) });
export const createPairCode = () => api<{ code: string }>('/api/pair/code', { method: 'POST' });

export type HubEvent =
  | { name: 'device.list'; payload: { devices: Device[] } }
  | { name: 'session.upsert'; payload: { session: Session } }
  | { name: 'session.append'; payload: { sessionId?: string; messages: Message[]; replace?: boolean; throughSeq?: number } }
  | { name: 'session.status'; payload: { sessionId: string; status: string } }
  | { name: 'session.liveState'; payload: { sessionId: string; state: LiveState } }
  | { name: 'session.pruned'; payload: { agent: string; deviceId: string } };

export interface LiveState {
  active: boolean;
  running: boolean;
  pendingInput: string[];
}

export interface ModelInfo {
  id: string;
  name: string;
  reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string };
}
export interface ModelGroup {
  id: string;
  name: string;
  models: ModelInfo[];
}
export interface ModelCatalog {
  default: { provider: string; model: string; reasoningEffort?: string };
  groups: ModelGroup[];
}

let wsInstance: WebSocket | null = null;

export function connectWs(onEvent: (e: HubEvent) => void, onOpen?: () => void, onClose?: () => void): () => void {
  let closed = false;
  let socket: WebSocket;
  let retry: ReturnType<typeof setTimeout>;
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/client?token=${encodeURIComponent(token())}`);
    wsInstance = socket = ws;
    ws.onopen = () => { if (!closed && ws === wsInstance) onOpen?.(); };
    ws.onmessage = ev => {
      if (closed || ws !== wsInstance) return;
      try { onEvent(JSON.parse(ev.data)); } catch { /* ignore malformed frames */ }
    };
    ws.onclose = () => {
      if (ws !== wsInstance) return;
      wsInstance = null;
      if (!closed) {
        onClose?.();
        retry = setTimeout(open, 3000);
      }
    };
  };
  open();
  return () => {
    closed = true;
    clearTimeout(retry);
    if (wsInstance === socket) wsInstance = null;
    socket.close();
  };
}

/** 通过 WS 发送 RPC 命令并等待 ack/error 响应 */
export function wsRpc<T = unknown>(name: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = wsInstance;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return reject(new Error('WebSocket 未连接'));
    }
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const cleanup = () => {
      clearTimeout(timeout);
      socket.removeEventListener('message', onMsg);
      socket.removeEventListener('close', onClose);
    };
    const onClose = () => { cleanup(); reject(new Error('WebSocket 已断开')); };
    const timeout = setTimeout(() => { cleanup(); reject(new Error('请求超时')); }, 30_000);
    const onMsg = (ev: MessageEvent) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.payload?.for !== id) return;
        cleanup();
        if (data.type === 'error' || data.name === 'error') reject(new Error(data.payload.error));
        else resolve(data.payload.result as T);
      } catch { /* ignore malformed frames */ }
    };
    socket.addEventListener('message', onMsg);
    socket.addEventListener('close', onClose);
    try { socket.send(JSON.stringify({ id, type: 'command', name, ts: Date.now(), payload })); }
    catch (err) { cleanup(); reject(err); }
  });
}

export const createSession = (deviceId: string, agent: string, cwd: string, prompt?: string, group?: string) =>
  wsRpc<{ localId: string; sessionId?: string }>('session.create', { deviceId, agent, cwd, prompt, group });
export const selectModel = (sessionId: string, provider: string, model: string, reasoningEffort?: string) =>
  wsRpc('session.selectModel', { sessionId, provider, model, reasoningEffort });
export const fetchModelCatalog = (deviceId: string, agent: string) =>
  wsRpc<{ catalog: ModelCatalog }>('session.modelCatalog', { deviceId, agent }).then(r => r.catalog);
export const cancelSession = (sessionId: string) =>
  wsRpc('session.cancel', { sessionId });
export const subscribeSession = (sessionId: string) =>
  wsRpc('session.subscribe', { sessionId });
export const unsubscribeSession = (sessionId: string) =>
  wsRpc('session.unsubscribe', { sessionId });
