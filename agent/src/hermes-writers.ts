import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { HermesTarget } from './hermes-adapter.ts';

type Outcome = 'success' | 'failure' | 'unverifiable';
interface Attempt {
  id: string;
  generation: string;
  pid?: number;
  processIdentity?: string;
}
export interface HermesReceipt {
  outcome: Outcome;
  alternates: ReadonlySet<string>;
  unknownDestination: boolean;
  overlapping: boolean;
}
interface Completion {
  verify: (target: HermesTarget, receipt: HermesReceipt) => Outcome;
  settled: () => void;
}
type ClosedTurn = { target: HermesTarget; receipt: Omit<HermesReceipt, 'overlapping'>; completion: Completion };

function bootIdentity() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
  catch { return undefined; }
}

const boot = process.platform === 'linux' ? bootIdentity() : undefined;

function processIdentity(pid: number) {
  if (process.platform !== 'linux') return;
  try {
    // Field 22 is process start time; the command name (field 2) can contain spaces and parentheses.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (['Z', 'X'].includes(fields[0]) || !fields[19]) return;
    return `${boot ?? ''}:${fields[19]}`;
  } catch { return undefined; }
}

function stillRunning(attempt: Attempt) {
  if (!attempt.pid) return false;
  if (process.platform === 'linux') {
    const current = processIdentity(attempt.pid);
    return current !== undefined && (attempt.processIdentity === undefined || current === attempt.processIdentity);
  }
  // Only executable fixtures are supported outside Linux. Signal zero does not stop the process.
  try { process.kill(attempt.pid, 0); return true; }
  catch { return false; }
}

function cli() {
  const override = process.env.AGENTHUB_HERMES_BIN?.trim();
  const candidates = override ? [override] : [
    path.join(os.homedir(), '.hermes', 'hermes-agent', 'venv', 'bin', 'hermes'),
    path.join(os.homedir(), '.local', 'bin', 'hermes'),
  ];
  for (const file of candidates) {
    if (!path.isAbsolute(file)) continue;
    const script = Boolean(override && path.extname(file) === '.mjs');
    if (!script && process.platform !== 'linux') continue;
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, script ? fs.constants.R_OK : fs.constants.X_OK);
      return script ? { command: process.execPath, prefix: [file] } : { command: file, prefix: [] };
    } catch { /* Look for the next standard installation. */ }
  }
}

export function hermesCliAvailable() { return !!cli(); }

function createInstall() {
  const selected = cli();
  if (!selected || selected.prefix.length || process.platform !== 'linux') return;
  try {
    const executable = fs.realpathSync(selected.command);
    const bin = path.dirname(executable);
    const venv = path.dirname(bin);
    if (path.basename(executable) !== 'hermes' || path.basename(bin) !== 'bin' || path.basename(venv) !== 'venv') return;
    const install = path.dirname(venv);
    const python = path.join(bin, 'python');
    if (!fs.statSync(python).isFile() || !fs.statSync(path.join(install, 'hermes_state.py')).isFile() ||
        !fs.statSync(path.join(venv, 'pyvenv.cfg')).isFile()) return;
    fs.accessSync(python, fs.constants.X_OK);
    // Keep the Python symlink in the venv; resolving it would bypass the venv.
    return { install, python };
  } catch { /* Standalone launchers remain resume-only. */ }
}

const createSession = `
import sys
from pathlib import Path

install, profile, cwd, anchor, requested, owner = sys.argv[1:]
sys.path.insert(0, install)
from hermes_state import SessionDB

state = Path(profile) / "state.db"
if not state.is_file():
    sys.exit(4)
db = SessionDB(db_path=state)
try:
    project = db.get_session(anchor)
    if project is None or project.get("source") != "cli" or project.get("cwd") != cwd or project.get("archived"):
        sys.exit(4)
    if db.get_session(requested) is None:
        db.create_session(requested, "cli", cwd=cwd, user_id=owner)
    row = db.get_session(requested)
    if row is None or row.get("source") != "cli" or row.get("cwd") != cwd or row.get("user_id") != owner:
        sys.exit(3)
finally:
    db.close()
`;

export class HermesWriters {
  private file: string;
  private deviceId: string;
  private pending = new Map<string, Attempt>();
  private active = new Map<string, HermesTarget>();
  private closed = new Map<string, ClosedTurn>();
  private finished = new Map<string, { generation: string; time: number; outcome: Outcome }>();
  private storageAvailable = true;

  constructor(directory: string, deviceId: string) {
    this.file = path.join(directory, 'hermes-writers.json');
    this.deviceId = deviceId;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved?.deviceId !== deviceId || !Array.isArray(saved.attempts)) throw new Error();
      for (const row of saved.attempts as Attempt[]) {
        if (typeof row?.id !== 'string' || !row.id || typeof row.generation !== 'string' || !row.generation ||
            (row.pid !== undefined && (!Number.isSafeInteger(row.pid) || row.pid <= 0)) ||
            (row.processIdentity !== undefined && typeof row.processIdentity !== 'string') ||
            this.pending.has(row.id)) throw new Error();
        this.pending.set(row.id, row);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.pending.clear();
        this.storageAvailable = false;
        console.warn('[node] Hermes resume journal unavailable');
      }
    }
  }

  available() { return this.storageAvailable && hermesCliAvailable(); }
  canCreate() { return this.storageAvailable && !!createInstall(); }
  createOwner() { return `agenthub:feishu:${this.deviceId}`; }

  async create(localId: string, project: HermesTarget) {
    const installation = this.storageAvailable ? createInstall() : undefined;
    if (!installation) throw new Error('Hermes session creation is unavailable');
    const failed = () => new Error('Hermes could not create the session');
    let child;
    try {
      child = spawn(installation.python, ['-I', '-B', '-c', createSession, installation.install,
        project.profile, project.cwd, project.id, localId, this.createOwner()], {
        cwd: project.cwd, env: { ...process.env, HERMES_HOME: project.profile },
        stdio: 'ignore', windowsHide: true,
      });
    } catch { throw failed(); }
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => reject(failed()));
      child.once('close', code => {
        if (code === 0) resolve();
        else if (code === 3) reject(new Error('Hermes session ID is already in use'));
        else if (code === 4) reject(new Error('Hermes project state is unavailable'));
        else reject(failed());
      });
    });
  }

  running(id: string) { return this.active.get(id); }
  anyRunning() { return this.active.size > 0; }
  recovering(id: string) {
    const attempt = this.pending.get(id);
    return !!attempt && !this.running(id) && stillRunning(attempt);
  }
  anyRecovering() {
    for (const id of this.pending.keys()) if (this.recovering(id)) return true;
    return false;
  }
  interrupted(id: string, generation: string) {
    return !this.running(id) && this.pending.get(id)?.generation === generation;
  }
  unattributed(id: string) {
    const attempt = this.pending.get(id);
    return !!attempt && !attempt.pid && !this.running(id);
  }
  result(id: string, generation: string) {
    const result = this.finished.get(id);
    return result?.generation === generation ? result : undefined;
  }

  private save(id: string, attempt?: Attempt) {
    const stage = `${this.file}.${randomUUID()}.tmp`;
    const next = new Map(this.pending);
    if (attempt) next.set(id, attempt);
    else next.delete(id);
    try {
      fs.writeFileSync(stage, JSON.stringify({ deviceId: this.deviceId, attempts: [...next.values()] }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(stage, this.file);
      this.pending = next;
    } catch {
      try { fs.rmSync(stage, { force: true }); } catch { /* Only the staged file was created by this attempt. */ }
      throw new Error('Hermes resume could not be recorded');
    }
  }

  private finishBatch() {
    // A parallel CLI can have written to another turn's original session before reporting its redirect.
    if (this.closed.size !== this.active.size || !this.closed.size) return;
    const batch = [...this.closed.values()];
    const unresolved = batch.filter(turn => turn.receipt.unknownDestination);
    const alternates = new Set(batch.flatMap(turn => [...turn.receipt.alternates]));
    const results = batch.map(turn => {
      const overlapping = alternates.has(turn.target.id) || unresolved.some(other => other !== turn);
      let outcome: Outcome = turn.receipt.outcome === 'failure' ? 'failure' : 'unverifiable';
      try { outcome = turn.completion.verify(turn.target, { ...turn.receipt, overlapping }); }
      catch { /* No verified reply can be published from a failed scan. */ }
      return outcome;
    });
    this.closed.clear();
    for (const [index, { target: { id, generation } }] of batch.entries()) {
      this.active.delete(id);
      try { this.save(id); }
      catch { console.warn('[node] Hermes resume journal could not be cleared'); }
      this.finished.set(id, { generation, time: Date.now(), outcome: results[index] });
    }
    for (const { completion } of batch) completion.settled();
  }

  async send(target: HermesTarget, text: string, preflight: () => void, completion: Completion) {
    const { id, generation } = target;
    if (this.running(id) || this.recovering(id)) throw new Error('Hermes is already running in this session');
    const bin = this.storageAvailable ? cli() : undefined;
    if (!bin) throw new Error('Hermes CLI is unavailable on this device');

    const previous = this.pending.get(id);
    // A Node process can exit while the CLI is still writing to its original history.
    this.save(id, { id, generation });
    this.active.set(id, target);
    const rollbackUnlaunched = () => {
      this.active.delete(id);
      try { this.save(id, previous); } catch { /* Keep the existing attempt marked uncertain. */ }
      this.finishBatch();
    };
    const launchError = () => new Error('Hermes CLI could not be started');
    try { preflight(); }
    catch (error) { rollbackUnlaunched(); throw error; }
    let child;
    try {
      const query = text.startsWith('-') ? [`-q=${text}`] : ['-q', text];
      child = spawn(bin.command, [...bin.prefix, 'chat', '-Q', '--resume', id, ...query], {
        cwd: target.cwd, env: { ...process.env, HERMES_HOME: target.profile },
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
      });
    } catch {
      rollbackUnlaunched();
      throw launchError();
    }
    if (child.pid) {
      try { this.save(id, { id, generation, pid: child.pid, processIdentity: processIdentity(child.pid) }); }
      catch { console.warn('[node] Hermes CLI process identity could not be saved'); }
    }
    let spawned = false;
    let processError = false;
    const ids = new Set<string>();
    let receiptLines = 0;
    let malformed = false;
    const lines = createInterface({ input: child.stderr!, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.startsWith('session_id:')) return;
      const match = /^session_id:[ \t]+(\S+)[ \t]*$/.exec(line);
      receiptLines++;
      if (!match) malformed = true;
      else ids.add(match[1]);
    });
    return new Promise<void>((resolve, reject) => {
      child.on('error', () => {
        processError = true;
        if (!spawned) {
          rollbackUnlaunched();
          reject(launchError());
        }
      });
      child.once('spawn', () => {
        spawned = true;
        this.finished.delete(id);
        resolve();
      });
      child.once('close', code => {
        if (!spawned) return;
        const unknownDestination = malformed || receiptLines !== 1;
        const outcome = unknownDestination || !ids.has(id) ? 'unverifiable' : processError || code !== 0 ? 'failure' : 'success';
        const alternates = new Set([...ids].filter(receipt => receipt !== id));
        this.closed.set(id, { target, receipt: { outcome, alternates, unknownDestination }, completion });
        this.finishBatch();
      });
    });
  }
}
