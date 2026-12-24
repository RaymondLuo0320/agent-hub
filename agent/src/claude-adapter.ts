import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { publicMessage, type HistoryPage, type HistoryReadOptions, type SessionMessage } from '../../shared/types.ts';
import { fingerprint, injectedText, type FileSession } from './adapter-projection.ts';

const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 8 * 1024;
const ANCHOR_BYTES = 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;
const changed = () => new Error('Session history changed; retry after the next scan');
const identity = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Cursor {
  id: string;
  file: string;
  identity: string;
  stamp: string;
  size: number;
  head: string;
  tail: string;
  generation: string;
}

interface Snapshot {
  cursor: Cursor;
  meta: FileSession;
  customTitle?: string;
  prompt?: string;
}

function bytesAt(fd: number, start: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const n = fs.readSync(fd, bytes, offset, length - offset, start + offset);
    if (!n) throw changed();
    offset += n;
  }
  return bytes;
}

function tailAt(fd: number, size: number, length: number): Buffer {
  return bytesAt(fd, Math.max(0, size - length), Math.min(length, size));
}

function matchesPrefix(fd: number, cursor: Cursor, head?: Buffer): boolean {
  const length = Math.min(cursor.size, HEAD_BYTES);
  return hash(head ? head.subarray(0, length) : bytesAt(fd, 0, length)) === cursor.head &&
    hash(tailAt(fd, cursor.size, ANCHOR_BYTES)) === cursor.tail;
}

function parse(bytes: Buffer): any {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { return null; }
}

function* sampleRows(bytes: Buffer, brokenStart: boolean) {
  let start = brokenStart ? bytes.indexOf(NEWLINE) + 1 : 0;
  if (brokenStart && start === 0) return;
  for (let end; (end = bytes.indexOf(NEWLINE, start)) !== -1; start = end + 1) {
    const row = parse(bytes.subarray(start, end));
    if (row) yield row;
  }
}

const privateTag = /<\s*\/?\s*(?:task[-_]notification|teammate[-_]message|thinking|analysis|tool[-_](?:use|call|result|output)|command[-_](?:name|message|args)|local[-_]command[-_](?:caveat|stdout|stderr)|bash[-_](?:input|stdout|stderr))\b/i;
const internal = (row: any): boolean =>
  Boolean(row?.isSidechain || row?.isMeta || row?.isCompactSummary || row?.isVirtual || row?.isApiErrorMessage);

function visibleText(text: unknown, role: 'user' | 'assistant'): string {
  if (typeof text !== 'string' || !text.trim() || privateTag.test(text) || injectedText(text)) return '';
  return publicMessage({ sessionId: '', seq: 0, time: 0, kind: role, role, text })?.text ?? '';
}

function dialogue(row: any, id: string, seq: number, fallbackTime: number): SessionMessage | null {
  const role = row?.type;
  if ((role !== 'user' && role !== 'assistant') || internal(row) || row.message?.role !== role) return null;
  const content = row.message.content;
  const text = Array.isArray(content)
    ? content.flatMap(block => {
      const text = block?.type === 'text' ? visibleText(block.text, role) : '';
      return text ? [text] : [];
    }).join('\n')
    : visibleText(content, role);
  if (!text) return null;
  return publicMessage({ sessionId: id, seq, time: Date.parse(row.timestamp) || fallbackTime, kind: role, role, text });
}

function timestamp(row: any): number | undefined {
  return typeof row.timestamp === 'string' ? Date.parse(row.timestamp) || undefined : undefined;
}

function listDir(dir: string): fs.Dirent[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function* backwards(fd: number, end: number) {
  let lineEnd: number | undefined;
  // A newline ends the previous record. A truncated record at EOF never acquires a sequence.
  for (let offset = end; offset > 0;) {
    const start = Math.max(0, offset - CHUNK_BYTES);
    const chunk = bytesAt(fd, start, offset - start);
    for (let i = chunk.lastIndexOf(NEWLINE); i >= 0; i = i ? chunk.lastIndexOf(NEWLINE, i - 1) : -1) {
      const boundary = start + i + 1;
      if (lineEnd !== undefined && lineEnd - boundary <= MAX_RECORD_BYTES) yield [boundary, lineEnd] as const;
      lineEnd = boundary;
    }
    offset = start;
  }
  if (lineEnd !== undefined && lineEnd <= MAX_RECORD_BYTES) yield [0, lineEnd] as const;
}

function* forwards(fd: number, from: number, end: number) {
  if (from >= end) return;
  let start: number | undefined = from;
  if (from > 0) {
    const probeStart = Math.max(0, from - MAX_RECORD_BYTES);
    // Usually the cursor is just after a newline; look farther back only for a partial write.
    for (let edge = from; edge > probeStart;) {
      const left = Math.max(probeStart, edge - CHUNK_BYTES);
      const i = bytesAt(fd, left, edge - left).lastIndexOf(NEWLINE);
      if (i >= 0) { start = left + i + 1; break; }
      edge = left;
      if (left === probeStart) start = left === 0 ? 0 : undefined;
    }
  }
  for (let offset = from; offset < end;) {
    const chunk = bytesAt(fd, offset, Math.min(CHUNK_BYTES, end - offset));
    for (let i = chunk.indexOf(NEWLINE); i >= 0; i = chunk.indexOf(NEWLINE, i + 1)) {
      const boundary = offset + i + 1;
      if (start !== undefined && boundary - start <= MAX_RECORD_BYTES) yield [start, boundary] as const;
      start = boundary;
    }
    offset += chunk.length;
  }
}

export function claudeProjectsRoot() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

export class ClaudeAdapter {
  readonly name = 'claude-code';
  checkpointVersion = 0;
  private snapshots = new Map<string, Snapshot>();
  private cursors = new Map<string, Cursor>();
  private seeded = new Map<string, string>();
  private ambiguous = new Set<string>();
  private root: string;

  constructor(root = claudeProjectsRoot()) { this.root = root; }

  checkpoints(): Cursor[] { return [...this.cursors.values()]; }
  restoreCheckpoints(entries: unknown) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries as Cursor[]) {
      if (entry && Number.isSafeInteger(entry.size) && entry.size >= 0 &&
          [entry.id, entry.file, entry.stamp, entry.identity, entry.head, entry.tail, entry.generation].every(v => typeof v === 'string')) {
        this.cursors.set(entry.id, entry);
      }
    }
  }
  seedGeneration(id: string, generation: string) { this.seeded.set(id, generation); }
  unseedGeneration(id: string) { this.seeded.delete(id); }
  isAmbiguous(id: string) { return this.ambiguous.has(id); }

  list(_collect?: (localId: string) => boolean): FileSession[] {
    const files = new Map<string, { file: string; stat: fs.Stats }>();
    const ambiguous = new Set<string>();
    for (const project of listDir(this.root)) {
      if (!project.isDirectory()) continue;
      const dir = path.join(this.root, project.name);
      for (const entry of listDir(dir)) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const id = path.basename(entry.name, '.jsonl');
        if (!id) continue;
        const file = path.join(dir, entry.name);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const prev = files.get(id);
        if (prev) ambiguous.add(id);
        if (!prev || prev.stat.mtimeMs < stat.mtimeMs || (prev.stat.mtimeMs === stat.mtimeMs && file < prev.file)) {
          files.set(id, { file, stat });
        }
      }
    }
    for (const id of this.snapshots.keys()) if (!files.has(id)) this.snapshots.delete(id);
    for (const id of this.cursors.keys()) {
      if (!files.has(id)) { this.cursors.delete(id); this.checkpointVersion++; }
    }
    const result: FileSession[] = [];
    for (const [id, { file, stat }] of files) {
      let snapshot = this.snapshots.get(id);
      const stamp = fingerprint(stat);
      if (snapshot?.cursor.file !== file || snapshot.cursor.stamp !== stamp) {
        try {
          snapshot = this.inspect(id, file, stat, stamp, snapshot);
          this.snapshots.set(id, snapshot);
        } catch { /* The file changed between discovery and sampling. */ }
      }
      if (snapshot) result.push({ ...snapshot.meta });
    }
    this.ambiguous = ambiguous;
    return result;
  }

  private inspect(id: string, file: string, stat: fs.Stats, stamp: string, cached?: Snapshot): Snapshot {
    const fd = fs.openSync(file, 'r');
    try {
      if (fingerprint(fs.fstatSync(fd)) !== stamp) throw changed();
      const head = bytesAt(fd, 0, Math.min(stat.size, HEAD_BYTES));
      const tail = stat.size <= head.length ? head : tailAt(fd, stat.size, TAIL_BYTES + 1);
      const previous = cached?.cursor ?? this.cursors.get(id);
      const sameFile = previous?.file === file && previous.identity === identity(stat);
      // Compare the head and the old end on growth without hashing the entire previous transcript.
      const continuous = sameFile && (previous.stamp === stamp ||
        stat.size > previous.size && matchesPrefix(fd, previous, head));
      const generation = continuous ? previous.generation : (!previous && this.seeded.get(id)) || randomUUID();
      let cwd = continuous ? cached?.meta.cwd : undefined;
      let createdAt = continuous ? cached?.meta.createdAt : undefined;
      let customTitle = continuous ? cached?.customTitle : undefined;
      let prompt = continuous ? cached?.prompt : undefined;
      const fallbackCwd = `Claude Code/${path.basename(path.dirname(file))}`;
      if (cwd === fallbackCwd) cwd = undefined;
      const readMain = (row: any) => {
        if (internal(row) || (row?.type !== 'user' && row?.type !== 'assistant')) return;
        if (!cwd && typeof row.cwd === 'string' && row.cwd.trim()) cwd = row.cwd;
        createdAt ??= timestamp(row);
        if (!prompt && row.type === 'user') prompt = dialogue(row, id, 0, stat.mtimeMs)?.text.trim().slice(0, 60);
      };
      const read = (region: Buffer, brokenStart: boolean) => {
        for (const row of sampleRows(region, brokenStart)) {
          if (row.type === 'custom-title') {
            if (internal(row)) continue;
            const title = visibleText(row.customTitle, 'user');
            if (title) customTitle = title.trim().slice(0, 120);
          } else readMain(row);
        }
      };
      if (tail === head || !continuous || !cached || !prompt || !cwd) read(head, false);
      if (tail !== head) read(tail, true);
      if (!cwd && stat.size > head.length) {
        // The samples can miss the first turn. Complete records only, starting after the sampled lines.
        const start = head.lastIndexOf(NEWLINE) + 1;
        for (const [from, end] of forwards(fd, start, Math.min(stat.size, start + MAX_RECORD_BYTES))) {
          readMain(parse(bytesAt(fd, from, end - from - 1)));
          if (cwd) break;
        }
      }
      if (fingerprint(fs.fstatSync(fd)) !== stamp) throw changed();
      const cursor = { id, file, identity: identity(stat), stamp, size: stat.size, head: hash(head),
        tail: hash(tail.subarray(-ANCHOR_BYTES)), generation };
      // The file size is a high-water mark, even while its last record is unfinished.
      const meta: FileSession = { id: '', deviceId: '', localId: id, agent: this.name, file, revision: stamp, generation,
        title: customTitle || prompt || id.slice(0, 8), cwd: cwd || fallbackCwd, status: 'idle',
        createdAt: createdAt ?? (stat.birthtimeMs || stat.mtimeMs), updatedAt: stat.mtimeMs, lastSeq: stat.size };
      return { cursor, meta, customTitle, prompt };
    } finally { fs.closeSync(fd); }
  }

  private snapshot(id: string, file: string, revision?: string): Snapshot {
    const found = this.snapshots.get(id);
    if (!found || found.cursor.file !== file || (revision !== undefined && found.cursor.stamp !== revision)) throw changed();
    return found;
  }

  private advance(cursor: Cursor) {
    const previous = this.cursors.get(cursor.id);
    if (previous?.stamp === cursor.stamp && previous.generation === cursor.generation) return;
    this.cursors.set(cursor.id, cursor);
    this.seeded.delete(cursor.id);
    this.checkpointVersion++;
  }

  private read<T>(cursor: Cursor, fn: (fd: number) => T): T {
    const fd = fs.openSync(cursor.file, 'r');
    try {
      const matches = (stat: fs.Stats) => identity(stat) === cursor.identity &&
        (fingerprint(stat) === cursor.stamp || stat.size > cursor.size && matchesPrefix(fd, cursor));
      const first = fs.fstatSync(fd);
      if (!matches(first)) throw changed();
      const result = fn(fd);
      const last = fs.fstatSync(fd);
      if (fingerprint(last) !== fingerprint(first) && !matches(last)) throw changed();
      return result;
    } finally { fs.closeSync(fd); }
  }

  private *messages(fd: number, snapshot: Snapshot, spans: Iterable<readonly [number, number]>) {
    for (const [start, end] of spans) {
      const row = dialogue(parse(bytesAt(fd, start, end - start - 1)), snapshot.cursor.id, end, snapshot.meta.updatedAt);
      if (row) yield row;
    }
  }

  discard(id: string, file: string, revision?: string) { this.advance(this.snapshot(id, file, revision).cursor); }
  takeResults(_file: string): [] { return []; }

  verify(id: string, file: string, revision?: string) {
    this.read(this.snapshot(id, file, revision).cursor, () => {});
  }

  readNew(id: string, file: string, revision?: string): SessionMessage[] {
    const snapshot = this.snapshot(id, file, revision);
    const { cursor } = snapshot;
    const previous = this.cursors.get(id);
    const start = previous?.generation === cursor.generation ? previous.size
      : !previous && this.seeded.get(id) === cursor.generation ? 0 : cursor.size;
    const messages = start < cursor.size
      ? this.read(cursor, fd => [...this.messages(fd, snapshot, forwards(fd, start, cursor.size))])
      : [];
    this.advance(cursor);
    return messages;
  }

  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions): HistoryPage {
    const snapshot = this.snapshot(id, file);
    const { cursor } = snapshot;
    if (cursor.generation !== generation) throw changed();
    const { beforeSeq, fromSeq, limit = 24 } = options;
    return this.read(cursor, fd => {
      const latest = beforeSeq === undefined && fromSeq === undefined;
      const count = latest ? Math.min(limit, 24) : limit;
      const start = Math.min(fromSeq ?? 0, cursor.size);
      const end = Math.min(beforeSeq === undefined ? cursor.size : Math.max(0, beforeSeq - 1), cursor.size);
      const rows = this.messages(fd, snapshot, fromSeq === undefined ? backwards(fd, end) : forwards(fd, start, end));
      const messages: SessionMessage[] = [];
      let hasMore = false, turns = 4;
      for (const row of rows) {
        if (messages.length === count || (latest && turns === 0)) { hasMore = true; break; }
        messages.push(row);
        if (row.role === 'user') turns--;
      }
      if (fromSeq === undefined) messages.reverse();
      return { messages, generation, throughSeq: cursor.size, hasMore,
        nextBeforeSeq: hasMore && fromSeq === undefined ? messages[0]?.seq : undefined };
    });
  }
}
