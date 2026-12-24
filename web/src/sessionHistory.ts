import { fetchHistory, subscribeSession, unsubscribeSession, type HistoryPage, type Message } from './api.ts';
import { mergeMessages } from './conversation.ts';

export interface HistoryView {
  messages: Message[];
  status: 'disconnected' | 'latest' | 'older' | 'ready';
  error?: 'latest' | 'older';
  beforeSeq?: number;
  throughSeq: number;
  offline: boolean;
  cached: boolean;
}

export type HistoryChange = 'state' | 'latest' | 'older' | 'live' | 'send' | 'reset';

const transport = { read: fetchHistory, subscribe: subscribeSession, unsubscribe: unsubscribeSession };

interface EchoMatches {
  generation?: string;
  used: Set<number>;
}

export class SessionHistory {
  readonly id: string;
  private readonly onChange: (view: HistoryView, change: HistoryChange) => void;
  private readonly io: typeof transport;
  private readonly echoes: EchoMatches;
  private view: HistoryView;
  private connection?: { subscribed: boolean; subscribing: boolean };
  private request?: AbortController;
  private generation?: string;
  private liveDuringRefresh: Message[] = [];
  private awaitingLatest = true;
  private liveThroughSeq = 0;
  private matchedDuringRefresh = new Set<number>();

  constructor(
    id: string,
    pending: Message[],
    onChange: (view: HistoryView, change: HistoryChange) => void,
    io = transport,
    echoes: EchoMatches = { used: new Set() },
  ) {
    this.id = id;
    this.onChange = onChange;
    this.io = io;
    this.echoes = echoes;
    this.view = { messages: pending, status: 'disconnected', throughSeq: 0, offline: false, cached: false };
  }

  snapshot() { return this.view; }

  pending() {
    return { messages: this.view.messages.filter(m => m.seq < 0), echoes: this.echoes };
  }

  connect() {
    if (this.connection) return;
    this.connection = { subscribed: false, subscribing: false };
    void this.refresh();
  }

  disconnect() {
    this.connection = undefined;
    this.cancelRead();
    this.liveDuringRefresh = [];
    this.matchedDuringRefresh.clear();
    this.liveThroughSeq = 0;
    this.awaitingLatest = true;
    this.publish({ status: 'disconnected', error: undefined });
  }

  close() {
    if (this.connection) void this.io.unsubscribe(this.id).catch(() => {});
    this.connection = undefined;
    this.cancelRead();
  }

  async refresh() {
    const connection = this.connection;
    if (!connection || connection.subscribing) return;
    this.cancelRead();
    this.awaitingLatest = true;
    if (!connection.subscribed) connection.subscribing = true;
    this.publish({ status: 'latest', error: undefined });
    if (!connection.subscribed) {
      try {
        await this.io.subscribe(this.id);
      } catch {
        if (this.connection === connection) this.publish({ status: 'ready', error: 'latest' });
        return;
      } finally {
        connection.subscribing = false;
      }
      if (this.connection !== connection) return;
      connection.subscribed = true;
    }
    await this.readPage();
  }

  async older() {
    const before = this.view.beforeSeq;
    if (!this.connection?.subscribed || this.view.status !== 'ready' || this.awaitingLatest || before === undefined) return;
    this.publish({ status: 'older', error: undefined });
    await this.readPage(before);
  }

  receive(batch: Message[], replace = false, throughSeq?: number) {
    if (!this.connection) return;
    const messages = batch.filter(m => m.sessionId === this.id);
    if (replace) {
      this.generation = undefined;
      this.awaitingLatest = true;
      this.liveDuringRefresh = [];
      this.matchedDuringRefresh.clear();
      this.liveThroughSeq = 0;
      this.publish({
        messages: this.view.messages.filter(m => m.seq < 0), beforeSeq: undefined, throughSeq: 0,
      }, 'reset');
      void this.refresh();
    }
    const cursor = messages.reduce((max, m) => Math.max(max, m.seq), throughSeq ?? 0);
    if (this.awaitingLatest) this.liveThroughSeq = Math.max(this.liveThroughSeq, cursor);
    const nextThrough = Math.max(this.view.throughSeq, cursor);
    if (!messages.length) {
      if (nextThrough !== this.view.throughSeq) this.publish({ throughSeq: nextThrough });
      return;
    }
    if (this.awaitingLatest) this.liveDuringRefresh = mergeMessages(this.id, this.liveDuringRefresh, messages);
    const merged = mergeMessages(this.id, this.view.messages, messages, {
      used: this.echoes.used,
      onMatch: seq => { if (this.awaitingLatest) this.matchedDuringRefresh.add(seq); },
    });
    this.publish({ messages: merged, throughSeq: nextThrough }, 'live');
  }

  addPending(message: Message) {
    this.publish({ messages: [...this.view.messages, message] }, 'send');
  }

  removePending(seq: number) {
    this.publish({ messages: this.view.messages.filter(m => m.seq !== seq) });
  }

  private async readPage(before?: number) {
    const controller = new AbortController();
    this.request = controller;
    try {
      const page: HistoryPage = await this.io.read(this.id, before, controller.signal);
      if (this.request !== controller) return;
      const beforeSeq = page.hasMore ? page.nextBeforeSeq : undefined;
      if (before !== undefined) {
        if (page.offline) {
          await this.refresh();
          return;
        }
        if (page.generation !== this.generation) {
          // The current window may contain invalid sequence numbers after a rewrite.
          this.receive([], true);
          return;
        }
        const confirmed = this.view.messages.filter(m => m.seq >= 0);
        const pending = this.view.messages.filter(m => m.seq < 0);
        this.publish({
          messages: [...mergeMessages(this.id, confirmed, page.messages), ...pending],
          beforeSeq, status: 'ready',
        }, 'older');
        return;
      }
      const reset = this.generation !== undefined && page.generation !== this.generation && !page.offline;
      this.generation = page.generation;
      if (!page.offline) {
        if (this.echoes.generation !== undefined && this.echoes.generation !== page.generation) {
          this.echoes.used = new Set(this.matchedDuringRefresh);
        }
        this.echoes.generation = page.generation;
      }
      const pageSeqs = new Set(page.messages.map(m => m.seq));
      const live = this.liveDuringRefresh.filter(m => m.seq > page.throughSeq || pageSeqs.has(m.seq));
      const pending = this.view.messages.filter(m => m.seq < 0);
      const confirmed = mergeMessages(this.id, live, page.messages);
      const rows = mergeMessages(this.id, pending, confirmed, this.echoes);
      const throughSeq = Math.max(page.throughSeq, this.liveThroughSeq, reset ? 0 : this.view.throughSeq);
      this.liveDuringRefresh = [];
      this.matchedDuringRefresh.clear();
      this.liveThroughSeq = 0;
      this.awaitingLatest = false;
      this.publish({
        messages: rows, beforeSeq, throughSeq, status: 'ready',
        offline: page.offline, cached: page.cached === true,
      }, reset ? 'reset' : 'latest');
    } catch {
      if (this.request === controller) this.publish({ status: 'ready', error: before === undefined ? 'latest' : 'older' });
    } finally {
      if (this.request === controller) this.request = undefined;
    }
  }

  private cancelRead() {
    this.request?.abort();
    this.request = undefined;
  }

  private publish(patch: Partial<HistoryView>, change: HistoryChange = 'state') {
    this.view = { ...this.view, ...patch };
    this.onChange(this.view, change);
  }
}
