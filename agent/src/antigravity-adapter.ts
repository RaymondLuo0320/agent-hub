import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type { SessionMessage, SessionStatus, SessionTurnResult, TurnOutcome } from '../../shared/types.ts';
import { FileAdapter, fingerprint, injectedText, type FileSession, type Projection } from './adapter-projection.ts';

const require = createRequire(import.meta.url);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AntigravitySource = 'app' | 'ide';

export interface AntigravitySummaryEntry {
  id: string;
  title: string;
  cwd: string;
  status: string;
  updatedAt: number;
}

export interface AntigravityTranscriptRow {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: unknown;
  tool_calls?: unknown;
}

export function antigravityAppHome(): string {
  return process.env.AGENTHUB_ANTIGRAVITY_HOME?.trim() || path.join(os.homedir(), '.gemini', 'antigravity');
}

export function antigravityIdeHome(): string {
  return process.env.AGENTHUB_ANTIGRAVITY_IDE_HOME?.trim() || path.join(os.homedir(), '.gemini', 'antigravity-ide');
}

export function antigravitySummariesDb(home = antigravityAppHome()): string {
  return path.join(home, 'conversation_summaries.db');
}

export function antigravityBrainRoot(home = antigravityAppHome()): string {
  return path.join(home, 'brain');
}

export function formatAntigravityLocalId(source: AntigravitySource, nativeId: string): string {
  return `${source}:${nativeId}`;
}

export function parseAntigravityLocalId(localId: string): { source: AntigravitySource; nativeId: string } | undefined {
  const m = /^(app|ide):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(localId);
  if (!m) return undefined;
  return { source: m[1] as AntigravitySource, nativeId: m[2] };
}

export function parseWorkspaceUris(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return '';
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      if (item.startsWith('file://')) {
        try { return fileURLToPath(item); } catch { /* ignore malformed URI */ }
      } else if (path.isAbsolute(item)) {
        return item;
      }
    }
  } catch { /* ignore malformed JSON */ }
  return '';
}

// A known non-root entry must not be rediscovered as a standalone transcript.
type SummaryIndex = Map<string, AntigravitySummaryEntry | undefined>;

export function readAntigravitySummaries(dbFile = antigravitySummariesDb()): SummaryIndex {
  const result: SummaryIndex = new Map();
  if (!fs.existsSync(dbFile)) return result;
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: SqliteDb } = require('node:sqlite') as typeof import('node:sqlite');
    db = new SqliteDb(dbFile, { open: true, readOnly: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, workspace_uris, status, last_modified_time,
        (parent_conversation_id IS NULL OR parent_conversation_id = '')
        AND (killed IS NULL OR killed = 0) AS visible
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `).all() as Array<{
      conversation_id?: string;
      visible: number;
      title?: string;
      workspace_uris?: string;
      status?: string;
      last_modified_time?: string;
    }>;
    for (const row of rows) {
      if (typeof row.conversation_id !== 'string' || !UUID_RE.test(row.conversation_id)) continue;
      if (!row.visible) {
        result.set(row.conversation_id, undefined);
        continue;
      }
      const updatedAt = typeof row.last_modified_time === 'string'
        ? Date.parse(row.last_modified_time) || 0
        : 0;
      result.set(row.conversation_id, {
        id: row.conversation_id,
        title: typeof row.title === 'string' ? row.title.trim() : '',
        cwd: parseWorkspaceUris(row.workspace_uris),
        status: typeof row.status === 'string' ? row.status : '',
        updatedAt,
      });
    }
  } catch {
    /* Summary database may be transiently locked or absent; degrade cleanly. */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return result;
}

/** Extract visible user text from a desktop USER_INPUT/REQUEST row. */
export function extractAntigravityUserText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const requestMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (requestMatch) return requestMatch[1].trim();
  if (/<SYSTEM_MESSAGE\b/i.test(raw)) return '';
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

/**
 * Extract the exact user text delivered by Antigravity App `agentapi send-message`.
 * Verified on Antigravity App 2.43.0.0: agentapi writes a SYSTEM_MESSAGE row with
 * `sender=system priority=MESSAGE_PRIORITY_HIGH content=<text>` inside `<SYSTEM_MESSAGE>`.
 * Background tasks (`sender=<conv>/task-N`) and subagents (`sender=<uuid>`) are excluded.
 */
export function extractAgentApiMessageText(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.includes('<SYSTEM_MESSAGE>')) return '';
  const m = /<SYSTEM_MESSAGE>\s*\[Message\][^\r\n]*\bsender=system\b[^\r\n]*?\bcontent=([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>/i.exec(raw);
  return m ? m[1].trim() : '';
}

export function readAntigravityTranscript(file: string, size = Infinity): AntigravityTranscriptRow[] {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  const rows: AntigravityTranscriptRow[] = [];
  function record(line: string) {
    if (!line.trim()) return;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') rows.push(obj as AntigravityTranscriptRow);
    } catch { /* partial line mid-write */ }
  }
  try {
    let n: number;
    let remaining = size;
    while (remaining > 0 && (n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null)) > 0) {
      remaining -= n;
      const lines = (leftover + decoder.write(buf.subarray(0, n))).split('\n');
      leftover = lines.pop()!;
      for (const line of lines) record(line);
    }
    record(leftover + decoder.end());
  } finally {
    fs.closeSync(fd);
  }
  return rows;
}

function mapSummaryStatus(status: string): SessionStatus | undefined {
  switch (status) {
    case 'CASCADE_RUN_STATUS_RUNNING': return 'running';
    case 'CASCADE_RUN_STATUS_WAITING_FOR_USER': return 'waiting_input';
    case 'CASCADE_RUN_STATUS_IDLE': return 'idle';
    default: return undefined;
  }
}

interface RootState {
  source: AntigravitySource;
  home: string;
  dbFile: string;
  brainRoot: string;
  summaries: SummaryIndex;
  dbStamp?: string;
}

export class AntigravityAdapter extends FileAdapter {
  name = 'antigravity';
  private roots: RootState[];

  constructor(appHome = antigravityAppHome(), ideHome = antigravityIdeHome()) {
    super();
    this.roots = [
      { source: 'app', home: appHome, dbFile: antigravitySummariesDb(appHome), brainRoot: antigravityBrainRoot(appHome), summaries: new Map() },
      { source: 'ide', home: ideHome, dbFile: antigravitySummariesDb(ideHome), brainRoot: antigravityBrainRoot(ideHome), summaries: new Map() },
    ];
  }

  private refreshSummaries(root: RootState) {
    const stat = fs.statSync(root.dbFile, { throwIfNoEntry: false });
    const walStat = fs.statSync(`${root.dbFile}-wal`, { throwIfNoEntry: false });
    const stamp = `${stat ? fingerprint(stat) : 'none'}|${walStat ? fingerprint(walStat) : 'none'}`;
    if (stamp === root.dbStamp) return;
    root.summaries = readAntigravitySummaries(root.dbFile);
    root.dbStamp = stamp;
  }

  private summaryFor(localId: string): AntigravitySummaryEntry | undefined {
    const parsed = parseAntigravityLocalId(localId);
    if (!parsed) return undefined;
    const root = this.roots.find(r => r.source === parsed.source);
    return root?.summaries.get(parsed.nativeId);
  }

  list(collect?: (localId: string) => boolean): FileSession[] {
    const presentFiles = new Set<string>();
    const candidates: Array<{ localId: string; source: AntigravitySource; file: string; summary?: AntigravitySummaryEntry }> = [];

    for (const root of this.roots) {
      this.refreshSummaries(root);
      for (const [nativeId, summary] of root.summaries) {
        if (!summary) continue;
        const file = path.join(root.brainRoot, nativeId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(file)) continue;
        presentFiles.add(file);
        candidates.push({ localId: formatAntigravityLocalId(root.source, nativeId), source: root.source, file, summary });
      }
      if (fs.existsSync(root.brainRoot)) {
        let entries: fs.Dirent[] = [];
        try { entries = fs.readdirSync(root.brainRoot, { withFileTypes: true }); } catch { /* ignore */ }
        for (const entry of entries) {
          if (!entry.isDirectory() || root.summaries.has(entry.name) || !UUID_RE.test(entry.name)) continue;
          const file = path.join(root.brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(file)) continue;
          presentFiles.add(file);
          candidates.push({
            localId: formatAntigravityLocalId(root.source, entry.name),
            source: root.source,
            file,
          });
        }
      }
    }

    this.forgetMissing(presentFiles);
    const result: FileSession[] = [];
    for (const c of candidates) {
      try {
        const meta = this.metadata(c.localId, c.file, collect && (collect(c.localId) ? 'live' : false));
        if (!meta) continue;
        meta.originator = c.source === 'app' ? 'antigravity_app' : 'antigravity_ide';
        if (c.summary?.title && !injectedText(c.summary.title)) meta.title = c.summary.title;
        if (c.summary?.cwd) meta.cwd = c.summary.cwd;
        if (c.summary?.updatedAt && c.summary.updatedAt > meta.updatedAt) meta.updatedAt = c.summary.updatedAt;
        const mapped = c.summary ? mapSummaryStatus(c.summary.status) : undefined;
        if (mapped === 'running' || mapped === 'waiting_input') {
          meta.status = mapped;
          meta.outcome = undefined;
        }
        result.push(meta);
      } catch {
        console.warn('[antigravity] session file unavailable');
      }
    }
    return result;
  }

  protected project(localId: string, file: string, stat: fs.Stats, from: number, _files: string[], sizes: number[]): Projection | null {
    const rows = readAntigravityTranscript(file, sizes[0]);
    const messages: SessionMessage[] = [];
    const results: SessionTurnResult[] = [];
    let title = '';
    let createdAt = stat.birthtimeMs;
    let startSeq = 0;
    let reported = false;
    let status: SessionStatus = 'idle';
    let outcome: TurnOutcome | undefined;

    for (const [i, row] of rows.entries()) {
      const time = typeof row.created_at === 'string' ? Date.parse(row.created_at) || stat.mtimeMs : stat.mtimeMs;
      if (i === 0 && typeof row.created_at === 'string') {
        const parsed = Date.parse(row.created_at);
        if (parsed) createdAt = parsed;
      }

      if (row.type === 'USER_INPUT' || row.type === 'REQUEST') {
        const text = extractAntigravityUserText(row.content);
        if (!text || injectedText(text)) continue;
        title ||= text.slice(0, 50);
        startSeq = i + 1;
        reported = false;
        status = 'running';
        outcome = undefined;
        if (i >= from) {
          messages.push({ sessionId: localId, seq: i + 1, time, role: 'user', kind: 'user', text });
        }
        continue;
      }

      if (row.type === 'SYSTEM_MESSAGE') {
        const delivered = extractAgentApiMessageText(row.content);
        if (!delivered || injectedText(delivered)) continue;
        title ||= delivered.slice(0, 50);
        startSeq = i + 1;
        reported = false;
        status = 'running';
        outcome = undefined;
        if (i >= from) {
          messages.push({ sessionId: localId, seq: i + 1, time, role: 'user', kind: 'user', text: delivered });
        }
        continue;
      }

      if (row.type === 'PLANNER_RESPONSE') {
        const hasTools = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
        const text = typeof row.content === 'string' ? row.content.trim() : '';
        if (text && i >= from) {
          messages.push({ sessionId: localId, seq: i + 1, time, role: 'assistant', kind: 'assistant', text });
        }
        if (row.status === 'CANCELLED' || row.status === 'CANCELED') {
          status = 'idle';
          outcome = 'cancellation';
          if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome });
          reported = true;
        } else if (row.status === 'ERROR' || row.status === 'FAILED') {
          status = 'idle';
          outcome = 'failure';
          if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome });
          reported = true;
        } else if (row.status === 'DONE' && !hasTools && text) {
          status = 'idle';
          outcome = 'success';
          if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome });
          reported = true;
        }
      }
    }

    const summary = this.summaryFor(localId);
    const parsed = parseAntigravityLocalId(localId);
    const fallbackTitle = parsed ? parsed.nativeId.slice(0, 8) : localId.slice(0, 8);
    return {
      messages,
      results,
      meta: {
        id: '',
        deviceId: '',
        localId,
        agent: this.name,
        title: summary?.title || title || fallbackTitle,
        cwd: summary?.cwd || '',
        originator: parsed?.source === 'ide' ? 'antigravity_ide' : 'antigravity_app',
        createdAt,
        updatedAt: Math.max(stat.mtimeMs, summary?.updatedAt ?? 0),
        lastSeq: rows.length,
        status,
        outcome,
        file,
      },
    };
  }
}
