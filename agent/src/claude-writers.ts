import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileSession } from './adapter-projection.ts';

type Outcome = 'success' | 'failure' | 'unverifiable';
export interface ClaudeOwnership {
  id: string;
  generation: string;
  cwd: string;
  createdAt: number;
  phase: 'pending' | 'started';
  inFlight: boolean;
  external?: true;
}

interface Turn {
  owner: ClaudeOwnership;
  startSeq: number;
}

interface Completion {
  verify: (turn: Turn, failed: boolean) => Outcome;
  settled: (id: string) => void;
}

export interface ClaudeProjectChecks {
  available: boolean;
  directory(cwd: string): string | undefined;
}

function realDirectory(cwd: string): string | undefined {
  if (!path.isAbsolute(cwd)) return undefined;
  try { return fs.statSync(cwd).isDirectory() ? fs.realpathSync.native(cwd) : undefined; }
  catch { return undefined; }
}

function cli() {
  const override = process.env.AGENTHUB_CLAUDE_BIN?.trim();
  const file = override || path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (!path.isAbsolute(file)) return undefined;
  try {
    const script = Boolean(override && path.extname(file) === '.mjs');
    if (!fs.statSync(file).isFile()) return undefined;
    fs.accessSync(file, script || process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
    return script ? { command: process.execPath, prefix: [file] } : { command: file, prefix: [] };
  } catch { return undefined; }
}

export function claudeCliAvailable() { return !!cli(); }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class ClaudeWriters {
  private file: string;
  private deviceId: string;
  private owned = new Map<string, ClaudeOwnership>();
  private active = new Map<string, Turn>();
  private finished = new Map<string, { time: number; outcome: Outcome }>();
  private storageAvailable = true;

  constructor(directory: string, deviceId: string) {
    this.file = path.join(directory, 'claude-writers.json');
    this.deviceId = deviceId;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved?.deviceId !== deviceId || !Array.isArray(saved.sessions)) throw new Error();
      for (const row of saved.sessions as ClaudeOwnership[]) {
        if (!row || typeof row.id !== 'string' || !uuid.test(row.id) ||
          typeof row.generation !== 'string' || !uuid.test(row.generation) ||
          typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd) || !Number.isFinite(row.createdAt) ||
          !['pending', 'started'].includes(row.phase) || typeof row.inFlight !== 'boolean' ||
          (row.external !== undefined && (row.external !== true || row.phase !== 'started')) ||
          (row.phase === 'pending' && row.inFlight) || this.owned.has(row.id)) throw new Error();
        this.owned.set(row.id, row);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.owned.clear();
        this.storageAvailable = false;
        console.warn('[node] Claude session ownership unavailable');
      }
    }
  }

  entries() { return this.owned.values(); }
  get(id: string) { return this.owned.get(id); }
  running(id: string) { return this.active.has(id); }
  result(id: string) { return this.finished.get(id); }
  available() { return this.storageAvailable && claudeCliAvailable(); }

  projectChecks(): ClaudeProjectChecks {
    const available = this.available();
    const dirs = new Map<string, string | undefined>();
    return { available, directory(cwd) {
      if (!dirs.has(cwd)) dirs.set(cwd, realDirectory(cwd));
      return dirs.get(cwd);
    } };
  }

  canCreate(cwd: string, checks?: ClaudeProjectChecks) {
    return (checks?.available ?? this.available()) && !!(checks ? checks.directory(cwd) : realDirectory(cwd));
  }

  private save(id: string, owner?: ClaudeOwnership) {
    const stage = `${this.file}.${randomUUID()}.tmp`;
    const next = new Map(this.owned);
    if (owner) next.set(id, owner);
    else next.delete(id);
    try {
      fs.writeFileSync(stage, JSON.stringify({ deviceId: this.deviceId, sessions: [...next.values()] }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(stage, this.file);
      this.owned = next;
    } catch {
      try { fs.rmSync(stage, { force: true }); } catch { /* Best-effort cleanup. */ }
      throw new Error('Claude session ownership could not be saved');
    }
  }

  create(cwd: string): ClaudeOwnership {
    if (!this.available()) throw new Error('Claude Code is unavailable on this device');
    if (!realDirectory(cwd)) throw new Error('Claude project directory is unavailable');
    const owner: ClaudeOwnership = {
      id: randomUUID(), generation: randomUUID(), cwd: path.resolve(cwd), createdAt: Date.now(),
      phase: 'pending', inFlight: false,
    };
    this.save(owner.id, owner);
    return owner;
  }

  original(owner: ClaudeOwnership, transcript: FileSession, checks?: ClaudeProjectChecks): boolean {
    if (owner.phase !== 'started' || transcript.localId !== owner.id || transcript.generation !== owner.generation) return false;
    const directory = checks?.directory ?? realDirectory;
    const cwd = directory(owner.cwd);
    return cwd !== undefined && cwd === directory(transcript.cwd);
  }

  resolve(id: string, transcript?: FileSession, checks?: ClaudeProjectChecks): ClaudeOwnership | undefined {
    const owner = this.get(id);
    if (owner) {
      if (owner.phase === 'pending' ? !transcript : !!transcript && this.original(owner, transcript, checks)) return owner;
      return;
    }
    if (!transcript || transcript.agent !== 'claude-code' || transcript.localId !== id || !uuid.test(id) ||
        !transcript.generation || !uuid.test(transcript.generation) || !Number.isFinite(transcript.createdAt) ||
        !(checks?.directory ?? realDirectory)(transcript.cwd)) return;
    return { id, generation: transcript.generation, cwd: transcript.cwd, createdAt: transcript.createdAt,
      phase: 'started', inFlight: false, external: true };
  }

  canSend(owner: ClaudeOwnership, transcript?: FileSession, checks?: ClaudeProjectChecks) {
    return !owner.inFlight && (owner.phase === 'pending' ? !transcript : !!transcript && this.original(owner, transcript, checks))
      && this.canCreate(owner.cwd, checks);
  }

  async send(id: string, transcript: FileSession | undefined, text: string, completion: Completion) {
    if (this.active.has(id)) throw new Error('Claude Code is already running in this session');
    const previous = this.get(id);
    const owner = this.resolve(id, transcript);
    const bin = cli();
    if (!owner || !bin || !this.canSend(owner, transcript)) throw new Error('Claude Code cannot continue this session');
    const started: ClaudeOwnership = { ...owner, phase: 'started', inFlight: true };
    // An interrupted Node cannot assume that its CLI stopped or that the first prompt was not used.
    this.save(id, started);
    const turn = { owner: started, startSeq: (transcript?.lastSeq ?? 0) + 1 };
    this.active.set(id, turn);
    let spawned = false;
    let failed = false;
    const rollbackUnlaunched = () => {
      this.active.delete(id);
      try { this.save(id, previous); } catch { /* Leave the recorded attempt uncertain. */ }
    };
    const launchError = () => new Error('Claude Code could not be started');
    let child;
    try {
      const operation = owner.phase === 'pending' ? '--session-id' : '--resume';
      child = spawn(bin.command, [...bin.prefix, '-p', operation, id, '--output-format', 'json'],
        { cwd: owner.cwd, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      rollbackUnlaunched();
      throw launchError();
    }
    await new Promise<void>((resolve, reject) => {
      child.stdin.on('error', () => { failed = true; });
      child.on('error', () => {
        failed = true;
        if (!spawned) {
          rollbackUnlaunched();
          reject(launchError());
        }
      });
      child.once('spawn', () => {
        spawned = true;
        this.finished.delete(id);
        child.stdin.end(text);
        resolve();
      });
      child.once('close', code => {
        if (!spawned) return;
        let outcome: Outcome = failed || code !== 0 ? 'failure' : 'unverifiable';
        try { outcome = completion.verify(turn, failed || code !== 0); }
        catch { /* A failure to verify the transcript cannot establish success. */ }
        this.active.delete(id);
        try { this.save(id, { ...started, inFlight: false }); }
        catch { console.warn('[node] Claude session ownership could not be saved'); }
        this.finished.set(id, { time: Date.now(), outcome });
        completion.settled(id);
      });
    });
  }
}
