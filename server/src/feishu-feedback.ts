import { createHash } from 'node:crypto';
import type { HubDB } from './db.ts';
import type { FeishuTransport } from './feishu.ts';

type Reaction = 'Get' | 'OnIt' | 'Typing';
type Feedback = {
  topic: string; epoch: number; message: string; prompt: string;
  baseline?: number; userSeq?: number;
  desired?: Reaction; shown?: { emoji: Reaction; id: string }; skipped?: Reaction;
  busy: boolean; until: number; retryAt: number; failures: number;
};
type OldReaction = { message_id: string; reaction_id: string; retryAt: number; failures: number };
const feedbackTimeout = 30 * 60_000;
const cleanupBackoff = (failures: number) => Math.min(300_000, 1000 * 2 ** Math.min(9, failures));
export const promptKey = (text: string) => createHash('sha256').update(text.trim().replace(/\r\n/g, '\n')).digest('hex');
const desktopInput = /^<codex_delegation>\s*<source_thread_id>[^<]*<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>$/;
// The Desktop send_message_to_thread tool logs its input inside this envelope.
export const unwrapDesktopInput = (text: string) => desktopInput.exec(text.trim())?.[1];

export class FeishuFeedback {
  private topics = new Map<string, Set<Feedback>>();
  private transport: FeishuTransport;
  private db: HubDB['db'];
  private scope: string;
  private oldReactions: Set<OldReaction>;
  private recovering = false;

  constructor(transport: FeishuTransport, db: HubDB['db'], scope: string) {
    this.transport = transport;
    this.db = db;
    this.scope = scope;
    db.exec(`CREATE TABLE IF NOT EXISTS feishu_reaction_cleanup (
      scope TEXT NOT NULL, message_id TEXT NOT NULL, reaction_id TEXT NOT NULL,
      PRIMARY KEY (scope,message_id,reaction_id)
    )`);
    const rows = db.prepare('SELECT message_id,reaction_id FROM feishu_reaction_cleanup WHERE scope=?')
      .all(scope) as Pick<OldReaction, 'message_id' | 'reaction_id'>[];
    this.oldReactions = new Set(rows.map(row => ({ ...row, retryAt: 0, failures: 0 })));
  }

  receive(topic: string, epoch: number, message: string, text: string, now: number): Feedback | undefined {
    if (!this.transport.addReaction || !this.transport.removeReaction) return;
    const pending = this.topics.get(topic) ?? new Set<Feedback>();
    const item: Feedback = { topic, epoch, message, prompt: promptKey(text), desired: 'Get',
      busy: false, until: now + feedbackTimeout, retryAt: 0, failures: 0 };
    pending.add(item);
    this.topics.set(topic, pending);
    this.sync(item, now);
    return item;
  }

  sending(item: Feedback | undefined, baseline: number, text?: string) {
    if (!item?.desired) return;
    item.baseline = baseline;
    if (text !== undefined) item.prompt = promptKey(text);
  }

  accepted(item: Feedback | undefined) {
    if (item?.desired === 'Get') this.advance(item, 'OnIt');
  }

  user(topic: string, epoch: number, seq: number, text: string) {
    const direct = promptKey(text);
    const wrapped = unwrapDesktopInput(text);
    const delegated = wrapped === undefined ? undefined : promptKey(wrapped);
    for (const item of this.topics.get(topic) ?? []) {
      if (item.epoch === epoch && item.desired && item.baseline !== undefined && seq > item.baseline &&
        item.userSeq === undefined && (item.prompt === direct || item.prompt === delegated)) {
        item.userSeq = seq;
        item.until = Date.now() + feedbackTimeout;
        break;
      }
    }
  }

  responding(topic: string, epoch: number, seq: number) {
    for (const item of this.topics.get(topic) ?? []) {
      if (item.epoch === epoch && item.userSeq !== undefined && item.userSeq < seq && item.desired && item.desired !== 'Typing') {
        this.advance(item, 'Typing');
      }
    }
  }

  finishTurn(topic: string, epoch: number, start: number, end: number, allowUnlogged = false) {
    let unlogged: Feedback | undefined;
    let matched = false;
    for (const item of this.topics.get(topic) ?? []) {
      if (item.epoch !== epoch || !item.desired) continue;
      if (item.userSeq !== undefined && item.userSeq >= start && item.userSeq <= end) {
        matched = true;
        this.finish(item);
      } else if (allowUnlogged && !unlogged && item.userSeq === undefined && item.baseline !== undefined && item.baseline < start) {
        unlogged = item;
      }
    }
    if (!matched && unlogged) this.finish(unlogged);
  }

  clearTopic(topic: string) {
    for (const item of this.topics.get(topic) ?? []) this.finish(item);
  }

  recall(topic: string, epoch: number, message: string) {
    for (const item of this.topics.get(topic) ?? []) {
      if (item.epoch === epoch && item.message === message) this.finish(item);
    }
  }

  finish(item: Feedback | undefined, now = Date.now()) {
    if (!item) return;
    item.desired = undefined;
    this.sync(item, now);
  }

  sweep(now: number) {
    if (!this.recovering && this.transport.removeReaction && this.oldReactions.size) {
      this.recovering = true;
      void this.recover(now).finally(() => { this.recovering = false; });
    }
    for (const pending of this.topics.values()) {
      for (const item of pending) {
        if (item.desired && item.until <= now) this.finish(item, now);
        else this.sync(item, now);
      }
    }
  }

  private async recover(now: number) {
    let attempted = 0;
    for (const row of this.oldReactions) {
      if (row.retryAt > now) continue;
      if (attempted++ === 4) break;
      try {
        await this.remove(row.message_id, row.reaction_id);
        this.oldReactions.delete(row);
      } catch {
        row.retryAt = Math.max(now, Date.now()) + cleanupBackoff(row.failures++);
      }
    }
  }

  private async remove(message: string, id: string) {
    await this.transport.removeReaction!(message, id);
    this.db.prepare('DELETE FROM feishu_reaction_cleanup WHERE scope=? AND message_id=? AND reaction_id=?')
      .run(this.scope, message, id);
  }

  private advance(item: Feedback, emoji: Reaction) {
    const now = Date.now();
    item.desired = emoji;
    item.until = now + feedbackTimeout;
    this.sync(item, now);
  }

  private sync(item: Feedback, now: number) {
    if (item.busy || item.retryAt > now) return;
    for (const row of this.oldReactions) if (row.message_id === item.message) return;
    const settled = item.desired
      ? item.shown ? item.shown.emoji === item.desired : item.skipped === item.desired
      : !this.topics.get(item.topic)?.has(item);
    if (settled) return;
    item.busy = true;
    void this.reconcile(item, now).finally(() => {
      item.busy = false;
      this.sync(item, Math.max(now, Date.now()));
    });
  }

  private async reconcile(item: Feedback, now: number) {
    // At most one mutation per original message is in flight. Recheck the desired
    // state after every await so a late add after completion is still removed.
    for (;;) {
      if (item.shown && item.shown.emoji !== item.desired) {
        try { await this.remove(item.message, item.shown.id); }
        catch {
          item.retryAt = Math.max(now, Date.now()) + cleanupBackoff(item.failures++);
          return;
        }
        item.shown = undefined;
        item.retryAt = item.failures = 0;
      }
      if (!item.desired) {
        const pending = this.topics.get(item.topic);
        pending?.delete(item);
        if (!pending?.size) this.topics.delete(item.topic);
        return;
      }
      if (item.shown || item.skipped === item.desired) return;
      const emoji = item.desired;
      try {
        const id = await this.transport.addReaction!(item.message, emoji);
        item.shown = { emoji, id };
        this.db.prepare('INSERT OR IGNORE INTO feishu_reaction_cleanup(scope,message_id,reaction_id) VALUES (?,?,?)')
          .run(this.scope, item.message, id);
      } catch {
        // A missing scope or failed add must not obstruct message delivery.
        item.skipped = emoji;
      }
    }
  }
}
