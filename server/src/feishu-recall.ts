import type { HubDB } from './db.ts';

type Message = { chat: string; message: string };
type Binding = { topic: string; epoch: number; root: string; uuid: string };
type State = 'pending' | 'sending' | 'accepted' | 'unknown';
type RecallRecord = {
  id: number;
  chat: string;
  message: string;
  topic: string | null;
  epoch: number | null;
  root: string | null;
  uuid: string | null;
  seen_at: number;
  sending_at: number | null;
  target: string | null;
  state: State;
  recalled: number;
  owns_receipt: number;
  check_step: number;
  notice: 'pending' | 'sending' | 'done' | 'interrupted';
};

export const feishuEventRetention = 24 * 60 * 60_000;
const checks = [2_000, 8_000, 30_000, 90_000];

export class FeishuRecall {
  private imports = new Map<number, AbortController>();
  private probing = false;
  private cleanAt = 0;
  private db: HubDB['db'];
  private scope: string;

  constructor(db: HubDB['db'], scope: string) {
    this.db = db;
    this.scope = scope;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_inbound_recall (
        id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, chat TEXT NOT NULL, message TEXT NOT NULL,
        seen_at INTEGER NOT NULL, topic TEXT, epoch INTEGER, root TEXT, uuid TEXT,
        state TEXT NOT NULL DEFAULT 'pending', sending_at INTEGER, target TEXT,
        prompt_digest TEXT, prompt_base_seq INTEGER,
        recalled INTEGER NOT NULL DEFAULT 0, notice TEXT NOT NULL DEFAULT 'pending', owns_receipt INTEGER NOT NULL DEFAULT 0,
        check_step INTEGER NOT NULL DEFAULT 0, check_at INTEGER,
        UNIQUE(scope,chat,message)
      );
      CREATE INDEX IF NOT EXISTS feishu_inbound_recall_due ON feishu_inbound_recall(scope,check_at)
        WHERE recalled=0 AND check_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS feishu_inbound_recall_age ON feishu_inbound_recall(seen_at);
      CREATE INDEX IF NOT EXISTS feishu_inbound_recall_topic ON feishu_inbound_recall(scope,topic);
    `);
    const columns = this.db.pragma('table_info(feishu_inbound_recall)') as { name: string }[];
    if (!columns.some(column => column.name === 'prompt_digest')) {
      this.db.exec('ALTER TABLE feishu_inbound_recall ADD COLUMN prompt_digest TEXT');
    }
    if (!columns.some(column => column.name === 'prompt_base_seq')) {
      this.db.exec('ALTER TABLE feishu_inbound_recall ADD COLUMN prompt_base_seq INTEGER');
    }
    // A process may have sent a request before it could persist the acknowledgment.
    this.db.prepare("UPDATE feishu_inbound_recall SET state='unknown' WHERE scope=? AND state='sending'").run(scope);
    this.db.prepare("UPDATE feishu_inbound_recall SET notice='interrupted' WHERE scope=? AND notice='sending'").run(scope);
  }

  register(event: Message, now: number, binding?: Binding) {
    const result = this.db.prepare(`INSERT OR IGNORE INTO feishu_inbound_recall
      (scope,chat,message,seen_at,topic,epoch,root,uuid,check_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(this.scope, event.chat, event.message, now, binding?.topic ?? null, binding?.epoch ?? null,
        binding?.root ?? null, binding?.uuid ?? null, now + checks[0]);
    return result.changes ? Number(result.lastInsertRowid) : undefined;
  }

  active(id: number) {
    return (this.db.prepare('SELECT recalled FROM feishu_inbound_recall WHERE scope=? AND id=?')
      .get(this.scope, id) as Pick<RecallRecord, 'recalled'> | undefined)?.recalled === 0;
  }

  importing(id: number) {
    const controller = new AbortController();
    this.imports.set(id, controller);
    return controller.signal;
  }

  imported(id: number) {
    this.imports.delete(id);
  }

  mark(event: Message, now: number) {
    const result = this.db.prepare(`INSERT INTO feishu_inbound_recall (scope,chat,message,seen_at,recalled)
      VALUES (?,?,?,?,1) ON CONFLICT(scope,chat,message) DO UPDATE SET recalled=1,check_at=NULL WHERE recalled=0
      RETURNING *`).get(this.scope, event.chat, event.message, now) as RecallRecord | undefined;
    return result;
  }

  abortImport(id: number) {
    this.imports.get(id)?.abort();
  }

  sending(id: number, target: string, now: number, digest: string, baseline: number) {
    this.db.prepare(`UPDATE feishu_inbound_recall SET state='sending',sending_at=?,target=?,prompt_digest=?,prompt_base_seq=?
      WHERE scope=? AND id=?`).run(now, target, digest, baseline, this.scope, id);
  }

  notDispatched(id: number) {
    this.db.prepare(`UPDATE feishu_inbound_recall SET state='pending',sending_at=NULL,target=NULL,
      prompt_digest=NULL,prompt_base_seq=NULL WHERE scope=? AND id=?`).run(this.scope, id);
  }

  consumePrompt(topic: string, epoch: number, target: string, seq: number, direct: string, delegated: string | null, now: number) {
    // Identical sends share a digest. Only claim the oldest eligible send for this append.
    return this.db.prepare(`UPDATE feishu_inbound_recall SET prompt_digest=NULL,prompt_base_seq=NULL WHERE id=(
      SELECT id FROM feishu_inbound_recall WHERE scope=? AND topic=? AND epoch=? AND target IN (?,?) AND seen_at>=?
        AND prompt_base_seq<? AND prompt_digest IN (?,?) ORDER BY id LIMIT 1
    )`).run(this.scope, topic, epoch, target, 'handoff:' + target, now - feishuEventRetention, seq, direct, delegated).changes > 0;
  }

  settle(id: number, state: 'accepted' | 'unknown') {
    this.db.prepare('UPDATE feishu_inbound_recall SET state=? WHERE scope=? AND id=?').run(state, this.scope, id);
  }

  claimNotice(id: number) {
    return this.db.transaction(() => {
      const item = this.db.prepare(`SELECT * FROM feishu_inbound_recall WHERE scope=? AND id=?
        AND recalled=1 AND notice IN ('pending','interrupted') AND state IN ('accepted','unknown')`)
        .get(this.scope, id) as RecallRecord | undefined;
      if (item) this.db.prepare("UPDATE feishu_inbound_recall SET notice='sending' WHERE id=?").run(id);
      return item;
    })();
  }

  finishNotice(id: number) {
    this.db.prepare("UPDATE feishu_inbound_recall SET notice='done' WHERE scope=? AND id=? AND notice='sending'")
      .run(this.scope, id);
  }

  pendingNotices(now: number) {
    return (this.db.prepare(`SELECT id FROM feishu_inbound_recall WHERE scope=? AND seen_at>=?
      AND recalled=1 AND notice IN ('pending','interrupted') AND state IN ('accepted','unknown') ORDER BY id LIMIT 4`)
      .all(this.scope, now - feishuEventRetention) as { id: number }[]).map(row => row.id);
  }

  newerSends(record: RecallRecord) {
    return (this.db.prepare(`SELECT count(*) AS n FROM feishu_inbound_recall
      WHERE scope=? AND topic=? AND epoch=? AND root=? AND target=? AND id>? AND sending_at IS NOT NULL`)
      .get(this.scope, record.topic, record.epoch, record.root, record.target, record.id) as { n: number }).n;
  }

  invalidateTarget(topic: string) {
    this.db.prepare(`UPDATE feishu_inbound_recall SET target=NULL,prompt_digest=NULL,prompt_base_seq=NULL
      WHERE scope=? AND topic=? AND target IS NOT NULL`)
      .run(this.scope, topic);
  }

  replacePost(topic: string, oldUuid: string, newUuid: string) {
    this.db.prepare('UPDATE feishu_inbound_recall SET uuid=? WHERE scope=? AND topic=? AND uuid=?')
      .run(newUuid, this.scope, topic, oldUuid);
  }

  setReceipt(topic: string, id?: number) {
    this.db.prepare('UPDATE feishu_inbound_recall SET owns_receipt=0 WHERE scope=? AND topic=? AND owns_receipt=1')
      .run(this.scope, topic);
    if (id !== undefined) {
      this.db.prepare('UPDATE feishu_inbound_recall SET owns_receipt=1 WHERE scope=? AND id=?').run(this.scope, id);
    }
  }

  sweep(now: number, transport: { isRecalled?(chat: string, message: string): Promise<boolean> },
    onRecall: (event: Message) => void) {
    if (now >= this.cleanAt) {
      this.cleanAt = now + 60_000;
      this.db.prepare('DELETE FROM feishu_inbound_recall WHERE seen_at<?').run(now - feishuEventRetention);
    }
    if (this.probing || !transport.isRecalled) return;
    const due = this.db.prepare(`SELECT * FROM feishu_inbound_recall
      WHERE scope=? AND recalled=0 AND check_at<=? AND seen_at>=? ORDER BY check_at,id LIMIT 4`)
      .all(this.scope, now, now - feishuEventRetention) as RecallRecord[];
    if (!due.length) return;
    this.probing = true;
    void Promise.all(due.map(async row => {
      let recalled = false;
      try { recalled = await transport.isRecalled!(row.chat, row.message); }
      catch { /* Missing access or an API failure is not evidence of recall. */ }
      if (recalled) {
        if (this.active(row.id)) onRecall(row);
      }
      else {
        const next = checks[row.check_step + 1];
        this.db.prepare(`UPDATE feishu_inbound_recall SET check_step=check_step+1,check_at=?
          WHERE scope=? AND id=? AND recalled=0`).run(next === undefined ? null : Math.max(now + 1_000, row.seen_at + next),
            this.scope, row.id);
      }
    })).catch(() => { console.error('[feishu] recall check could not complete'); })
      .finally(() => { this.probing = false; });
  }
}
