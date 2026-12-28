import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { publicMessage, type HistoryReadOptions, type SessionMessage, type SessionTurnResult } from '../../shared/types.ts';
import { dialoguePage, fingerprint, injectedText, type FileSession } from './adapter-projection.ts';

export function doubaoWorkRoot() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const data = path.join(local, 'DoubaoWork', 'User Data');
  let profile = 'Default';
  try { profile = JSON.parse(fs.readFileSync(path.join(data, 'Local State'), 'utf8')).profile.last_used || profile; }
  catch { /* Single-profile installations use Default. */ }
  return process.env.DOUBAO_WORK_SESSIONS_ROOT || path.join(data, profile,
    '.doubaowork', 'agent_mode', 'workspace', '.sessions');
}

export function doubaoAssignments(markdown: string) {
  const headers = [...markdown.matchAll(/^## \[([\dT:.Z+-]+)\] 需求\r?\n/gm)];
  return headers.map((header, i) => ({
    time: Date.parse(header[1]),
    text: markdown.slice(header.index + header[0].length, headers[i + 1]?.index).replaceAll('\r\n', '\n').trim(),
  }));
}

export function assignmentPath(file: string) {
  return path.join(path.dirname(file), 'assignment.md');
}

function revision(file: string) {
  const assignment = fs.statSync(assignmentPath(file));
  const trajectory = fs.statSync(file);
  return { stamp: [fingerprint(assignment), fingerprint(trajectory)].join('|'),
    updatedAt: Math.max(assignment.mtimeMs, trajectory.mtimeMs) };
}

// The two logs grow independently. The first prompt can exist only in assignment.md.
// Match later user echoes in order, including identical consecutive turns. Never use
// a tool result, a subagent task, or an unmatched runtime reminder as a user prompt.
export function doubaoDialogue(id: string, assignment: string, trajectory: string) {
  const prompts = doubaoAssignments(assignment);
  const messages: SessionMessage[] = [];
  const results: SessionTurnResult[] = [];
  let current = -1, startSeq = 0;
  function append(role: 'user' | 'assistant', text: string) {
    if (!text || injectedText(text)) return 0;
    const row = publicMessage({ sessionId: id, seq: messages.length + 1, role, kind: role, text, time: prompts[current].time });
    if (!row) return 0;
    messages.push(row);
    return row.seq;
  }
  function advance(index: number) {
    while (current < index) startSeq = append('user', prompts[++current].text);
  }
  const lines = trajectory.split('\n');
  // A partially written JSONL record will be picked up on the next poll.
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const text = typeof event?.content === 'string' ? event.content.replaceAll('\r\n', '\n').trim() : '';
    if (event?.role === 'user') {
      for (let i = current + 1; i < prompts.length; i++) {
        if (prompts[i].text === text) { advance(i); break; }
      }
    } else if (event?.role === 'assistant' && prompts.length) {
      if (current < 0) advance(0);
      if (!startSeq || event.tool_calls?.length || !text) continue;
      const seq = append('assistant', text);
      if (seq) results.push({ seq, startSeq, outcome: 'success' });
    }
  }
  advance(prompts.length - 1);
  return { messages, results };
}

function read(id: string, file: string, stamp: string) {
  const projected = doubaoDialogue(id, fs.readFileSync(assignmentPath(file), 'utf8'), fs.readFileSync(file, 'utf8'));
  if (revision(file).stamp !== stamp) throw new Error('豆包工作记录正在更新，请重试');
  return projected;
}

// A byte cursor on either log alone misses changes to the other. Compare the
// projected prefix instead, without persisting messages in history-cursors.json.
function digest(rows: SessionMessage[], count = rows.length) {
  return createHash('sha256').update(JSON.stringify(rows.slice(0, count))).digest('hex');
}
type Cursor = { id: string; file: string; count: number; digest: string; generation: string };
type Snapshot = { meta: FileSession; cursor: Cursor; delta: SessionMessage[]; results: SessionTurnResult[] };

export class DoubaoWorkAdapter {
  readonly name = 'doubao-work';
  checkpointVersion = 0;
  private root: string;
  private cursors = new Map<string, Cursor>();
  private snapshots = new Map<string, Snapshot>();

  constructor(root = doubaoWorkRoot()) { this.root = root; }
  checkpoints() { return [...this.cursors.values()]; }
  restoreCheckpoints(entries: unknown) {
    if (Array.isArray(entries)) for (const entry of entries) {
      if (entry?.file && entry.id) this.cursors.set(entry.id, entry);
    }
  }
  seedGeneration() { /* Only desktop-created sessions exist. */ }

  list(collect?: (id: string) => boolean) {
    const sessions: FileSession[] = [];
    const present = new Set<string>();
    const dirs = fs.existsSync(this.root) ? fs.readdirSync(this.root, { withFileTypes: true }) : [];
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const id = dir.name; // The native ID is larger than Number.MAX_SAFE_INTEGER.
      const agents = path.join(this.root, id, 'agents');
      let main: fs.Dirent | undefined;
      try { main = fs.readdirSync(agents, { withFileTypes: true }).find(a => a.isDirectory() && a.name.startsWith('m_')); }
      catch { continue; }
      if (!main) continue;
      const file = path.join(agents, main.name, 'system', 'trajectory.jsonl');
      present.add(id);
      let snapshot = this.snapshots.get(id);
      try {
        const { stamp, updatedAt } = revision(file);
        if (snapshot?.meta.revision !== stamp || snapshot.meta.file !== file) {
          const { messages, results } = read(id, file, stamp);
          if (!messages.length) continue;
          const previous = this.cursors.get(id);
          const continuous = previous?.file === file && messages.length >= previous.count && digest(messages, previous.count) === previous.digest;
          const generation = continuous ? previous.generation : randomUUID();
          const from = continuous ? previous.count : 0;
          const last = messages.at(-1)!;
          const meta: FileSession = { id: '', deviceId: '', localId: id, agent: this.name, file, generation,
            revision: stamp, cwd: '本地电脑', title: messages[0].text.replace(/\s+/g, ' ').slice(0, 60),
            createdAt: messages[0].time, updatedAt, lastSeq: last.seq,
            status: last.role === 'assistant' ? 'idle' : 'running',
            outcome: last.role === 'assistant' ? 'success' : undefined };
          const watch = !collect || (continuous && collect(id));
          snapshot = { meta, cursor: { id, file, generation, count: messages.length, digest: digest(messages) },
            delta: watch ? messages.slice(from) : [], results: watch ? results.filter(r => r.seq > from) : [] };
          this.snapshots.set(id, snapshot);
        }
      } catch { /* A task can be created or updated between the two file reads. */ }
      if (snapshot) {
        const meta = { ...snapshot.meta };
        if (meta.status === 'running' && Date.now() - meta.updatedAt > 60_000) meta.status = 'idle';
        sessions.push(meta);
      }
    }
    for (const id of this.snapshots.keys()) if (!present.has(id)) this.snapshots.delete(id);
    for (const id of this.cursors.keys()) if (!present.has(id)) { this.cursors.delete(id); this.checkpointVersion++; }
    return sessions;
  }

  private advance(id: string, file: string, stamp?: string) {
    const snapshot = this.snapshots.get(id);
    if (!snapshot || snapshot.meta.file !== file || (stamp && snapshot.meta.revision !== stamp)) {
      throw new Error('豆包工作会话记录已变更');
    }
    if (this.cursors.get(id) !== snapshot.cursor) {
      this.cursors.set(id, snapshot.cursor);
      this.checkpointVersion++;
    }
    return snapshot;
  }
  discard(id: string, file: string, stamp?: string) {
    const s = this.advance(id, file, stamp);
    s.delta = [];
    s.results = [];
  }
  readNew(id: string, file: string, stamp?: string) {
    return this.advance(id, file, stamp).delta.splice(0);
  }
  takeResults(file: string) {
    for (const s of this.snapshots.values()) if (s.meta.file === file) return s.results.splice(0);
    return [];
  }
  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions) {
    const cursor = this.cursors.get(id);
    if (!cursor || cursor.file !== file || cursor.generation !== generation) throw new Error('豆包工作会话记录已变更');
    const { messages } = read(id, file, revision(file).stamp);
    if (digest(messages, cursor.count) !== cursor.digest) throw new Error('豆包工作记录正在更新，请重试');
    return dialoguePage(messages.slice(0, cursor.count), generation, cursor.count, options);
  }
}
