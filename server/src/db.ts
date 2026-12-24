import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { publicMessage, type DeviceInfo, type SessionMeta, type SessionMessage, type SessionStatus } from '../../shared/types.ts';
import { recentLimit, recentTurns } from './history.ts';

export { publicMessage };

export class HubDB {
  db: Database.Database;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('journal_mode = WAL');
    this.init();
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        adapters TEXT NOT NULL DEFAULT '[]',
        token_hash TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pair_codes (
        code TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        local_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        originator TEXT,
        created_via TEXT,
        outcome TEXT,
        controls TEXT,
        history_generation TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_local ON sessions(device_id,local_id,agent);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        data TEXT,
        time INTEGER NOT NULL,
        legacy_source_only INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(source, external_id)
      );
    `);
    // Node reports its own name on every reconnect; keep the owner's label separate.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('devices') WHERE name='nickname'").get()) {
      this.db.exec('ALTER TABLE devices ADD COLUMN nickname TEXT');
    }
    // 迁移：给已有 sessions 表加 originator / created_via 列
    const cols = this.db.prepare("PRAGMA table_info(sessions)").all() as any[];
    if (!cols.some(c => c.name === 'originator')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN originator TEXT');
    }
    if (!cols.some(c => c.name === 'created_via')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN created_via TEXT');
    }
    if (!cols.some(c => c.name === 'outcome')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN outcome TEXT');
    }
    if (!cols.some(c => c.name === 'controls')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN controls TEXT');
    }
    if (!cols.some(c => c.name === 'history_generation')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN history_generation TEXT');
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='legacy_source_only'").get()) {
      this.db.exec('ALTER TABLE messages ADD COLUMN legacy_source_only INTEGER NOT NULL DEFAULT 0');
    }
  }

  // ---- pairing / auth ----
  createPairCode(ttlMs = 10 * 60 * 1000): string {
    const code = crypto.randomBytes(4).toString('hex'); // 8 位
    this.db.prepare('INSERT INTO pair_codes(code, expires_at) VALUES (?, ?)').run(code, Date.now() + ttlMs);
    return code;
  }

  exchangePairCode(code: string, device: { name: string; platform: string; adapters: string[] }): { deviceId: string; token: string } | null {
    return this.db.transaction(() => {
      const now = Date.now();
      if (!this.db.prepare('DELETE FROM pair_codes WHERE code=? AND expires_at>=?').run(code, now).changes) return null;
      const deviceId = crypto.randomUUID();
      const token = crypto.randomBytes(32).toString('hex');
      this.db.prepare('INSERT INTO devices(id, name, platform, adapters, token_hash, last_seen_at, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(deviceId, device.name, device.platform, JSON.stringify(device.adapters), hashToken(token), now, now);
      return { deviceId, token };
    }).immediate();
  }

  verifyDeviceToken(deviceId: string, token: string): boolean {
    const row = this.db.prepare('SELECT token_hash FROM devices WHERE id = ?').get(deviceId) as any;
    return !!row && row.token_hash === hashToken(token);
  }

  // ---- devices ----
  upsertDevice(d: Omit<DeviceInfo, 'lastSeenAt'>) {
    this.db.prepare('UPDATE devices SET name=?, platform=?, adapters=?, last_seen_at=? WHERE id=?')
      .run(d.name, d.platform, JSON.stringify(d.adapters), Date.now(), d.id);
  }

  touchDevice(id: string) {
    this.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(Date.now(), id);
  }

  setDeviceNickname(id: string, nickname: string | null) {
    return this.db.prepare('UPDATE devices SET nickname=? WHERE id=?').run(nickname, id).changes > 0;
  }

  listDevices(): (DeviceInfo & { reportedName?: string })[] {
    const rows = this.db.prepare('SELECT id, name, nickname, platform, adapters, last_seen_at FROM devices ORDER BY last_seen_at DESC').all() as any[];
    return rows.map(r => ({
      id: r.id, name: r.nickname ?? r.name, platform: r.platform,
      ...(r.nickname !== null && { reportedName: r.name }),
      adapters: JSON.parse(r.adapters), lastSeenAt: r.last_seen_at,
    }));
  }

  // ---- sessions ----
  deviceSessionCounts() {
    const rows = this.db.prepare('SELECT device_id, COUNT(*) AS count FROM sessions GROUP BY device_id')
      .all() as { device_id: string; count: number }[];
    return new Map(rows.map(row => [row.device_id, row.count]));
  }

  upsertSession(s: SessionMeta, history?: { generation: string; baseline: boolean }) {
    this.db.prepare(`
      INSERT INTO sessions(id, device_id, local_id, agent, title, cwd, status, created_at, updated_at, last_seq, originator, created_via, outcome, controls, history_generation)
      VALUES (@id,@deviceId,@localId,@agent,@title,@cwd,@status,@createdAt,@updatedAt,@lastSeq,@originator,@createdVia,@outcome,@controls,@generation)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, cwd=excluded.cwd, status=excluded.status,
        updated_at=excluded.updated_at,
        last_seq=CASE WHEN @baseline THEN excluded.last_seq ELSE MAX(sessions.last_seq, excluded.last_seq) END,
        originator=excluded.originator,
        created_via=COALESCE(sessions.created_via, excluded.created_via),
        outcome=excluded.outcome, controls=excluded.controls,
        history_generation=COALESCE(excluded.history_generation, sessions.history_generation)
    `).run({ ...s, originator: s.originator ?? null, createdVia: s.createdVia ?? null, outcome: s.outcome ?? null,
      controls: s.controls ? JSON.stringify(s.controls) : null,
      generation: history?.generation ?? null, baseline: history?.baseline ? 1 : 0 });
  }

  historyGeneration(sessionId: string): string | undefined {
    const row = this.db.prepare('SELECT history_generation AS generation FROM sessions WHERE id=?')
      .get(sessionId) as { generation: string | null } | undefined;
    return row?.generation ?? undefined;
  }

  setSessionStatus(sessionId: string, status: SessionStatus) {
    // A status frame is also emitted for every session on reconnect; it has no activity timestamp.
    this.db.prepare('UPDATE sessions SET status=? WHERE id=?').run(status, sessionId);
  }

  setSessionOutcome(sessionId: string, status: SessionStatus, outcome: NonNullable<SessionMeta['outcome']>) {
    this.db.prepare('UPDATE sessions SET status=?,outcome=? WHERE id=?').run(status, outcome, sessionId);
  }

  listSessions(limit = 200, offset = 0, keyword = ''): SessionMeta[] {
    const search = keyword ? 'WHERE instr(lower(title),lower(?))>0 OR instr(lower(cwd),lower(?))>0' : '';
    const rows = this.db.prepare(`SELECT * FROM sessions ${search} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`)
      .all(...(keyword ? [keyword, keyword] : []), limit, offset) as any[];
    return rows.map(mapSession);
  }

  listProjectSessions(deviceId: string, agent: string, cwd: string, limit: number, offset = 0): SessionMeta[] {
    const rows = this.db.prepare(`SELECT * FROM sessions WHERE device_id=? AND agent=? AND cwd=?
      ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`).all(deviceId, agent, cwd, limit, offset) as any[];
    return rows.map(mapSession);
  }

  projectHasSendableSession(deviceId: string, agent: string, cwd: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM sessions WHERE device_id=? AND agent=? AND cwd=?
      AND COALESCE(json_type(controls, '$.send'), '') <> 'false' LIMIT 1`).get(deviceId, agent, cwd);
  }

  listSessionAgents(deviceId: string): string[] {
    const rows = this.db.prepare('SELECT DISTINCT agent FROM sessions WHERE device_id=? ORDER BY agent')
      .all(deviceId) as { agent: string }[];
    return rows.map(row => row.agent);
  }

  listProjects(deviceId: string | null, limit: number, agent: string | null = null, offset = 0, keyword = '') {
    const search = keyword ? 'AND instr(lower(cwd),lower(?))>0' : '';
    return this.db.prepare(`SELECT device_id AS deviceId,agent,cwd FROM sessions
      WHERE cwd<>'' AND (? IS NULL OR device_id=?) AND (? IS NULL OR agent=?) ${search}
      GROUP BY device_id,agent,cwd ORDER BY MAX(updated_at) DESC,deviceId,agent,cwd LIMIT ? OFFSET ?`)
      .all(deviceId, deviceId, agent, agent, ...(keyword ? [keyword] : []), limit, offset) as
      { deviceId: string; agent: string; cwd: string }[];
  }

  getSession(id: string): SessionMeta | null {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as any;
    return r ? mapSession(r) : null;
  }

  resolveNodeSession(deviceId: string, localId: string, agent?: string): string | undefined {
    const rows = this.db.prepare('SELECT id FROM sessions WHERE device_id=? AND local_id=? AND (? IS NULL OR agent=?) LIMIT 2')
      .all(deviceId, localId, agent ?? null, agent ?? null) as { id: string }[];
    if (rows.length === 1) return rows[0].id;
  }

  allocateNodeSession(deviceId: string, localId: string, agent: string): string {
    const existing = this.resolveNodeSession(deviceId, localId, agent);
    if (existing) return existing;
    const legacy = `${deviceId}:${localId}`;
    const qualified = `${deviceId}:${agent}:${localId}`;
    return localId.includes(':') || this.getSession(legacy) ? qualified : legacy;
  }

  /** 删除不在保留清单里的会话（用于清理子 agent / 噪音会话） */
  pruneSessions(deviceId: string, agent: string, keepLocalIds: Set<string>): number {
    const scoped = this.db.prepare('SELECT id, local_id FROM sessions WHERE device_id=? AND agent=?');
    const delSession = this.db.prepare('DELETE FROM sessions WHERE id=?');
    const delMessages = this.db.prepare('DELETE FROM messages WHERE session_id=?');
    const delLinks = this.db.prepare('DELETE FROM links WHERE session_id=?');
    return this.db.transaction(() => {
      let removed = 0;
      for (const row of scoped.all(deviceId, agent) as { id: string; local_id: string }[]) {
        if (keepLocalIds.has(row.local_id)) continue;
        delLinks.run(row.id);
        delMessages.run(row.id);
        removed += delSession.run(row.id).changes;
      }
      return removed;
    }).immediate();
  }

  // ---- messages ----
  clearHistory(sessionId: string) {
    this.db.prepare('DELETE FROM messages WHERE session_id=?').run(sessionId);
  }

  advanceSessionCursor(sessionId: string, lastSeq: number, time: number) {
    this.db.prepare('UPDATE sessions SET last_seq=MAX(last_seq,?), updated_at=MAX(updated_at,?) WHERE id=?')
      .run(lastSeq, time, sessionId);
  }

  // Authoritative dialogue fills gaps; only unverified leftovers from legacy can be superseded.
  cacheDialogue(messages: SessionMessage[]) {
    const insert = this.db.prepare(`INSERT INTO messages(session_id,seq,kind,role,text,time)
      SELECT @sessionId,@seq,@kind,@role,@text,@time
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id=@sessionId)
      ON CONFLICT(session_id,seq) DO UPDATE SET kind=excluded.kind, role=excluded.role, text=excluded.text,
        time=excluded.time, data=NULL, legacy_source_only=0 WHERE messages.legacy_source_only=1`);
    this.db.transaction(() => {
      for (const row of messages) {
        if (row.kind !== 'user' && row.kind !== 'assistant') continue;
        const message = publicMessage(row);
        if (message) insert.run(message);
      }
    })();
  }

  convertedSessionsWithCache(): string[] {
    const rows = this.db.prepare(`SELECT id FROM sessions WHERE history_generation IS NOT NULL
      AND EXISTS (SELECT 1 FROM messages WHERE session_id=sessions.id)`).all() as { id: string }[];
    return rows.map(row => row.id);
  }

  retainLegacySources(sessionId: string) {
    this.db.transaction(() => {
      this.trimHistory(sessionId, false);
      this.db.prepare('UPDATE messages SET legacy_source_only=1 WHERE session_id=?').run(sessionId);
    })();
  }

  trimHistory(sessionId: string, keepRecent = true) {
    this.db.transaction(() => {
      const keep = new Set<number>();
      if (keepRecent) {
        for (const message of this.recentDialogue(sessionId, recentTurns, recentLimit)) keep.add(message.seq);
      }
      // Feishu initializes its tables only when enabled, but unsent posts survive a disabled restart.
      const tables = this.db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
        AND name IN ('feishu_topics','feishu_posts')`).all();
      if (tables.length === 2) {
        const kind = this.db.prepare(`SELECT name FROM pragma_table_info('feishu_posts') WHERE name='kind'`).get();
        const posts = this.db.prepare(`SELECT p.seq,
          ${kind ? "CASE WHEN p.kind='replay' THEN p.content END" : 'NULL'} AS replay
          FROM feishu_posts p JOIN feishu_topics t ON p.topic_id=t.id WHERE t.session_id=?`).all(sessionId) as
          { seq: number | null; replay: string | null }[];
        for (const { seq, replay } of posts) {
          if (seq !== null) keep.add(seq);
          if (replay === null) continue;
          try {
            const sources = JSON.parse(replay)?.sources;
            if (Array.isArray(sources)) {
              for (const source of sources) if (Number.isSafeInteger(source?.seq)) keep.add(source.seq);
            }
          } catch { /* A broken queued replay has no recoverable sources. */ }
        }
      }
      this.db.prepare(`DELETE FROM messages WHERE session_id=? AND seq NOT IN (SELECT value FROM json_each(?))`)
        .run(sessionId, JSON.stringify([...keep]));
    })();
  }

  replaceMessages(sessionId: string, msgs: SessionMessage[], lastSeq = 0) {
    const insert = this.db.prepare(`INSERT INTO messages(session_id,seq,kind,role,text,time)
      SELECT @sessionId,@seq,@kind,@role,@text,@time
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id=@sessionId)
      ON CONFLICT(session_id,seq) DO NOTHING`);
    return this.db.transaction(() => {
      this.clearHistory(sessionId);
      const insertedMessages: SessionMessage[] = [];
      let maxSeq = lastSeq, latestTime = 0;
      for (const row of msgs) {
        const message = publicMessage(row);
        maxSeq = Math.max(maxSeq, row.seq);
        if (!message || !insert.run(message).changes) continue;
        insertedMessages.push(message);
        latestTime = Math.max(latestTime, message.time);
      }
      this.db.prepare('UPDATE sessions SET last_seq=?,updated_at=MAX(updated_at,?) WHERE id=?').run(maxSeq, latestTime, sessionId);
      return { inserted: insertedMessages.length, maxSeq, insertedMessages };
    }).immediate();
  }

  appendMessages(msgs: SessionMessage[]) {
    const insert = this.db.prepare(`
      INSERT INTO messages(session_id, seq, kind, role, text, time)
      SELECT @sessionId, @seq, @kind, @role, @text, @time
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = @sessionId)
      ON CONFLICT(session_id, seq) DO NOTHING
    `);
    const advance = this.db.prepare('UPDATE sessions SET last_seq=MAX(last_seq,?), updated_at=MAX(updated_at,?) WHERE id=?');
    return this.db.transaction(() => {
      const insertedMessages: SessionMessage[] = [];
      const cursors = new Map<string, { seq: number; time: number }>();
      let maxSeq = 0;
      for (const { sessionId, seq, kind, role, text, time } of msgs) {
        const message = publicMessage({ sessionId, seq, kind, role, text, time });
        maxSeq = Math.max(maxSeq, seq);
        if (!message) continue;
        if (!insert.run(message).changes) continue;
        insertedMessages.push(message);
        const prev = cursors.get(sessionId);
        cursors.set(sessionId, { seq: Math.max(prev?.seq ?? 0, seq), time: Math.max(prev?.time ?? 0, time) });
      }
      for (const [sessionId, cursor] of cursors) advance.run(cursor.seq, cursor.time, sessionId);
      return { inserted: insertedMessages.length, maxSeq, insertedMessages };
    })();
  }

  readMessages(sessionId: string, fromSeq = 0, limit = 500): SessionMessage[] {
    const rows = this.db.prepare('SELECT session_id, seq, kind, role, text, time FROM messages WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?')
      .all(sessionId, fromSeq, limit) as any[];
    return rows.map(mapPublicMessage).filter((m): m is SessionMessage => m !== null);
  }

  recentDialogue(sessionId: string, turns: number, limit: number): SessionMessage[] {
    const rows = this.db.prepare(`SELECT session_id,seq,kind,role,text,time FROM messages
      WHERE session_id=? AND legacy_source_only=0 AND kind=role AND role IN ('user','assistant') ORDER BY seq DESC`).iterate(sessionId);
    const messages: SessionMessage[] = [];
    for (const row of rows) {
      const message = mapPublicMessage(row);
      if (!message) continue;
      messages.push(message);
      if ((message.role === 'user' && --turns === 0) || messages.length === limit) break;
    }
    return messages.reverse();
  }

  lastSeq(sessionId: string): number {
    const r = this.db.prepare('SELECT MAX(seq) AS m FROM messages WHERE session_id=?').get(sessionId) as any;
    return r?.m ?? 0;
  }

  // ---- links (IM ↔ session) ----
  setLink(source: string, externalId: string, sessionId: string) {
    this.db.prepare(`
      INSERT INTO links(id, source, external_id, session_id, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(source, external_id) DO UPDATE SET session_id=excluded.session_id
    `).run(crypto.randomUUID(), source, externalId, sessionId, Date.now());
  }

  getLink(source: string, externalId: string): string | null {
    const r = this.db.prepare('SELECT session_id FROM links WHERE source=? AND external_id=?').get(source, externalId) as any;
    return r?.session_id ?? null;
  }

  removeLink(source: string, externalId: string) {
    this.db.prepare('DELETE FROM links WHERE source=? AND external_id=?').run(source, externalId);
  }
}

function mapPublicMessage(r: any) {
  return publicMessage({ sessionId: r.session_id, seq: r.seq, kind: r.kind, role: r.role, text: r.text, time: r.time });
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function mapSession(r: any): SessionMeta {
  return {
    id: r.id, deviceId: r.device_id, localId: r.local_id, agent: r.agent,
    title: r.title, cwd: r.cwd, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at, lastSeq: r.last_seq,
    originator: r.originator ?? undefined,
    createdVia: r.created_via ?? undefined,
    outcome: r.outcome ?? undefined,
    controls: r.controls ? JSON.parse(r.controls) : undefined,
  };
}
