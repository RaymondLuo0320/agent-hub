import { setTimeout as delay } from 'node:timers/promises';
import { CodexHandoffRejected, CodexSettingsRejected, type CodexTurnSettings, OrcaWriterBusyError, type SessionMeta } from '../../shared/types.ts';
import { CodexRpcError, type CodexAppServerClient } from './codex-app-server.ts';
import { useMacDesktopQueue, type CodexDesktopClient } from './codex-desktop.ts';
import { CodexPrompts } from './codex-prompts.ts';
import { codexWriterStatus } from './codex-writer-status.ts';

type Session = Pick<SessionMeta, 'localId' | 'cwd' | 'originator'>;
type Desktop = Pick<CodexDesktopClient, 'sendMessage' | 'hasLoadedThread'>;
type Submission = {
  observedId?: string;
  early: Set<string>;
};
type Writer = {
  client: CodexAppServerClient;
  fresh: boolean;
  active: Set<string>;
  pending?: Submission;
  uncertain?: Submission;
  releaseOnIdle?: boolean;
  releaseQueued?: boolean;
};

export class CodexWriters {
  readonly prompts = new CodexPrompts();
  private writers = new Map<string, Writer>();
  private queue = new Map<string, Promise<void>>();
  private watched = new WeakSet<CodexAppServerClient>();
  private getClient: () => Promise<CodexAppServerClient>;
  private getDesktop: () => Desktop | undefined;
  private writerStatus: typeof codexWriterStatus;
  readonly workEnabled: boolean;

  constructor(
    getClient: () => Promise<CodexAppServerClient>,
    getDesktop: () => Desktop | undefined,
    writerStatus = codexWriterStatus,
    workEnabled = process.env.AGENTHUB_CODEX_WORK_WRITE === '1',
  ) {
    this.getClient = getClient;
    this.getDesktop = getDesktop;
    this.writerStatus = writerStatus;
    this.workEnabled = workEnabled;
  }

  private serial<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.queue.get(threadId) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => {}, () => {});
    this.queue.set(threadId, tail);
    void tail.then(() => { if (this.queue.get(threadId) === tail) this.queue.delete(threadId); });
    return result;
  }

  private async client() {
    const client = await this.getClient();
    if (this.watched.has(client)) return client;
    this.watched.add(client);
    this.prompts.attach(client, (id, turnId) => {
      const writer = this.writers.get(id);
      return writer?.client === client &&
        (!turnId || writer.active.has(turnId) || writer.pending?.observedId === turnId);
    });
    client.on('turn/started', ({ threadId, turn }: { threadId?: string; turn?: { id?: string } } = {}) => {
      if (!threadId || !turn?.id) return;
      const writer = this.writers.get(threadId);
      if (!writer || writer.client !== client || writer.active.has(turn.id)) return;
      if (writer.pending) writer.pending.observedId ??= turn.id;
      else if (writer.uncertain) this.confirmTurn(threadId, writer, writer.uncertain, turn.id);
    });
    client.on('turn/completed', ({ threadId, turn }: { threadId?: string; turn?: { id?: string; status?: string } } = {}) => {
      if (!threadId || !turn?.id || !['completed', 'interrupted', 'failed'].includes(turn.status ?? '')) return;
      const writer = this.writers.get(threadId);
      if (!writer || writer.client !== client) return;
      // A second submission can return the ID of an already running turn.
      writer.pending?.early.add(turn.id);
      writer.uncertain?.early.add(turn.id);
      if (writer.active.delete(turn.id)) {
        writer.releaseOnIdle = true;
        this.scheduleRelease(threadId, writer);
      }
    });
    client.on('thread/closed', ({ threadId }: { threadId?: string } = {}) => {
      if (threadId && this.writers.get(threadId)?.client === client) this.writers.delete(threadId);
    });
    client.once('disconnected', () => {
      for (const [id, writer] of this.writers) if (writer.client === client) this.writers.delete(id);
    });
    return client;
  }

  private confirmTurn(threadId: string, writer: Writer, submission: Submission, id: string) {
    writer.fresh = false;
    writer.uncertain = undefined;
    if (submission.early.has(id)) {
      writer.active.delete(id);
      writer.releaseOnIdle = true;
      this.scheduleRelease(threadId, writer);
    } else writer.active.add(id);
  }

  private canRelease(writer: Writer) {
    return writer.releaseOnIdle && !writer.active.size && !writer.pending && !writer.uncertain;
  }

  private scheduleRelease(threadId: string, writer: Writer) {
    if (!this.canRelease(writer) || writer.releaseQueued) return;
    writer.releaseQueued = true;
    void this.serial(threadId, async () => {
      writer.releaseQueued = false;
      if (this.canRelease(writer)) await this.release(threadId, writer);
    }).catch(() => {
      console.warn('[node] Codex writer release not confirmed');
    });
  }

  private async release(threadId: string, writer: Writer) {
    if (this.writers.get(threadId) !== writer) return;
    try { await writer.client.threadUnsubscribe(threadId); }
    finally { if (this.writers.get(threadId) === writer) this.writers.delete(threadId); }
  }

  private async resume(client: CodexAppServerClient, id: string, cwd: string, interactive: boolean) {
    // Unsubscribe can acknowledge before Codex has unlocked the rollout.
    // Retry only the explicit closing response, before any turn is sent.
    for (let backoff = 25; ; backoff *= 2) {
      try { return await client.threadResume(id, cwd, interactive); }
      catch (err) {
        if (!(err instanceof CodexRpcError && err.method === 'thread/resume' && err.kind === 'threadClosing') ||
            !client.isReady || backoff > 800) throw err;
        await delay(backoff);
        if (!client.isReady) throw new Error('Codex app-server 已断开');
      }
    }
  }

  private async startTurn(threadId: string, writer: Writer, text: string, settings?: CodexTurnSettings) {
    const submission: Submission = { early: new Set() };
    writer.pending = submission;
    try {
      const id = await writer.client.turnStart(threadId, text, settings);
      if (this.writers.get(threadId) === writer) this.confirmTurn(threadId, writer, submission, id);
    } catch (err) {
      if (this.writers.get(threadId) === writer) {
        if (err instanceof CodexRpcError && err.method === 'turn/start') {
          if (err.kind === 'notLoaded') this.writers.delete(threadId);
          else if (!writer.fresh) writer.releaseOnIdle = true;
        } else {
          // Never replay an uncertain submission. An explicit follow-up can
          // still send, and a start notification can establish its turn ID.
          writer.uncertain = submission;
          if (submission.observedId) this.confirmTurn(threadId, writer, submission, submission.observedId);
        }
      }
      throw err;
    } finally {
      writer.pending = undefined;
      if (this.writers.get(threadId) === writer) this.scheduleRelease(threadId, writer);
    }
  }

  async create(cwd: string, prompt: string | undefined, announce: (thread: { id: string; cwd: string }) => void, interactive = false) {
    const client = await this.client();
    const thread = await client.threadStart(cwd, { interactive });
    await this.serial(thread.id, async () => {
      if (!client.isReady) throw new Error('Codex app-server 已断开');
      const writer: Writer = { client, fresh: true, active: new Set() };
      this.writers.set(thread.id, writer);
      announce(thread);
      if (prompt?.trim()) await this.startTurn(thread.id, writer, prompt);
    });
    return thread;
  }

  async models() {
    return (await this.client()).models();
  }

  checkHandoff(threadId: string) {
    const state = this.writerStatus(threadId);
    if (state === 'busy') throw new CodexHandoffRejected('原会话仍被占用。请等任务结束并释放桌面端会话后再试。');
    if (state !== 'free') throw new CodexHandoffRejected('无法确认原会话已释放，暂不能交接。');
  }

  send(session: Session, text: string, beforeSend?: () => void, interactive = false,
    settings?: CodexTurnSettings, handoff = false): Promise<'accepted' | 'queued'> {
    const { localId: id } = session;
    return this.serial<'accepted' | 'queued'>(id, async () => {
      const work = session.originator === 'codex_work_desktop';
      if (work && !this.workEnabled) throw new Error('Codex 工作模式会话只读，请在桌面端续聊');
      if (session.originator === 'Codex Desktop' && !handoff) {
        if (settings) throw new CodexSettingsRejected('请在桌面端为此会话设置模型与推理强度。消息未发送。');
        // Queue directly on the original Desktop thread. Never resume the
        // writer implicitly or try a second transport after a submission.
        if (useMacDesktopQueue()) {
          const client = await this.client();
          beforeSend?.();
          await client.queueMessage(id, text);
          return 'queued';
        }
        const desktop = this.getDesktop();
        if (!desktop) throw new Error('未发现 Codex 桌面端本机连接');
        await desktop.sendMessage(id, text, beforeSend);
        return 'accepted';
      }
      let writer = this.writers.get(id);
      if (writer && this.canRelease(writer)) {
        // A send can already be queued when the terminal event arrives.
        await this.release(id, writer);
        writer = undefined;
      }
      if (handoff && writer) throw new CodexHandoffRejected('原会话正在处理上一条消息。请等任务结束后再发送。');
      if (!writer) {
        if (handoff) this.checkHandoff(id);
        const client = await this.client();
        try { await this.resume(client, id, session.cwd, interactive); }
        catch (err) {
          if (!(err instanceof CodexRpcError && err.method === 'thread/resume' && err.kind === 'activeWriter')) throw err;
          if (handoff) throw new CodexHandoffRejected('原会话刚被其他 Codex 客户端打开。请释放后再发送。');
          // Only a definite writer conflict before turn/start permits queueing.
          // The owning client consumes the queue using its own model and effort.
          if (work) {
            if (settings) throw new CodexSettingsRejected('桌面端占用中，排队只支持原会话设置。请发送 /模型 默认 后重发，或等桌面端释放会话。消息未发送。');
            beforeSend?.();
            await client.queueMessage(id, text);
            return 'queued';
          }
          if (settings) throw new CodexSettingsRejected('此会话正由其他 Codex 客户端使用。消息未发送。');
          const fromOrca = session.originator === 'orca_desktop';
          if (!fromOrca && session.originator !== 'agenthub') throw err;
          const desktop = this.getDesktop();
          // Desktop can resume the original rollout without changing its Orca header.
          if (fromOrca && !await desktop?.hasLoadedThread(id)) throw new OrcaWriterBusyError();
          if (!desktop) throw err;
          await desktop.sendMessage(id, text, beforeSend);
          return 'accepted';
        }
        if (!client.isReady) throw new Error('Codex app-server 已断开');
        writer = { client, fresh: false, active: new Set() };
        this.writers.set(id, writer);
      }
      try {
        if (settings && (writer.active.size || writer.uncertain)) {
          throw new CodexSettingsRejected('请等当前 Codex 任务完成后再发送。');
        }
        beforeSend?.();
      }
      catch (err) {
        if (!writer.fresh) {
          writer.releaseOnIdle = true;
          this.scheduleRelease(id, writer);
        }
        throw err;
      }
      await this.startTurn(id, writer, text, settings);
      return 'accepted';
    });
  }

  canCancel(threadId: string) {
    return Boolean(this.writers.get(threadId)?.active.size);
  }

  cancel(session: Session) {
    const { localId: id } = session;
    const writer = this.writers.get(id);
    const turn = writer && [...writer.active].at(-1);
    return this.serial(id, async () => {
      if (session.originator === 'Codex Desktop') {
        throw new Error('桌面端正在管理此会话，请在 Codex 桌面端停止当前任务');
      }
      if (!writer || this.writers.get(id) !== writer || !turn || !writer.active.has(turn)) {
        throw new Error('没有可由 AgentHub 停止的活动 turn');
      }
      await writer.client.turnInterrupt(id, turn);
    });
  }
}
