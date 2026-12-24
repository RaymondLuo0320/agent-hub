import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { SessionMeta } from '../../shared/types.ts';
import { parseAntigravityLocalId } from './antigravity-adapter.ts';

export interface BridgeSendResult {
  requestId: string;
  state: 'accepted' | 'command_exited' | 'not_started' | 'error' | 'unknown';
  error?: string;
}

interface PendingDelivery {
  resolve: (result: BridgeSendResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function sanitizeUserSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'user';
}

export function antigravityBridgeEndpoint(configDir?: string, env = process.env): string {
  const configured = env.AGENTHUB_ANTIGRAVITY_BRIDGE_PIPE?.trim();
  if (configured) return configured;
  if (process.platform === 'win32') {
    const user = sanitizeUserSegment(os.userInfo().username || env.USERNAME || 'user');
    return `\\\\.\\pipe\\agenthub-antigravity-bridge-${user}`;
  }
  const base = configDir || env.AGENTHUB_NODE_CONFIG_DIR || path.join(os.homedir(), '.agenthub');
  return path.join(base, 'antigravity-bridge.sock');
}

export function antigravitySidecarConfigPath(home = os.homedir()): string {
  return path.join(home, '.gemini', 'config', 'sidecars', 'agenthub-bridge', 'sidecar.json');
}

/**
 * Local IPC server hosted by AgentHub Node for the Antigravity App Sidecar bridge.
 * Both sides run under the same OS account on loopback IPC (Windows Named Pipe or
 * mode-0600 Unix domain socket). Hub tokens are never shared with the Sidecar.
 */
export class AntigravityBridgeServer {
  private endpoint: string;
  private onAvailabilityChange?: (online: boolean) => void;
  private server?: net.Server;
  private client?: net.Socket;
  private clientReady = false;
  private pending = new Map<string, PendingDelivery>();
  private queues = new Map<string, Promise<void>>();
  private buffer = '';

  constructor(endpoint: string, onAvailabilityChange?: (online: boolean) => void) {
    this.endpoint = endpoint;
    this.onAvailabilityChange = onAvailabilityChange;
  }

  get address(): string { return this.endpoint; }
  get connected(): boolean { return Boolean(this.client && !this.client.destroyed && this.clientReady); }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(this.endpoint), { recursive: true, mode: 0o700 });
      try { fs.unlinkSync(this.endpoint); } catch { /* ignore */ }
    }
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => this.attach(socket));
      this.server = server;
      const onError = (err: Error) => {
        if (this.server === server) this.server = undefined;
        reject(err);
      };
      server.once('error', onError);
      server.listen(this.endpoint, () => {
        server.off('error', onError);
        if (process.platform !== 'win32') {
          try { fs.chmodSync(this.endpoint, 0o600); } catch { /* ignore */ }
        }
        server.on('error', err => console.warn(`[antigravity-bridge] IPC error: ${err.message}`));
        resolve();
      });
    });
  }

  private attach(socket: net.Socket) {
    const previous = this.client;
    if (previous && previous !== socket) {
      this.failPending('Antigravity Sidecar 连接已切换');
      try { previous.destroy(); } catch { /* ignore */ }
    }
    this.client = socket;
    this.clientReady = false;
    this.buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => this.onData(socket, chunk));
    socket.on('close', () => {
      if (this.client !== socket) return;
      const wasReady = this.clientReady;
      this.client = undefined;
      this.clientReady = false;
      this.buffer = '';
      this.failPending('Antigravity App Sidecar 连接已断开，投递结果未确认，请先在原会话核对');
      if (wasReady) this.onAvailabilityChange?.(false);
    });
    socket.on('error', () => { /* close handler cleans up */ });
  }

  private onData(socket: net.Socket, chunk: string) {
    if (this.client !== socket) return;
    this.buffer += chunk;
    if (this.buffer.length > 1024 * 1024) {
      socket.destroy();
      return;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.op === 'hello') {
        const ready = Boolean(msg.agentapiAvailable);
        const changed = ready !== this.clientReady;
        this.clientReady = ready;
        if (changed) this.onAvailabilityChange?.(ready);
      } else if (msg?.op === 'result' && typeof msg.requestId === 'string') {
        const req = this.pending.get(msg.requestId);
        if (!req) continue;
        this.pending.delete(msg.requestId);
        clearTimeout(req.timer);
        req.resolve({
          requestId: msg.requestId,
          state: msg.state ?? 'unknown',
          error: typeof msg.error === 'string' ? msg.error : undefined,
        });
      }
    }
  }

  private failPending(message: string) {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(message));
      this.pending.delete(id);
    }
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(fn);
    const tail = result.then(() => {}, () => {});
    this.queues.set(id, tail);
    void tail.then(() => { if (this.queues.get(id) === tail) this.queues.delete(id); });
    return result;
  }

  send(session: Pick<SessionMeta, 'localId'>, requestId: string, text: string, beforeSend?: () => void): Promise<void> {
    const parsed = parseAntigravityLocalId(session.localId);
    if (!parsed || parsed.source !== 'app') {
      return Promise.reject(new Error('仅 Antigravity 桌面端 App 会话支持定向投递'));
    }
    const { nativeId } = parsed;
    return this.serial(nativeId, async () => {
      if (!this.connected || !this.client) {
        throw new Error('Antigravity App Sidecar 投递桥未在线，请在桌面端 Automations 启用 Agent Hub Bridge');
      }
      beforeSend?.();
      const socket = this.client;
      const frame = `${JSON.stringify({ op: 'send', requestId, conversationId: nativeId, text })}\n`;
      const result = await new Promise<BridgeSendResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error('Antigravity 投递回执超时，结果未确认，请先在桌面端原会话核对，切勿直接重发'));
        }, 20_000);
        this.pending.set(requestId, { resolve, reject, timer });
        socket.write(frame, err => {
          if (err) {
            this.pending.delete(requestId);
            clearTimeout(timer);
            reject(new Error('无法写入 Antigravity 本机投递桥'));
          }
        });
      });
      if (result.state === 'accepted') return;
      if (result.state === 'not_started') {
        throw new Error(result.error || 'Sidecar 未找到 agentapi，消息未投递');
      }
      throw new Error('Antigravity 投递结果未确认，请先在桌面端原会话核对，切勿直接重发');
    });
  }

  close() {
    this.failPending('AgentHub Node 已关闭');
    try { this.client?.destroy(); } catch { /* ignore */ }
    this.client = undefined;
    this.clientReady = false;
    try { this.server?.close(); } catch { /* ignore */ }
    this.server = undefined;
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(this.endpoint); } catch { /* ignore */ }
    }
  }
}
