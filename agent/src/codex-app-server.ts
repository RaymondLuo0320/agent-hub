// Codex app-server RPC 客户端（NDJSON over stdio）
// 参考 Orca 的 codex-app-server-connection：spawn codex app-server 进程，
// 每行一个 JSON 对象：请求 {id, method, params}，响应 {id, result|error}，通知 {method, params}
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { codexCommand } from './codex-cli.ts';
import { EventEmitter } from 'node:events';
import { codexSettingValue, type CodexModel } from '../../shared/types.ts';

function validCodexId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

interface PendingRequest {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

function threadConfig(interactive = false) {
  return { thread_unload_delay_secs: 0, ...(interactive && { 'features.default_mode_request_user_input': true }) };
}

export class CodexRpcError extends Error {
  readonly method: string;
  readonly kind: 'activeWriter' | 'threadClosing' | 'notLoaded' | 'rejected';

  constructor(method: string, message: unknown) {
    const kind = typeof message !== 'string' ? 'rejected'
      : /already has an active writer/i.test(message) ? 'activeWriter'
        : /is closing; retry thread\/resume after the thread is closed/i.test(message) ? 'threadClosing'
          : /\bthread not found\b|\bthread (?:is )?not loaded\b/i.test(message) ? 'notLoaded' : 'rejected';
    super(kind === 'activeWriter' ? 'Codex 会话被其他 writer 占用，未投递'
      : kind === 'threadClosing' ? 'Codex 会话仍在释放，请稍后重试，未投递' : 'Codex RPC 拒绝请求');
    this.method = method;
    this.kind = kind;
  }
}

export class CodexAppServerClient extends EventEmitter {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = '';
  private ready = false;

  /** 启动 app-server 进程并完成 initialize 握手。
   *  优先用 `codex app-server proxy` 连接已有 daemon（桌面版共用），
   *  没有 daemon 时 spawn 新的 `codex app-server` 实例。 */
  async start(): Promise<void> {
    if (this.child) return;
    // 默认 spawn 新实例（daemon 被桌面版独占，proxy 不响应新连接）
    const useProxy = process.env.CODEX_USE_DAEMON === '1';
    const { cmd, args } = codexCommand(['app-server', ...(useProxy ? ['proxy'] : [])]);
    console.log(`[codex-app-server] start with ${useProxy ? 'proxy (daemon)' : 'direct spawn'}`);
    this.child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin!.on('error', err => this.failAll(err));
    this.child.stdout!.setEncoding('utf8').on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr!.on('data', () => { /* 忽略日志 */ });
    this.child.on('error', err => this.failAll(err));
    this.child.on('close', () => {
      this.ready = false;
      this.child = null;
      this.emit('disconnected');
      this.failAll(new Error('codex app-server exited'));
    });

    if (useProxy) {
      // The managed daemon has already initialized its shared protocol.
      this.notify('initialized');
      this.ready = true;
    } else {
      await this.request('initialize', {
        clientInfo: { name: 'agenthub', title: 'AgentHub', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      }, 15000);
      this.notify('initialized');
      this.ready = true;
    }
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: any) {
    // 响应：{id, result} 或 {id, error}
    if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new CodexRpcError(p.method, msg.error.message));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // Server requests have their own ID space, even when an outgoing RPC has the same id.
    if (msg.method && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
      this.emit('serverRequest', msg);
      return;
    }
    // RPC notifications named "error" are turn-scoped. EventEmitter reserves
    // that name and throws without a listener, disconnecting every session.
    if (msg.method === 'error') {
      const handled = this.emit('codex/error', msg.params);
      if (!handled) console.warn(msg.params?.error?.codexErrorInfo === 'usageLimitExceeded'
        ? '[codex-app-server] usage limit reached' : '[codex-app-server] turn error');
      return;
    }
    if (msg.method) this.emit(msg.method, msg.params);
  }

  private sendLine(payload: Record<string, unknown>) {
    if (!this.child?.stdin?.writable) throw new Error('app-server not running');
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  notify(method: string, params?: Record<string, unknown>) {
    this.sendLine(params === undefined ? { method } : { method, params });
  }

  respond(id: string | number, result: unknown) {
    this.sendLine({ id, result });
  }

  request<T = any>(method: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendLine({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  private failAll(err: Error) {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.ready = false;
    // On Windows the npm launcher can exit without its child. Deliver EOF to
    // the actual stdio server first, so it can release its threads and exit.
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.stdin?.end();
    });
  }

  get isReady() { return this.ready; }

  // ---- 高层 API ----

  /** 创建新会话，返回确定的 threadId（不需要猜）。
   *  响应结构：{ thread: { id, cwd, ... } } */
  async threadStart(cwd: string, opts: { model?: string; approvalPolicy?: string; sandbox?: string; interactive?: boolean } = {}): Promise<{ id: string; cwd: string }> {
    const { interactive, ...options } = opts;
    const result = await this.request('thread/start', {
      cwd,
      threadSource: 'user',
      config: threadConfig(interactive),
      ...options,
    }, 30000);
    // result.thread 包含完整 Thread 对象，id 在 thread.id
    const thread = result?.thread;
    if (!validCodexId(thread?.id)) throw new Error('Codex 未返回有效 thread id');
    return { id: thread.id, cwd: thread.cwd ?? cwd };
  }

  async models(): Promise<CodexModel[]> {
    const { data } = await this.request('model/list', { includeHidden: false, limit: 100 }, 10000);
    if (!Array.isArray(data)) throw new Error('Codex 未返回模型目录');
    return data.flatMap(entry => {
      if (!codexSettingValue(entry?.model) || entry.hidden ||
          !Array.isArray(entry.supportedReasoningEfforts)) return [];
      const efforts = entry.supportedReasoningEfforts.map((item: any) => item?.reasoningEffort).filter(codexSettingValue);
      if (!efforts.includes(entry.defaultReasoningEffort)) return [];
      return [{ model: entry.model, efforts, defaultEffort: entry.defaultReasoningEffort }];
    });
  }

  /** 向会话发送用户消息，开始一个 turn */
  async turnStart(threadId: string, text: string, opts: { model?: string; effort?: string; approvalPolicy?: string } = {}): Promise<string> {
    const result = await this.request('turn/start', {
      threadId,
      input: [{ type: 'text', text }],
      ...opts,
    }, 30000);
    if (!validCodexId(result?.turn?.id)) throw new Error('Codex 未返回有效 turn id');
    return result.turn.id;
  }

  /** Queue on the original thread. A missing receipt must never trigger a second submission. */
  async queueMessage(threadId: string, text: string): Promise<void> {
    const clientUserMessageId = randomUUID();
    const result = await this.request('thread/queue/add', {
      threadId, input: [{ type: 'text', text }], clientUserMessageId,
    }, 15000);
    const queued = result?.queuedSubmission;
    if (!validCodexId(queued?.id) || queued.clientUserMessageId !== clientUserMessageId) {
      throw new Error('Codex 排队回执不匹配，请先核对原会话，避免重复发送');
    }
  }

  /** 取消正在进行的 turn */
  async turnInterrupt(threadId: string, turnId: string): Promise<unknown> {
    return this.request('turn/interrupt', { threadId, turnId }, 15000);
  }

  /** 恢复已有会话。已有 writer 时返回明确错误。 */
  async threadResume(threadId: string, cwd: string, interactive = false): Promise<unknown> {
    const result = await this.request('thread/resume', {
      threadId, cwd, excludeTurns: true, config: threadConfig(interactive),
    }, 15000);
    if (result?.thread?.id !== threadId) throw new Error('Codex 恢复回执与请求不匹配');
    return result;
  }

  async threadUnsubscribe(threadId: string): Promise<void> {
    const result = await this.request('thread/unsubscribe', { threadId }, 15000);
    if (!['unsubscribed', 'notLoaded', 'notSubscribed'].includes(result?.status)) {
      throw new Error('Codex 未返回有效退订回执');
    }
  }

  /** 列出会话 */
  async threadList(): Promise<unknown> {
    return this.request('thread/list', {}, 15000);
  }
}

/** 全局单例（每个 Node 进程一个 app-server 连接） */
let client: CodexAppServerClient | undefined;
let starting: Promise<void> | undefined;
export async function getCodexAppServer(): Promise<CodexAppServerClient> {
  if (!client) {
    const instance = new CodexAppServerClient();
    instance.once('disconnected', () => { if (client === instance) client = undefined; });
    client = instance;
  }
  if (!client.isReady) {
    const instance = client;
    starting ??= instance.start().catch(async err => {
      await instance.close(); client = undefined; throw err;
    }).finally(() => { starting = undefined; });
    await starting;
  }
  if (!client?.isReady) throw new Error('Codex app-server 已断开');
  return client;
}
