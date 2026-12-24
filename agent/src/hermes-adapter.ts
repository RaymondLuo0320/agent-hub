import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { publicMessage, type HistoryPage, type HistoryReadOptions, type SessionMessage, type SessionTurnResult } from '../../shared/types.ts';
import { injectedText, type FileSession } from './adapter-projection.ts';

const require = createRequire(import.meta.url);
const changed = () => new Error('Session history changed; retry after the next scan');
const indexSql = `
  SELECT s.id, s.source, s.cwd, s.git_repo_root, s.title, s.started_at, s.ended_at,
    (SELECT id FROM messages WHERE session_id = s.id AND active = 1 ORDER BY id LIMIT 1) AS first_id,
    m.id AS last_id, m.timestamp AS last_time
  FROM sessions s
  LEFT JOIN messages m ON m.id = (
    SELECT id FROM messages WHERE session_id = s.id AND active = 1 ORDER BY id DESC LIMIT 1
  )
  WHERE COALESCE(s.archived, 0) = 0`;
const sessionSql = `${indexSql} AND s.id = ?`;
const boundary = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
  ? Math.round(value < 100_000_000_000 ? value * 1000 : value) : 0;

interface Cursor {
  id: string;
  identity: string;
  first: number;
  last: number;
  generation: string;
}

interface Snapshot {
  cursor: Cursor;
  meta: FileSession;
  cwd?: string;
}

interface Source {
  identity: string;
  stamp: string;
  walBytes: number;
}

function stat(file: string) {
  try { return fs.statSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

const identity = (info: fs.Stats) => `${info.dev}:${info.ino}:${info.birthtimeMs}`;
const revision = (info: fs.Stats) => `${identity(info)}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

type DialogueRole = 'user' | 'assistant';

function textBlocks(value: unknown, role: DialogueRole) {
  return (Array.isArray(value) ? value : [value]).flatMap(part => {
    if (!part || typeof part.text !== 'string' || !['text', role === 'user' ? 'input_text' : 'output_text'].includes(part.type)) return [];
    return visibleText(part.text, role) ? [part.text] : [];
  }).join('\n');
}

function textFor(content: unknown, role: DialogueRole): string {
  if (typeof content !== 'string') return '';
  const raw = content.trim();
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let value;
    try { value = JSON.parse(raw); } catch { /* Ordinary text may begin with a bracket. */ }
    if (value && typeof value === 'object') {
      // A provider object is never plain dialogue, even if it has no `type`.
      // Only project known public text blocks from structured content.
      if (value.type === 'message' && (value.role === undefined || value.role === role)) {
        return textBlocks(value.content, role);
      }
      return textBlocks(value, role);
    }
  }
  return visibleText(content, role) ? content : '';
}

function visibleText(text: string, role: DialogueRole) {
  return !!text.trim() && !injectedText(text) &&
    !/<\/?(?:thinking|analysis|tool[-_](?:calls?|results?)|task[-_]notification|teammate[-_]message|memory[-_](?:context|reminder))\b/i.test(text) &&
    !!publicMessage({ sessionId: '', seq: 0, time: 0, kind: role, role, text });
}

export function hermesStateFile() { return path.join(os.homedir(), '.hermes', 'state.db'); }

function realDirectory(cwd: string) {
  if (!path.isAbsolute(cwd)) return;
  try { if (fs.statSync(cwd).isDirectory()) return fs.realpathSync.native(cwd); }
  catch { /* The worktree may have been moved or deleted. */ }
}

export interface HermesTarget {
  id: string;
  generation: string;
  cwd: string;
  directory: string;
  profile: string;
  startSeq: number;
}

interface VerifiedTurn {
  startSeq: number;
  seq: number;
  messages: SessionMessage[];
}

function resumeLineage(db: DatabaseSync) {
  const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(row => row.name));
  if (!['parent_session_id', 'end_reason', 'model_config'].every(name => columns.has(name))) return;
  const compression = new Set<string>();
  const latestChild = new Map<string, { id: string; hasMessages: boolean }>();
  // Match the first hop(s) Hermes may follow, without reading transcript bodies.
  for (const row of db.prepare(`
    SELECT child.id, child.parent_session_id, parent.end_reason,
      EXISTS (SELECT 1 FROM messages WHERE session_id = child.id LIMIT 1) AS has_messages
    FROM sessions child JOIN sessions parent ON parent.id = child.parent_session_id
    WHERE COALESCE(child.source, '') != 'tool' AND
      CASE WHEN json_valid(COALESCE(child.model_config, '{}')) THEN
        json_extract(COALESCE(child.model_config, '{}'), '$._branched_from') IS NULL AND
        json_extract(COALESCE(child.model_config, '{}'), '$._delegate_from') IS NULL
      ELSE 1 END
    ORDER BY child.started_at DESC, child.id DESC
  `).iterate()) {
    if (typeof row.id !== 'string' || typeof row.parent_session_id !== 'string') continue;
    const parent = row.parent_session_id;
    if (!latestChild.has(parent)) latestChild.set(parent, { id: row.id, hasMessages: !!row.has_messages });
    if (row.end_reason === 'compression' && row.id !== parent) compression.add(parent);
  }
  return (id: string) => {
    if (compression.has(id)) return true;
    const seen = new Set([id]);
    let current = id;
    // Hermes's fallback walks up to 32 nodes, preferring the deepest with any messages.
    for (let depth = 1; depth < 32; depth++) {
      const child = latestChild.get(current);
      if (!child || seen.has(child.id)) return false;
      if (child.hasMessages) return true;
      seen.add(child.id);
      current = child.id;
    }
    return false;
  };
}

export class HermesAdapter {
  name = 'hermes';
  checkpointVersion = 0;
  private file: string;
  private sourceStamp?: string;
  private snapshots = new Map<string, Snapshot>();
  private cursors = new Map<string, Cursor>();
  private pendingWatches = new Map<string, Cursor>();
  private announced = new Map<string, string>();
  private watched = new Set<string>();
  private writes = false;

  constructor(file = hermesStateFile()) { this.file = path.resolve(file); }

  seedGeneration(id: string, generation: string) { this.announced.set(id, generation); }

  checkpoints() { return [...this.cursors.values()]; }

  restoreCheckpoints(entries: unknown) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries as Cursor[]) {
      if (typeof entry?.id !== 'string' || typeof entry.identity !== 'string' || typeof entry.generation !== 'string' ||
          boundary(entry.first) !== entry.first || boundary(entry.last) !== entry.last || entry.first > entry.last) continue;
      this.cursors.set(entry.id, entry);
    }
  }

  private source(): Source | undefined {
    const main = stat(this.file);
    if (!main?.isFile()) return;
    const wal = stat(`${this.file}-wal`);
    return { identity: identity(main), stamp: `${revision(main)}|${wal ? revision(wal) : ''}`, walBytes: wal?.size ?? 0 };
  }

  private read<T>(source: Source, query: (db: DatabaseSync) => T, still = false): T {
    let immutable = false;
    if (!source.walBytes) {
      const fd = fs.openSync(this.file, 'r');
      try {
        const header = Buffer.alloc(20);
        // A closed WAL database can retain WAL mode in its header. A normal
        // read-only SQLite connection can create sidecars on that idle file.
        immutable = fs.readSync(fd, header, 0, header.length, 0) === header.length && header[18] === 2 && header[19] === 2;
      } finally { fs.closeSync(fd); }
    }
    if (source.walBytes && !stat(`${this.file}-shm`)) throw changed();
    const uri = pathToFileURL(this.file);
    uri.searchParams.set('mode', 'ro');
    if (immutable) uri.searchParams.set('immutable', '1');
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec('BEGIN');
      const result = query(db);
      db.exec('COMMIT');
      const after = this.source();
      if (after?.identity !== source.identity || ((immutable || still) && after.stamp !== source.stamp)) throw changed();
      return result;
    } finally { db.close(); }
  }

  private position(id: string, source: Source, row: Record<string, unknown>) {
    return { id, identity: source.identity, first: boundary(row.first_id), last: boundary(row.last_id) };
  }

  private continuous(db: DatabaseSync, old: Cursor, next: Omit<Cursor, 'generation'>) {
    if (old.identity !== next.identity || old.last > next.last) return false;
    if (!old.first) return true;
    if (old.first !== next.first) return false;
    if (old.last === next.last) return true;
    // Compaction can retire a previous tail and append higher IDs in one commit.
    return !!db.prepare('SELECT 1 FROM messages WHERE id = ? AND session_id = ? AND active = 1').get(old.last, old.id);
  }

  list(collect?: (id: string) => boolean, writes = false): FileSession[] {
    const source = this.source();
    if (source?.stamp !== this.sourceStamp || writes !== this.writes) {
      const snapshots = source ? this.read(source, db => {
        const next = new Map<string, Snapshot>();
        const redirects = writes ? resumeLineage(db) : undefined;
        for (const row of db.prepare(indexSql).iterate()) {
          const id = typeof row.id === 'string' ? row.id : '';
          if (!id) continue;
          const position = this.position(id, source, row);
          const old = this.snapshots.get(id)?.cursor ?? this.cursors.get(id);
          const generation = old && this.continuous(db, old, position) ? old.generation : (!old && this.announced.get(id)) || randomUUID();
          const cursor = { ...position, generation };
          const sourceName = string(row.source) || 'local';
          const title = string(row.title);
          const cwd = string(row.cwd) || string(row.git_repo_root) || `hermes://${sourceName}`;
          const createdAt = time(row.started_at);
          const canResume = redirects && row.source === 'cli' && typeof row.cwd === 'string' &&
            path.isAbsolute(row.cwd) && row.cwd === cwd && id === id.trim() && !id.startsWith('-') && !redirects(id);
          next.set(id, { cursor, ...(canResume ? { cwd } : {}), meta: {
            file: this.file, id: '', deviceId: '', localId: id, agent: this.name,
            title: visibleText(title, 'user') ? title : `Hermes (${sourceName})`, cwd, status: 'idle',
            createdAt, updatedAt: Math.max(createdAt, time(row.ended_at), time(row.last_time)),
            lastSeq: cursor.last, revision: `${generation}:${cursor.last}`, generation,
          } });
        }
        return next;
      }) : new Map<string, Snapshot>();
      for (const id of this.cursors.keys()) {
        if (!snapshots.has(id)) { this.cursors.delete(id); this.checkpointVersion++; }
      }
      for (const id of this.pendingWatches.keys()) {
        if (!snapshots.has(id)) this.pendingWatches.delete(id);
      }
      this.snapshots = snapshots;
      this.sourceStamp = source?.stamp;
      this.writes = writes;
    }
    this.watched.clear();
    return [...this.snapshots.values()].map(({ meta }) => {
      if (collect?.(meta.localId)) this.watched.add(meta.localId);
      return { ...meta };
    });
  }

  sendTarget(row: FileSession, directoryFor = realDirectory): HermesTarget | undefined {
    const snapshot = this.snapshots.get(row.localId);
    if (!snapshot?.cwd || snapshot.meta.revision !== row.revision || snapshot.meta.cwd !== row.cwd) return;
    const directory = directoryFor(snapshot.cwd);
    if (!directory) return;
    return { id: row.localId, generation: snapshot.cursor.generation, cwd: snapshot.cwd, directory,
      profile: path.dirname(this.file), startSeq: snapshot.cursor.last + 1 };
  }

  projectDirectories() {
    const directories = new Map<string, string | undefined>();
    return (cwd: string) => {
      if (!directories.has(cwd)) directories.set(cwd, realDirectory(cwd));
      return directories.get(cwd);
    };
  }

  verifySendTarget(target: HermesTarget, row: FileSession) {
    const { cursor } = this.snapshot(target.id, row.file, row.revision);
    this.readSession(cursor, (db, current, session) => {
      if (cursor.generation !== target.generation || current.last + 1 !== target.startSeq ||
          session.source !== 'cli' || session.cwd !== target.cwd || realDirectory(target.cwd) !== target.directory ||
          resumeLineage(db)?.(target.id) !== false) throw changed();
    }, true);
  }

  establishCreated(target: HermesTarget, row: FileSession, owner: string) {
    const { cursor } = this.snapshot(target.id, row.file, row.revision);
    this.readSession(cursor, (db, current, session) => {
      if (cursor.generation !== target.generation || cursor.last !== 0 || current.last !== 0 ||
          session.source !== 'cli' || session.cwd !== target.cwd || realDirectory(target.cwd) !== target.directory ||
          resumeLineage(db)?.(target.id) !== false ||
          db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(target.id)?.user_id !== owner ||
          db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(target.id)) throw changed();
    });
    this.advance(cursor);
  }

  verifyTurn(target: HermesTarget, row: FileSession, text: string): VerifiedTurn | undefined {
    const { cursor } = this.snapshot(target.id, row.file, row.revision);
    if (cursor.generation !== target.generation || cursor.last < target.startSeq) return;
    return this.readSession(cursor, (db, _current, session) => {
      if (session.source !== 'cli' || session.cwd !== target.cwd || realDirectory(target.cwd) !== target.directory) return;
      const normalize = (value: string) => value.replace(/\r\n/g, '\n').trim();
      const expected = normalize(text);
      const messages: SessionMessage[] = [];
      let matchingTurn = false;
      for (const { role, message } of this.dialogue(db, target.id, target.startSeq - 1, cursor.last, false)) {
        if (role === 'user') {
          matchingTurn = false;
          if (!message || normalize(message.text ?? '') !== expected) continue;
          if (messages.length) return; // More than one matching prompt cannot be attributed.
          matchingTurn = true;
          messages.push(message);
        } else if (matchingTurn && message) messages.push(message);
      }
      if (messages.length > 1) return { startSeq: messages[0].seq, seq: messages.at(-1)!.seq, messages };
    });
  }

  takeVerifiedTurn(id: string, file: string, version: string | undefined, turn: VerifiedTurn) {
    const { cursor } = this.snapshot(id, file, version);
    const previous = this.pendingWatches.get(id) ?? this.cursors.get(id);
    this.advance(cursor);
    if (!this.watched.has(id) || previous?.generation !== cursor.generation) return [];
    return turn.messages.filter(message => message.seq > previous.last);
  }

  private snapshot(id: string, file: string, version?: string) {
    const entry = this.snapshots.get(id);
    if (!entry || file !== this.file || (version !== undefined && entry.meta.revision !== version)) throw new Error('Session scan expired');
    return entry;
  }

  private advance(cursor: Cursor) {
    this.pendingWatches.delete(cursor.id);
    const old = this.cursors.get(cursor.id);
    if (old?.last === cursor.last && old.generation === cursor.generation) return;
    this.cursors.set(cursor.id, cursor);
    this.announced.delete(cursor.id);
    this.checkpointVersion++;
  }

  discard(id: string, file: string, version?: string) { this.advance(this.snapshot(id, file, version).cursor); }

  deferWatchBoundary(id: string, file: string, version?: string) {
    this.pendingWatches.set(id, this.snapshot(id, file, version).cursor);
  }

  readNew(id: string, file: string, version?: string): SessionMessage[] {
    const { cursor } = this.snapshot(id, file, version);
    const previous = this.pendingWatches.get(id) ?? this.cursors.get(id);
    if (!this.watched.has(id) || previous?.generation !== cursor.generation || previous.last === cursor.last) {
      this.advance(cursor);
      return [];
    }
    const messages = this.readSession(cursor, (db, current) => {
      if (current.last < cursor.last || !this.continuous(db, previous, current)) throw changed();
      return [...this.messages(db, id, previous.last, cursor.last, false)];
    });
    this.advance(cursor);
    return messages;
  }

  takeResults(_file: string): SessionTurnResult[] { return []; }

  private readSession<T>(cursor: Cursor, query: (db: DatabaseSync, current: Omit<Cursor, 'generation'>, row: Record<string, unknown>) => T,
    still = false) {
    const source = this.source();
    if (!source) throw changed();
    return this.read(source, db => {
      const row = db.prepare(sessionSql).get(cursor.id);
      if (!row) throw changed();
      const position = this.position(cursor.id, source, row);
      if (!this.continuous(db, cursor, position)) throw changed();
      return query(db, position, row);
    }, still);
  }

  private *dialogue(db: DatabaseSync, id: string, from: number, through: number, backwards: boolean) {
    const statement = db.prepare(`SELECT id, role, content, timestamp FROM messages
      WHERE session_id = ? AND active = 1 AND id > ? AND id <= ? AND role IN ('user', 'assistant')
      ORDER BY id ${backwards ? 'DESC' : 'ASC'}`);
    for (const row of statement.iterate(id, from, through)) {
      const role = row.role === 'user' ? 'user' : 'assistant';
      const text = textFor(row.content, role);
      const message = text ? publicMessage({ sessionId: id, seq: boundary(row.id), time: time(row.timestamp), kind: role, role, text }) : null;
      yield { role, message };
    }
  }

  private *messages(db: DatabaseSync, id: string, from: number, through: number, backwards: boolean) {
    for (const { message } of this.dialogue(db, id, from, through, backwards)) if (message) yield message;
  }

  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions): HistoryPage {
    const { cursor } = this.snapshot(id, file);
    if (generation !== cursor.generation) throw changed();
    return this.historyPage(cursor, options);
  }

  readConfirmedHistory(id: string, options: HistoryReadOptions): HistoryPage {
    const cursor = this.cursors.get(id);
    if (!cursor) throw changed();
    return this.historyPage(cursor, options, cursor.last);
  }

  private historyPage(cursor: Cursor, options: HistoryReadOptions, confirmedThrough?: number): HistoryPage {
    return this.readSession(cursor, (db, current) => {
      const { beforeSeq, fromSeq } = options;
      const recent = beforeSeq === undefined && fromSeq === undefined;
      const limit = recent ? Math.min(options.limit ?? 24, 24) : options.limit ?? 24;
      const backwards = fromSeq === undefined;
      const throughSeq = confirmedThrough ?? current.last;
      const upper = beforeSeq === undefined ? throughSeq : Math.min(throughSeq, beforeSeq - 1);
      const messages: SessionMessage[] = [];
      let turns = 4;
      let hasMore = false;
      for (const message of this.messages(db, cursor.id, fromSeq ?? 0, upper, backwards)) {
        if (messages.length >= limit || (recent && turns === 0)) { hasMore = true; break; }
        messages.push(message);
        if (message.role === 'user') turns--;
      }
      if (backwards) messages.reverse();
      return { messages, generation: cursor.generation, throughSeq, hasMore,
        nextBeforeSeq: backwards && hasMore ? messages[0]?.seq : undefined };
    });
  }
}
