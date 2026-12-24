import { randomUUID } from 'node:crypto';
import type { openFeishuExport } from './feishu-export.ts';
import type { openFeishuImport } from './feishu-import.ts';

type FeishuTransfer = { check: (refresh?: boolean) => void } & (
  | { kind: 'import'; file: Awaited<ReturnType<typeof openFeishuImport>>;
      prepare: () => Promise<{ exportDir?: string; exportId?: string } | undefined> }
  | { kind: 'export'; file: Awaited<ReturnType<typeof openFeishuExport>> }
);

interface Entry {
  transfer: FeishuTransfer;
  timer?: NodeJS.Timeout;
  running?: Promise<unknown>;
  cleanup?: Promise<void>;
}

const unavailable = () => new Error('飞书文件传输已结束或不可用');

export class FeishuTransfers {
  private entries = new Map<string, Entry>();
  private opening = new Set<Promise<unknown>>();
  private cleaning = new Set<Promise<void>>();
  private closed = false;
  private readonly idleMs: number;

  constructor(idleMs = 120_000) { this.idleMs = idleMs; }

  async add<T extends FeishuTransfer>(open: () => Promise<T>) {
    if (this.closed) throw unavailable();
    const pending = this.register(open);
    this.opening.add(pending);
    try { return await pending; }
    finally { this.opening.delete(pending); }
  }

  private async register<T extends FeishuTransfer>(open: () => Promise<T>) {
    const transfer = await open();
    const id = randomUUID();
    const entry = { transfer };
    try {
      if (this.closed) throw unavailable();
      transfer.check(true);
      this.entries.set(id, entry);
      this.startIdle(id, entry);
      return { transferId: id, transfer };
    } catch (error) {
      await this.remove(id, entry);
      throw error;
    }
  }

  async run<K extends FeishuTransfer['kind'], T>(
    id: unknown,
    kind: K,
    work: (transfer: Extract<FeishuTransfer, { kind: K }>) => Promise<T>,
    finished?: (result: T) => boolean,
  ) {
    if (typeof id !== 'string') throw unavailable();
    const entry = this.entries.get(id);
    if (!entry) throw unavailable();
    if (entry.running || entry.transfer.kind !== kind) {
      await this.remove(id, entry);
      throw unavailable();
    }
    clearTimeout(entry.timer);
    const transfer = entry.transfer as Extract<FeishuTransfer, { kind: K }>;
    const running = Promise.resolve().then(() => {
      transfer.check(kind === 'import' && finished !== undefined);
      return work(transfer);
    });
    entry.running = running;
    try {
      const result = await running;
      if (this.entries.get(id) !== entry) throw unavailable();
      const done = finished?.(result) ?? false;
      transfer.check(done);
      if (done) this.entries.delete(id);
      else this.startIdle(id, entry);
      return result;
    } catch (error) {
      await this.remove(id, entry);
      throw error;
    } finally { entry.running = undefined; }
  }

  async abort(id: unknown) {
    if (typeof id !== 'string') throw unavailable();
    const entry = this.entries.get(id);
    if (entry) await this.remove(id, entry);
  }

  async close() {
    this.closed = true;
    for (const [id, entry] of this.entries) void this.remove(id, entry);
    await Promise.allSettled([...this.opening, ...this.cleaning]);
  }

  private startIdle(id: string, entry: Entry) {
    entry.timer = setTimeout(() => { void this.remove(id, entry); }, this.idleMs).unref();
  }

  private remove(id: string, entry: Entry) {
    this.entries.delete(id);
    clearTimeout(entry.timer);
    if (entry.cleanup) return entry.cleanup;
    const cleanup = entry.cleanup = Promise.resolve(entry.running).catch(() => {}).then(async () => {
      const transfer = entry.transfer;
      if (transfer.kind === 'import') await transfer.file.abort();
      else await transfer.file.close().catch(() => {});
    });
    this.cleaning.add(cleanup);
    void cleanup.then(() => this.cleaning.delete(cleanup), () => this.cleaning.delete(cleanup));
    return cleanup;
  }
}
