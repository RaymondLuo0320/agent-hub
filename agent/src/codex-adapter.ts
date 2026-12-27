import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { SessionMessage, SessionStatus, SessionTurnResult, TurnOutcome } from '../../shared/types.ts';
import { FileAdapter, fingerprint, injectedText, publicText, type FileSession, type Projection, type InputEvent } from './adapter-projection.ts';
import { asyncQuestions } from './codex-prompts.ts';
import { displayedLetter, displayedReply } from './peer-answer.mjs';

export interface CodexSessionFile { sessionId: string; file: string; files?: string[] }
export interface CodexEvent { timestamp: string; ordinal: number; type: string; payload: any }
export interface CodexIndexEntry { id: string; thread_name: string; updated_at: string }
function codexHome(): string { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }
export function codexSessionsRoot(): string { return path.join(codexHome(), 'sessions'); }
export function codexIndexFile(): string { return path.join(codexHome(), 'session_index.jsonl'); }

export function readCodexIndex(file = codexIndexFile()): Map<string, CodexIndexEntry> {
  const index = new Map<string, CodexIndexEntry>();
  if (!fs.existsSync(file)) return index;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      const obj = JSON.parse(line);
      if (typeof obj?.id === 'string') index.set(obj.id, { id: obj.id,
        thread_name: typeof obj.thread_name === 'string' ? obj.thread_name : '',
        updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : '' });
    } catch { /* partial record */ }
  }
  return index;
}

type Origins = Map<string, { stamp: string; origin: string | null; firstEvent: number }>;
function visibleOrigin(origin: string | null | undefined, indexed: boolean, includeWork: boolean) {
  if (origin === 'codex_work_desktop') return includeWork && indexed;
  return origin !== 'botmux-codex-app';
}

export function scanCodexSessions(root = codexSessionsRoot(), index = readCodexIndex(path.join(path.dirname(root), 'session_index.jsonl')),
  origins: Origins = new Map(), includeWork = process.env.AGENTHUB_CODEX_WORK_HISTORY === '1', created?: ReadonlySet<string>): CodexSessionFile[] {
  const latest = new Map<string, Array<{ file: string; firstEvent: number; birthtime: number; nameTime: string }>>();
  const found = new Set<string>();
  const hiddenWork = new Set<string>();
  function walk(dir: string) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile()) continue;
      const match = /^rollout-([\dT-]+)-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?\.jsonl$/.exec(entry.name);
      if (!match) continue;
      found.add(file);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const stamp = fingerprint(stat);
      let entryOrigin = origins.get(file);
      if (entryOrigin?.stamp !== stamp) {
        entryOrigin = { stamp, ...readHeader(file) };
        origins.set(file, entryOrigin);
      }
      const origin = entryOrigin.origin;
      const id = match[2];
      if (!visibleOrigin(origin, index.has(id), includeWork)) {
        if (origin === 'codex_work_desktop') hiddenWork.add(id);
        continue;
      }
      // AgentHub's app-server identifies itself as `agenthub`; this is the
      // authoritative local rollout created through our own authenticated API.
      if (!index.has(id) && !created?.has(id) && origin !== 'codex_exec' && origin !== 'codex-tui' && origin !== 'agenthub') continue;
      const prev = latest.get(id) ?? [];
      prev.push({ file, firstEvent: entryOrigin.firstEvent, birthtime: stat.birthtimeMs, nameTime: match[1] });
      latest.set(id, prev);
    }
  }
  if (fs.existsSync(root)) walk(root);
  // Resuming a Work thread can add an agenthub segment under the same ID.
  for (const id of hiddenWork) latest.delete(id);
  for (const key of origins.keys()) if (!found.has(key)) origins.delete(key);
  return [...latest].map(([sessionId, parts]) => {
    // The suffix is a random continuation id, not a sortable timestamp.
    parts.sort((a, b) => Number(/_/.test(path.basename(a.file))) - Number(/_/.test(path.basename(b.file)))
      || a.nameTime.localeCompare(b.nameTime)
      || a.firstEvent - b.firstEvent
      || a.birthtime - b.birthtime
      || a.file.localeCompare(b.file));
    return { sessionId, file: parts.at(-1)!.file, files: parts.map(part => part.file) };
  });
}

function readHeader(file: string): { origin: string | null; firstEvent: number } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const [first, ...rest] = buf.toString('utf8', 0, n).split('\n');
    const obj = JSON.parse(first);
    let firstEvent = 0;
    for (const line of rest) {
      try {
        firstEvent = Date.parse(JSON.parse(line)?.timestamp) || 0;
        if (firstEvent) break;
      } catch { /* A file can be mid-write. */ }
    }
    return { origin: typeof obj?.payload?.originator === 'string' ? obj.payload.originator : null, firstEvent };
  } catch { return { origin: null, firstEvent: 0 }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function readCodexSessionFile(file: string, size = Infinity): { meta: any | null; events: CodexEvent[] } {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const decoder = new StringDecoder('utf8');
  let leftover = '', meta: any = null;
  const events: CodexEvent[] = [];
  function record(line: string) {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line);
      if (event?.type === 'session_meta' && !meta) meta = event.payload;
      else if (event && typeof event.type === 'string') events.push(event);
    } catch { /* partial record */ }
  }
  try {
    let n, remaining = size;
    while (remaining > 0 && (n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null)) > 0) {
      remaining -= n;
      const lines = (leftover + decoder.write(buf.subarray(0, n))).split('\n');
      leftover = lines.pop()!;
      for (const line of lines) record(line);
    }
    record(leftover + decoder.end());
  } finally { fs.closeSync(fd); }
  return { meta, events };
}

function terminal(type: unknown): TurnOutcome | undefined {
  switch (type) {
    case 'task_complete': case 'turn_complete': return 'success';
    case 'turn_aborted': case 'interrupted': case 'task_aborted': return 'cancellation';
    case 'StopFailure': case 'error': case 'turn_failed': return 'failure';
  }
}

const statusText = { success: '执行完成', cancellation: '执行已中断', failure: '执行失败', unverifiable: '结果未确认' };

// Only completed, structured questions are actionable. Raw tool calls may be rejected by Codex.
function collectInputs(e: CodexEvent, inputs: InputEvent[]) {
  const p = e.payload;
  if (e.type === 'event_msg') {
    if (p?.type === 'item_completed' && p.item?.type === 'AgentMessage' && p.item.delivery === 'async' && p.item.questions?.length) {
      inputs.push({ type: 'question', itemId: p.item.id, questions: asyncQuestions(p.item.questions) });
    } else if (p?.type === 'task_started' || p?.type === 'turn_started' || ['failure', 'cancellation'].includes(terminal(p?.type) ?? '')) {
      inputs.push({ type: 'clear' });
    }
  } else if (e.type === 'response_item' && p?.type === 'message' && p.role === 'user') {
    const text = publicText(p.content, 'input_text');
    const reply = text.match(/<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/);
    if (reply) {
      try {
        for (const { questionItemId } of JSON.parse(reply[1])) {
          const [type, itemId] = JSON.parse(questionItemId);
          if (type === 'request_user_input_async') inputs.push({ type: 'answered', itemId });
        }
      } catch { /* Not a structured reply. */ }
    } else if (/^\s*<turn_aborted>/i.test(text)) inputs.push({ type: 'clear' });
  }
}

function projection(e: CodexEvent): { role: string; text: string } | null {
  const p = e.payload;
  if (e.type === 'event_msg') {
    const outcome = terminal(p?.type);
    if (outcome) return { role: 'system', text: statusText[outcome] };
    if (p?.type === 'task_started' || p?.type === 'turn_started') return { role: 'system', text: '开始执行' };
  }
  if (e.type !== 'response_item') return null;
  switch (p?.type) {
    case 'message': {
      if (p.role !== 'user' && p.role !== 'assistant') return null;
      if (p.channel != null && !['final', 'commentary'].includes(p.channel)) return null;
      if (p.phase != null && !['final_answer', 'commentary'].includes(p.phase)) return null;
      if (p.role === 'assistant' && /^\s*##\s+(?:Task and user intent|任务和用户意图)\b/i.test(publicText(p.content, 'output_text'))) return null;
      const text = publicText(p.content, p.role === 'user' ? 'input_text' : 'output_text', p.role === 'user');
      if (p.role === 'user' && /^\s*<codex_delegation>[\s\S]*?<input>\s*<send_user_message_question_reply>/.test(text)) return null;
      if (!text.trim() || (p.role === 'user' && injectedText(text))) return null;
      return { role: p.role, text };
    }
    case 'custom_tool_call': case 'function_call': return { role: 'tool', text: '工具调用' };
    case 'custom_tool_call_output': case 'function_call_output': return { role: 'tool', text: '工具已返回' };
    default: return null;
  }
}

export class CodexAdapter extends FileAdapter {
  name = 'codex';
  private root: string;
  private indexFile: string;
  private includeWork: boolean;
  private origins: Origins = new Map();
  private index = new Map<string, CodexIndexEntry>();
  private indexStamp?: string;
  private rolloutFiles = new Map<string, string[]>();
  constructor(root = codexSessionsRoot(), indexFile = path.join(path.dirname(root), 'session_index.jsonl'),
    includeWork = process.env.AGENTHUB_CODEX_WORK_HISTORY === '1') {
    super(); this.root = root; this.indexFile = indexFile;
    this.includeWork = includeWork;
  }

  // Some app-server builds write "Codex Desktop" rollouts without indexing
  // them. Retain only IDs returned by thread/start on this paired device.
  private created = new Set<string>();
  private createdFile?: string;

  loadCreated(directory: string, deviceId: string) {
    this.createdFile = path.join(directory, 'codex-created.jsonl');
    this.created.clear();
    if (!fs.existsSync(this.createdFile)) return;
    for (const line of fs.readFileSync(this.createdFile, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row.deviceId === deviceId && typeof row.id === 'string') this.created.add(row.id);
      } catch { /* Ignore incomplete entries. */ }
    }
  }

  createdHere(id: string) {
    return this.created.has(id);
  }

  rememberCreated(deviceId: string, id: string) {
    if (!this.createdFile || this.created.has(id)) return;
    this.created.add(id);
    try {
      fs.appendFileSync(this.createdFile, JSON.stringify({ deviceId, id }) + '\n', { mode: 0o600 });
    } catch { console.warn('[codex] could not persist new thread ID'); }
  }

  list(collect?: (localId: string) => boolean): FileSession[] {
    const stat = fs.statSync(this.indexFile, { throwIfNoEntry: false });
    const stamp = stat && fingerprint(stat);
    if (stamp !== this.indexStamp) {
      this.index = readCodexIndex(this.indexFile);
      this.indexStamp = stamp;
    }
    const files = scanCodexSessions(this.root, this.index, this.origins, this.includeWork, this.created);
    const nextFiles = new Map(files.map(f => [f.file, f.files ?? [f.file]]));
    this.rolloutFiles = nextFiles;
    this.forgetMissing(new Set(nextFiles.keys()), new Set([...nextFiles.values()].map(parts => parts[0])));
    const result: FileSession[] = [];
    for (const f of files) {
      try {
        const meta = this.metadata(f.sessionId, f.file, collect && (collect(f.sessionId) ? 'live' : false));
        if (!meta) continue;
        const title = this.index.get(f.sessionId)?.thread_name;
        if (title && !injectedText(title)) meta.title = title;
        if (meta.originator === 'orca_desktop') {
          const bot = /[\\/]\.orca[\\/]bots[\\/]([^\\/]+)[\\/]?$/i.exec(meta.cwd)?.[1];
          meta.title = ['Orca', bot, meta.title].filter(Boolean).join(' · ');
        }
        result.push(meta);
      } catch { console.warn('[codex] session file unavailable'); }
    }
    return result;
  }

  protected files(file: string): string[] {
    return this.rolloutFiles.get(file) ?? [...this.rolloutFiles.values()].find(parts => parts.includes(file)) ?? [file];
  }

  protected project(localId: string, file: string, stat: fs.Stats, from: number, files: string[], sizes: number[]): Projection | null {
    let meta: any = null;
    let originator: string | undefined;
    const events: CodexEvent[] = [];
    for (const [i, part] of files.entries()) {
      const rollout = readCodexSessionFile(part, sizes[i]);
      // A large header may not fit in the scan buffer. Check each continuation before merging.
      if (!visibleOrigin(rollout.meta?.originator, this.index.has(localId), this.includeWork)) return null;
      meta ??= rollout.meta;
      // Route by the latest writer, preserving Work policy across all continuations.
      if (originator !== 'codex_work_desktop' && typeof rollout.meta?.originator === 'string' && rollout.meta.originator) {
        originator = rollout.meta.originator;
      }
      events.push(...rollout.events);
    }
    if (!meta) return null;
    const messages: SessionMessage[] = [];
    const inputs: InputEvent[] = [];
    const results: SessionTurnResult[] = [];
    let title = '', turn: string | undefined;
    let startSeq = 0, reported = false;
    let answeringLetter = false;
    let status: SessionStatus = 'idle', outcome: TurnOutcome | undefined;
    for (const [i, e] of events.entries()) {
      if (i >= from) collectInputs(e, inputs);
      const p = e.payload;
      const body = projection(e);
      const isStart = e.type === 'event_msg' && (p?.type === 'task_started' || p?.type === 'turn_started');
      if (isStart || (e.type === 'turn_context' && p?.turn_id && p.turn_id !== turn)) {
        answeringLetter = false;
        if (p?.turn_id !== turn || !startSeq || reported) { startSeq = i + 1; reported = false; }
        turn = p?.turn_id; status = 'running'; outcome = undefined;
      }
      const messageStart = e.type === 'event_msg' && p?.type === 'user_message' && typeof p.message === 'string'
        && p.message.trim() && !injectedText(p.message);
      if ((messageStart || body?.role === 'user') && (!startSeq || reported)) { startSeq = i + 1; reported = false; }
      if (messageStart) { status = 'running'; outcome = undefined; }
      if (body?.role === 'user') {
        const letter = displayedLetter(body.text);
        answeringLetter = Boolean(letter);
        if (letter) body.text = letter;
      } else if (answeringLetter && body?.role === 'assistant') {
        body.text = displayedReply(body.text);
      }
      if (body?.role === 'user') { title ||= body.text.trim().slice(0, 50); status = 'running'; outcome = undefined; }
      const end = e.type === 'event_msg' ? terminal(p?.type) : undefined;
      if (end) {
        if (turn && p?.turn_id && p.turn_id !== turn) continue;
        answeringLetter = false;
        outcome = end; status = 'idle';
        if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome: end });
        reported = true;
      }
      if (e.type === 'response_item' && p?.role === 'user' && p.type === 'message' && /^\s*<turn_aborted>/i.test(publicText(p.content, 'input_text'))) {
        if (outcome !== 'cancellation' && i >= from) messages.push({ sessionId: localId, seq: i + 1, time: Date.parse(e.timestamp) || stat.mtimeMs,
          role: 'system', kind: 'status', text: statusText.cancellation });
        if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome: 'cancellation' });
        reported = true;
        outcome = 'cancellation'; status = 'idle';
      }
      if (body && i >= from) messages.push({ sessionId: localId, seq: i + 1, time: Date.parse(e.timestamp) || stat.mtimeMs,
        ...body, kind: body.role === 'system' ? 'status' : body.role });
    }
    return { messages, results, inputs, meta: { id: '', deviceId: '', localId, agent: this.name, title: title || localId.slice(0, 8),
      cwd: typeof meta.cwd === 'string' ? meta.cwd : '', originator,
      createdAt: typeof meta.timestamp === 'string' ? Date.parse(meta.timestamp) || stat.birthtimeMs : stat.birthtimeMs,
      updatedAt: Math.max(...files.map(part => fs.statSync(part).mtimeMs)), lastSeq: events.length, status, outcome, file, files } };
  }
}
