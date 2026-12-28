import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DoubaoDeliveryError, publicMessage, type HistoryReadOptions, type SessionMessage, type SessionTurnResult } from '../../shared/types.ts';
import { dialoguePage, injectedText, type FileSession } from './adapter-projection.ts';
import { doubaoAssignments } from './doubao-work-adapter.ts';

export type DoubaoCliConfig = { executable: string; account: string };
type Turn = { query: string; response: string };
type Listing = { session_id: string; title: string; updated_at: string };
type Cursor = { id: string; generation: string; count: number; digest: string };
type Entry = { meta: FileSession; messages?: SessionMessage[]; from: number; loadedAt: number; stamp: string };
type Invoke = (args: string[], prompt?: string) => Promise<string>;
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const fingerprint = (rows: SessionMessage[], count = rows.length) =>
  hash(JSON.stringify(rows.slice(0, count).map(m => [m.role, m.text])));
const accountId = (status: string) => status.match(/(?:用户\s*ID|user[ _]?id)\s*[:：]\s*(\d+)/i)?.[1];
const notSignedIn = '无法确认豆包 CLI 登录身份，请运行 doubao auth status 并重新配置。';
const wrongAccount = '豆包 CLI 登录账号已变更，请切回原账号或重新配置。消息未发送。';
const missing = '豆包 CLI 找不到原会话或无法读取历史，请检查登录账号和会话。';
const uncertain = '豆包 CLI 投递未确认，请先核对原会话，避免重复发送。';

// Bind the selected CLI identity locally. Never read or copy the CLI's credentials.
export function configureDoubaoCli(executable: string): DoubaoCliConfig {
  let id;
  try {
    id = accountId(execFileSync(executable, ['auth', 'status'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 6000,
    }));
  } catch { /* Keep native account information out of logs. */ }
  if (!id) throw new Error(notSignedIn);
  return { executable, account: hash(id) };
}

function runner(executable: string, cwd: string): Invoke {
  return (args, prompt) => new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      ...(prompt === undefined && { timeout: 12_000 }),
    }, (error, stdout) => error ? reject(new Error('豆包 CLI 调用失败')) : resolve(stdout));
    child.stdin?.on('error', () => { /* The exit callback settles this attempt. */ });
    child.stdin?.end(prompt);
  });
}

function dialogue(id: string, turns: Turn[], time: number) {
  const rows: SessionMessage[] = [];
  const append = (role: 'user' | 'assistant', raw: string) => {
    const text = raw?.trim();
    if (!text || injectedText(text)) return;
    const row = publicMessage({ sessionId: id, seq: rows.length + 1, role, kind: role, text, time });
    if (row) rows.push(row);
  };
  for (const { query, response } of turns) {
    append('user', query);
    append('assistant', response);
  }
  return rows;
}

// The native assignment is written before model completion. This lets a long
// turn acknowledge the prompt without treating process creation as delivery.
function assignment(account: string, id: string) {
  try {
    const agents = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'doubao_cli', 'agent_mode', account, 'workspace', '.sessions', id, 'agents');
    const main = fs.readdirSync(agents).find(name => name.startsWith('m_'));
    return main ? fs.readFileSync(path.join(agents, main, 'system', 'assignment.md'), 'utf8') : '';
  } catch { return ''; }
}

export class DoubaoCliAdapter {
  readonly name = 'doubao-work';
  checkpointVersion = 0;
  available = false;
  private config: DoubaoCliConfig;
  private run: Invoke;
  private entries = new Map<string, Entry>();
  private cursors = new Map<string, Cursor>();
  private active = new Set<string>();
  private loading = new Map<string, Promise<void>>();
  private refreshing = false;
  private nextCheck = 0;

  constructor(config: DoubaoCliConfig, directory: string, invoke?: Invoke) {
    this.config = config;
    const cwd = path.join(directory, 'doubao-work');
    if (!invoke) fs.mkdirSync(cwd, { recursive: true });
    this.run = invoke ?? runner(config.executable, cwd);
  }

  private async identity() {
    const uid = accountId(await this.run(['auth', 'status']).catch(() => ''));
    if (!uid || hash(uid) !== this.config.account) {
      this.available = false;
      throw new DoubaoDeliveryError(uid ? wrongAccount : notSignedIn);
    }
    return uid;
  }

  async refresh(watched?: (id: string) => boolean) {
    if (this.refreshing || Date.now() < this.nextCheck) return;
    this.refreshing = true;
    try {
      await this.identity();
      const response = JSON.parse(await this.run(['--list', '--all', '--json']));
      const sessions: Listing[] = response.result.sessions;
      const ids = new Set<string>();
      for (const { session_id: id, title, updated_at } of sessions) {
        ids.add(id);
        const time = Date.parse(updated_at) || 0;
        const current = this.entries.get(id);
        if (current) {
          current.meta.title = title;
          current.meta.updatedAt = Math.max(current.meta.updatedAt, time);
          if (current.stamp !== updated_at) current.loadedAt = 0;
          current.stamp = updated_at;
          continue;
        }
        const cursor = this.cursors.get(id);
        this.entries.set(id, {
          meta: { id: '', deviceId: '', localId: id, agent: this.name, title, cwd: '豆包 CLI',
            createdAt: time, updatedAt: time, status: 'idle', lastSeq: cursor?.count ?? 0,
            file: 'doubao-cli:' + id, revision: 'index', generation: cursor?.generation ?? hash(this.config.account + ':' + id) },
          from: 0, loadedAt: 0, stamp: updated_at,
        });
      }
      for (const id of this.entries.keys()) if (!ids.has(id) && !this.active.has(id)) this.entries.delete(id);
      this.available = true;
      this.nextCheck = Date.now() + 30_000;
      // Only open chats need a transcript. The CLI list timestamp can stay at
      // the first turn even when another device has continued the same chat.
      for (const id of ids) if (watched?.(id) && !this.active.has(id)) await this.load(id).catch(() => {});
    } catch {
      this.available = false;
      this.nextCheck = Date.now() + 15_000;
    } finally { this.refreshing = false; }
  }

  private project(id: string, entry: Entry, turns: Turn[]) {
    const rows = dialogue(id, turns, entry.meta.createdAt);
    const digest = fingerprint(rows);
    entry.loadedAt = Date.now();
    if (entry.meta.revision === digest) return;
    const cursor = this.cursors.get(id);
    const same = !!cursor && cursor.count <= rows.length && cursor.digest === fingerprint(rows, cursor.count);
    if (cursor && !same) entry.meta.generation = randomUUID();
    entry.messages = rows;
    entry.meta.lastSeq = rows.length;
    entry.meta.revision = digest;
    entry.from = same ? cursor.count : rows.length;
    if (cursor?.digest !== digest) {
      this.cursors.set(id, { id, generation: entry.meta.generation!, count: rows.length, digest });
      this.checkpointVersion++;
    }
  }

  private async load(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new DoubaoDeliveryError(missing);
    let loading = this.loading.get(id);
    if (!loading) {
      loading = this.run(['--export', id]).then(text => {
        const turns: Turn[] = JSON.parse(text);
        this.project(id, entry, turns);
      }).catch(() => { throw new DoubaoDeliveryError(missing); }).finally(() => this.loading.delete(id));
      this.loading.set(id, loading);
    }
    await loading;
  }

  // Hydrate before the synchronous Node scan so newly opened histories form
  // a baseline, never a burst of old messages to a Feishu topic.
  async open(id: string, sending = false) {
    const uid = await this.identity();
    const entry = this.entries.get(id);
    if (!entry) throw new DoubaoDeliveryError(missing);
    if (sending || !entry.messages || (!this.active.has(id) && Date.now() - entry.loadedAt > 5000)) await this.load(id);
    return uid;
  }

  async send(row: Pick<FileSession, 'localId' | 'generation'>, text: string, synchronize: () => void) {
    // The Hub RPC expires after 25s. Include auth and history in the budget,
    // but allow a cold CLI time to flush its first assignment.
    const deadline = Date.now() + 22_000;
    const id = row.localId;
    if (this.active.has(id)) throw new DoubaoDeliveryError('豆包 CLI 正在执行上一轮，请稍后再发。');
    this.active.add(id);
    let started = false;
    try {
      const uid = await this.open(id, true);
      synchronize();
      const entry = this.entries.get(id);
      if (!entry || entry.meta.generation !== row.generation) throw new DoubaoDeliveryError(missing);
      const prompt = text.replaceAll('\r\n', '\n').trim();
      const before = assignment(uid, id);
      const at = Date.now();
      entry.meta.status = 'running';
      entry.meta.updatedAt = at;
      entry.meta.outcome = undefined;
      const completion = this.run(['--resume', id, '-p', '-', '--json'], prompt)
        .then(raw => {
          const result = JSON.parse(raw);
          return result.session_id === id && result.subtype === 'success' && result.is_error === false;
        }).catch(() => false);
      started = true;
      let result: boolean | undefined;
      void completion.then(async ok => {
        result = ok;
        try {
          await this.load(id);
        } catch { entry.loadedAt = 0; }
        entry.meta.status = 'idle';
        entry.meta.outcome = ok ? 'success' : 'failure';
        this.active.delete(id);
        synchronize();
      });
      while (result === undefined && Date.now() < deadline) {
        const current = assignment(uid, id);
        if (current.length > before.length && current.startsWith(before) &&
            doubaoAssignments(current.slice(before.length))[0]?.text === prompt) return;
        await delay(150);
      }
      if (!result) throw new DoubaoDeliveryError(uncertain);
    } finally { if (!started) this.active.delete(id); }
  }

  list() { return Array.from(this.entries.values(), e => ({ ...e.meta })); }
  seedGeneration() {}
  checkpoints() { return { account: this.config.account, cursors: [...this.cursors.values()] }; }
  restoreCheckpoints(saved: unknown) {
    const state = saved as ReturnType<DoubaoCliAdapter['checkpoints']> | undefined;
    if (state?.account === this.config.account) for (const cursor of state.cursors) this.cursors.set(cursor.id, cursor);
  }
  discard(id: string) {
    const entry = this.entries.get(id);
    if (entry) entry.from = entry.meta.lastSeq;
  }
  readNew(id: string) {
    const entry = this.entries.get(id)!;
    return entry.messages?.slice(entry.from) ?? [];
  }
  takeResults(file: string) {
    const id = file.slice('doubao-cli:'.length);
    const results: SessionTurnResult[] = [];
    const entry = this.entries.get(id)!;
    const rows = entry.messages ?? [];
    for (let i = entry.from; i < rows.length; i++) {
      if (rows[i].role === 'assistant' && rows[i-1]?.role === 'user')
        results.push({ seq: rows[i].seq, startSeq: rows[i-1].seq, outcome: 'success' });
    }
    this.discard(id);
    return results;
  }
  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions) {
    const entry = this.entries.get(id);
    if (!entry?.messages || entry.meta.file !== file || entry.meta.generation !== generation) throw new Error(missing);
    return dialoguePage(entry.messages, generation, entry.messages.length, options);
  }
}
