import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { publicMessage, type HistoryPage, type HistoryReadOptions, type SessionMeta, type SessionMessage, type SessionTurnResult, type SessionInput } from '../../shared/types.ts';

type Segment = readonly [file: string, fingerprint: string];
export type FileSession = SessionMeta & {
  file: string; files?: string[]; revision?: string; historyRevision?: string; segments?: Segment[]; generation?: string;
};
export type InputEvent = { type: 'question'; itemId: string; questions: SessionInput['questions'] }
  | { type: 'clear' } | { type: 'answered'; itemId: string };
export type Projection = { meta: FileSession; messages: SessionMessage[]; results?: SessionTurnResult[]; inputs?: InputEvent[] };
interface Cursor {
  id: string;
  identity: string;
  size: number;
  count: number;
  segments: Segment[];
  digest: string;
  generation: string;
}
interface Snapshot {
  stamp: string;
  cursor: Cursor;
  meta: FileSession;
  from: number;
  pending?: SessionMessage[];
  results?: SessionTurnResult[];
  inputs?: InputEvent[];
}
class HistoryChanged extends Error {}

function identity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

export function fingerprint(stat: fs.Stats): string {
  return `${identity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function samePrefix(before: Segment[], after: Segment[], length: number): boolean {
  return before.slice(0, length).every(([file, stamp], i) => after[i]?.[0] === file && after[i][1] === stamp);
}

export function isStrictSegmentAppend(before?: Segment[], after?: Segment[]): boolean {
  return Boolean(before && after && before.length < after.length && samePrefix(before, after, before.length));
}

// Compare the entire previously observed tail prefix, including same-inode rewrites
// whose new byte and event counts are both larger.
function digests(file: string, size: number, prefixSize?: number) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size || 1));
  let prefix: string | undefined;
  try {
    for (let offset = 0; ;) {
      if (offset === prefixSize) prefix = hash.copy().digest('hex');
      if (offset === size) break;
      const end = prefixSize !== undefined && offset < prefixSize ? prefixSize : size;
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (!n) throw new HistoryChanged('History changed during scan');
      hash.update(buffer.subarray(0, n));
      offset += n;
    }
    return { digest: hash.digest('hex'), prefix };
  } finally { fs.closeSync(fd); }
}

// Keep metadata across polls. Hold only unsent public messages between list() and
// readNew()/readAll(), never the provider's raw history or already-sent bodies.
export abstract class FileAdapter {
  private cache = new Map<string, Snapshot>();
  private cursors = new Map<string, Cursor>();
  private announced = new Map<string, string>();
  checkpointVersion = 0;

  protected abstract project(id: string, file: string, stat: fs.Stats, from: number, files: string[], sizes: number[]): Projection | null;

  seedGeneration(id: string, generation: string) { this.announced.set(id, generation); }

  checkpoints(): Cursor[] { return [...this.cursors.values()]; }

  restoreCheckpoints(entries: unknown) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries as Cursor[]) {
      const segments = entry?.segments;
      if (!Array.isArray(segments) || typeof segments[0]?.[0] !== 'string' ||
          typeof entry.identity !== 'string' || typeof entry.digest !== 'string' || typeof entry.id !== 'string' ||
          typeof entry.generation !== 'string' || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
          !Number.isSafeInteger(entry.count) || entry.count < 0 ||
          !segments.every(part => Array.isArray(part) && part.length === 2 && part.every(v => typeof v === 'string'))) continue;
      this.cursors.set(segments[0][0], entry);
    }
  }

  protected forgetMissing(files: Set<string>, cursorFiles = files) {
    for (const file of this.cache.keys()) if (!files.has(file)) this.cache.delete(file);
    for (const file of this.cursors.keys()) {
      if (!cursorFiles.has(file)) { this.cursors.delete(file); this.checkpointVersion++; }
    }
  }

  protected files(file: string): string[] { return [file]; }

  private snapshot(id: string, file: string, mode: 'delta' | 'live' | 'meta' | 'all' | 'history' = 'delta'): Snapshot | undefined {
    const files = this.files(file);
    const stats = files.map(f => fs.statSync(f));
    const tail = files.at(-1)!;
    const stat = stats.at(-1)!;
    const segments: Segment[] = files.map((f, i) => [f, fingerprint(stats[i])]);
    const stamp = JSON.stringify(segments);
    const cachedEntry = this.cache.get(file);
    const cached = cachedEntry?.stamp === stamp && cachedEntry.meta.localId === id ? cachedEntry : undefined;
    const observed = this.cursors.get(files[0]);
    const cursor = observed?.id === id ? observed : undefined;
    if (cached && (mode === 'meta' ||
        ((mode === 'delta' || mode === 'live') && (cached.from !== Infinity || cursor === cached.cursor)) ||
        (mode === 'all' && cached.from === 0 && cached.pending !== undefined))) return cached;
    const sameTail = !!cursor && cursor.identity === identity(stat) && cursor.size <= stat.size &&
      cursor.segments.length === segments.length && cursor.segments.at(-1)?.[0] === tail &&
      samePrefix(cursor.segments, segments, segments.length - 1);
    const sameStamp = sameTail && samePrefix(cursor.segments, segments, segments.length);
    const unchangedDigest = sameStamp ? cursor.digest : cached?.cursor.digest;
    const { digest, prefix } = unchangedDigest !== undefined && (!sameTail || sameStamp || cursor.size === stat.size)
      ? { digest: unchangedDigest, prefix: unchangedDigest } : digests(tail, stat.size, sameTail ? cursor.size : undefined);
    let continuous = !!cursor && ((sameTail && prefix === cursor.digest) || isStrictSegmentAppend(cursor.segments, segments));
    const seeded = observed ? undefined : this.announced.get(id);
    if (mode === 'history' && !continuous) throw new HistoryChanged('Session history changed; retry after the next scan');
    const delta = mode === 'delta' || mode === 'live';
    let from = mode === 'meta' ? Infinity : delta && continuous ? cursor!.count : mode === 'live' && !seeded ? Infinity : 0;
    const sizes = stats.map(part => part.size);
    let result = this.project(id, file, stat, from, files, sizes);
    if (!result) return;
    if (continuous && result.meta.lastSeq < cursor!.count) {
      continuous = false;
      // A parser can temporarily lose records while a provider rewrites a file.
      if (delta) {
        from = mode === 'live' ? Infinity : 0;
        result = this.project(id, file, stat, from, files, sizes)!;
      }
    }
    if (!files.every((part, i) => fingerprint(fs.statSync(part)) === segments[i][1])) throw new HistoryChanged('History changed during scan');
    const generation = continuous ? cursor!.generation : cached?.cursor.generation ?? seeded ?? randomUUID();
    const historyRevision = JSON.stringify([segments.slice(0, -1), tail, identity(stat)]);
    const next = { id, identity: identity(stat), size: stat.size, count: result.meta.lastSeq, segments, digest, generation };
    const entry = { stamp, cursor: next, meta: { ...result.meta, revision: stamp, historyRevision, segments, generation },
      from, pending: result.messages, results: result.results, inputs: result.inputs };
    if (mode !== 'history') this.cache.set(file, entry);
    return entry;
  }

  protected metadata(id: string, file: string, collect: boolean | 'live' = true): FileSession | undefined {
    let meta: FileSession | undefined;
    try { meta = this.snapshot(id, file, collect === 'live' ? 'live' : collect ? 'delta' : 'meta')?.meta; }
    catch (error) {
      if (!(error instanceof HistoryChanged) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const cached = this.cache.get(file)?.meta;
      if (cached?.localId === id) meta = cached;
    }
    if (!meta) return;
    const stale = Date.now() - meta.updatedAt >= 60_000;
    return { ...meta, status: meta.status === 'running' && stale ? 'idle' : meta.status };
  }

  private advance(entry: Snapshot) {
    const key = entry.cursor.segments[0][0];
    const current = this.cursors.get(key);
    if (current?.generation === entry.cursor.generation && current.count === entry.cursor.count &&
        samePrefix(current.segments, entry.cursor.segments, entry.cursor.segments.length) &&
        current.segments.length === entry.cursor.segments.length) return;
    this.cursors.set(key, entry.cursor);
    this.announced.delete(entry.cursor.id);
    this.checkpointVersion++;
  }

  private fromRevision(id: string, file: string, revision: string) {
    const entry = this.cache.get(file);
    if (entry?.stamp !== revision || entry.meta.localId !== id) throw new Error('Session scan expired');
    return entry;
  }

  private consume(id: string, file: string, all: boolean, revision?: string) {
    const entry = revision === undefined ? this.snapshot(id, file, all ? 'all' : 'delta') : this.fromRevision(id, file, revision);
    if (!entry || !entry.pending) return [];
    const messages = entry.pending;
    entry.pending = undefined;
    // Use the stamp captured before parsing: a concurrent append must be seen next poll.
    this.advance(entry);
    return messages;
  }

  readAll(id: string, file: string): SessionMessage[] { return this.consume(id, file, true); }
  readNew(id: string, file: string, revision?: string): SessionMessage[] { return this.consume(id, file, false, revision); }

  discard(id: string, file: string, revision?: string) {
    const entry = revision === undefined ? this.snapshot(id, file, 'meta') : this.fromRevision(id, file, revision);
    if (!entry) return;
    entry.pending = undefined;
    entry.results = undefined;
    entry.inputs = undefined;
    this.advance(entry);
  }

  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions): HistoryPage {
    const entry = this.snapshot(id, file, 'history');
    if (!entry || entry.meta.generation !== generation) throw new Error('Session history changed; retry after the next scan');
    return dialoguePage(entry.pending!, generation, entry.meta.lastSeq, options);
  }

  takeInputs(file: string): InputEvent[] {
    const entry = this.cache.get(file);
    const inputs = entry?.inputs ?? [];
    if (entry) entry.inputs = undefined;
    return inputs;
  }

  takeResults(file: string): SessionTurnResult[] {
    const entry = this.cache.get(file);
    const results = entry?.results ?? [];
    if (entry) entry.results = undefined;
    return results;
  }
}

export function dialoguePage(rows: SessionMessage[], generation: string, throughSeq: number, options: HistoryReadOptions): HistoryPage {
  const { beforeSeq, fromSeq, limit = 24 } = options;
  const dialogue = rows.filter(m => (m.role === 'user' || m.role === 'assistant') && m.kind === m.role)
    .map(publicMessage).filter(m => m !== null);
  const matching = dialogue.filter(m => (beforeSeq === undefined || m.seq < beforeSeq) && (fromSeq === undefined || m.seq > fromSeq));
  let messages: SessionMessage[];
  if (fromSeq !== undefined) messages = matching.slice(0, limit);
  else if (beforeSeq !== undefined) messages = matching.slice(-limit);
  else {
    let turns = 4, start = matching.length;
    while (start > 0 && matching.length - start < Math.min(limit, 24)) {
      if (matching[--start].role === 'user' && --turns === 0) break;
    }
    messages = matching.slice(start);
  }
  const hasMore = matching.length > messages.length;
  const nextBeforeSeq = fromSeq === undefined && hasMore ? messages[0]?.seq : undefined;
  return { messages, generation, throughSeq, hasMore, nextBeforeSeq };
}

export function publicText(content: unknown, blockType: string, userInput = false): string {
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === blockType && typeof block.text === 'string' && (!userInput || !injectedText(block.text)))
    .map(block => block.text).join('\n');
}

export function injectedText(text: string): boolean {
  return /^\s*(?:#\s*(?:AGENTS\.md|Files mentioned|INSTRUCTIONS)\b|<\s*(?:INSTRUCTIONS|system(?:[-_][\w-]+)?|environment_context|permissions instructions|developer(?:_instructions)?|turn_aborted|skill(?:_content)?|subagent_notification|user_instructions|collaboration_mode|send_user_message_question_reply)\b)/i.test(text);
}
