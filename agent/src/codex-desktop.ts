import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 8 * 1024 * 1024;

/** Official Codex Desktop app-tools bridge. It owns the thread's writer. */
export class CodexDesktopClient {
  private socket?: net.Socket;
  private connecting?: Promise<void>;
  private buffer = Buffer.alloc(0);
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  private pipePath: string;
  constructor(pipePath: string) { this.pipePath = pipePath; }

  private async connect() {
    if (this.socket && !this.socket.destroyed) return;
    this.connecting ??= new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.pipePath);
      this.socket = socket;
      this.buffer = Buffer.alloc(0);
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.on('data', chunk => this.onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
      socket.on('close', () => {
        if (this.socket === socket) this.socket = undefined;
        for (const request of this.pending.values()) {
          clearTimeout(request.timer);
          request.reject(new Error('Codex 桌面端连接已断开'));
        }
        this.pending.clear();
      });
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > MAX_FRAME) { this.socket?.destroy(); this.buffer = Buffer.alloc(0); return; }
      if (this.buffer.length < length + 4) return;
      let message: any;
      try { message = JSON.parse(this.buffer.subarray(4, length + 4).toString('utf8')); }
      catch { this.socket?.destroy(); this.buffer = Buffer.alloc(0); return; }
      this.buffer = this.buffer.subarray(length + 4);
      const request = this.pending.get(message.id);
      if (!request) continue;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(typeof message.error.message === 'string' ? message.error.message.slice(0, 400) : 'Codex 桌面端拒绝请求'));
      else request.resolve(message.result);
    }
  }

  async request(method: string, params: unknown, timeoutMs = 20000, beforeSend?: () => void): Promise<any> {
    await this.connect();
    beforeSend?.();
    const id = ++this.nextId;
    const body = Buffer.from(JSON.stringify({ id, jsonrpc: '2.0', method, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Codex 桌面端请求超时')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(Buffer.concat([header, body]));
    });
  }

  private call(threadId: string, tool: string, args: Record<string, unknown>, timeoutMs: number, beforeSend?: () => void) {
    return this.request('tools/call', {
      arguments: { threadId, ...args },
      callerSource: 'codex', callId: `agenthub-${randomUUID()}`,
      namespace: 'codex_app', threadId, tool, turnId: `agenthub-${randomUUID()}`,
    }, timeoutMs, beforeSend);
  }

  async threadStatus(threadId: string): Promise<'idle' | 'running' | 'waiting_input' | undefined> {
    try {
      const result = await this.call(threadId, 'read_thread', { includeTurns: false }, 5000);
      if (result?.success !== true) return;
      const item = result.contentItems?.find((entry: any) => entry.type === 'inputText');
      const thread = JSON.parse(item.text).thread;
      if (thread?.id !== threadId || thread.hostId !== 'local') return;
      if (thread.status?.type === 'idle') return 'idle';
      if (thread.status?.type !== 'active') return;
      const flags = thread.status.activeFlags;
      return Array.isArray(flags) && (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput'))
        ? 'waiting_input' : 'running';
    } catch {
      // No prompt was sent. A missing or unreadable status doesn't establish a handoff.
      return;
    }
  }

  async hasLoadedThread(threadId: string): Promise<boolean> {
    return (await this.threadStatus(threadId)) !== undefined;
  }

  async sendMessage(threadId: string, text: string, beforeSend?: () => void): Promise<void> {
    const result = await this.call(threadId, 'send_message_to_thread', { prompt: text }, 30000, beforeSend);
    if (result?.success !== true) {
      const detail = result?.contentItems?.find((item: any) => item.type === 'inputText')?.text;
      throw new Error(typeof detail === 'string' ? detail.slice(0, 400) : 'Codex 桌面端未接受消息');
    }
  }

  close() { this.socket?.destroy(); this.socket = undefined; }
}

// launchd is outside Desktop's trusted process tree. A live app-tools
// socket is not permission to use it. Keep explicit transports authoritative.
export function useMacDesktopQueue(platform = process.platform, env = process.env): boolean {
  return platform === 'darwin' && !env.CODEX_APP_TOOLS_PIPE_PATH && env.CODEX_USE_DAEMON !== '1';
}

export function codexDesktopPipePath(): string | undefined {
  const configured = process.env.CODEX_APP_TOOLS_PIPE_PATH;
  if (configured) {
    if (process.platform === 'win32') return /^\\\\\.\\pipe\\[^\\]+$/i.test(configured) ? configured : undefined;
    try { return path.isAbsolute(configured) && fs.statSync(configured).isSocket() ? configured : undefined; }
    catch { return undefined; }
  }
  if (process.platform !== 'win32') return undefined;
  try {
    const pipes = fs.readdirSync('\\\\.\\pipe\\').filter(name => /^codex-app-tools-[0-9a-f-]+$/i.test(name));
    return pipes.length === 1 ? `\\\\.\\pipe\\${pipes[0]}` : undefined;
  } catch { return undefined; }
}

let client: CodexDesktopClient | undefined;
let clientPipe: string | undefined;
export function getCodexDesktopClient(pipe = codexDesktopPipePath()): CodexDesktopClient {
  if (!pipe) throw new Error('未发现 Codex 桌面端本机连接');
  if (!client || pipe !== clientPipe) {
    client?.close();
    client = new CodexDesktopClient(pipe);
    clientPipe = pipe;
  }
  return client;
}
