import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DoubaoDeliveryError } from '../../shared/types.ts';
import { assignmentPath, doubaoAssignments } from './doubao-work-adapter.ts';
import type { FileSession } from './adapter-projection.ts';

const execute = promisify(execFile);
const source = path.join(import.meta.dirname, 'doubao-work-windows.cs');
const packagedHelper = path.join(import.meta.dirname, '..', 'bin', 'doubao-work.exe');
const windowsRoot = () => process.env.SystemRoot ?? 'C:\\Windows';
function frameworkRoot() {
  if (process.platform !== 'win32') return;
  return ['Framework64', 'Framework'].map(name => path.join(windowsRoot(), 'Microsoft.NET', name, 'v4.0.30319'))
    .find(root => fs.existsSync(path.join(root, 'csc.exe')));
}
const references = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'];

export async function doubaoDesktopStatus() {
  const framework = frameworkRoot();
  const bundled = process.platform === 'win32' && fs.existsSync(packagedHelper);
  const compilerPresent = !!framework && fs.existsSync(source)
    && references.every(name => fs.existsSync(path.join(framework, 'WPF', name + '.dll')));
  let appRunning = false;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execute(path.join(windowsRoot(), 'System32', 'tasklist.exe'),
        ['/NH', '/FO', 'CSV', '/FI', 'IMAGENAME eq DoubaoWork.exe'], { windowsHide: true, timeout: 3000 });
      appRunning = /"DoubaoWork\.exe"/i.test(stdout);
    } catch { /* Still allow history on machines without tasklist. */ }
  }
  return { compilerPresent, appRunning, bundled };
}

export async function prepareDoubaoDesktop(directory: string) {
  const framework = frameworkRoot();
  if (!framework) throw new Error('Windows .NET Framework unavailable');
  const version = createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 16);
  const file = path.join(directory, 'bin', 'doubao-work-' + version + '.exe');
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stage = file + '.' + process.pid + '.tmp';
  try {
    await execute(path.join(framework, 'csc.exe'), ['/nologo', '/target:exe', '/codepage:65001', '/out:' + stage,
      ...references.map(name => '/reference:' + path.join(framework, 'WPF', name + '.dll')), source],
      { windowsHide: true, timeout: 12_000 });
    fs.renameSync(stage, file);
  } finally { fs.rmSync(stage, { force: true }); }
  return file;
}

const unknownDelivery = '投递未确认，请先在豆包工作原会话核对，避免重复发送。';
const desktopErrors: Record<string, string> = {
  window: '无法激活豆包工作窗口。请在当前 Windows 桌面打开豆包工作，消息未发送。',
  target: '未定位到原会话，请在豆包工作侧栏展开或打开该会话。消息未发送。',
  draft: '豆包工作输入框有草稿或正在处理任务，请先在桌面处理。消息未发送。',
  editor: '豆包工作输入框不可用，消息未发送。请检查窗口和输入框。',
  changed: '豆包工作会话或输入框发生变化，已停止发送。请核对桌面草稿。',
};

// Send the prompt via stdin, never on the process command line. Only the
// desktop's new assignment entry can acknowledge delivery, not a button click.
async function submit(exe: string, id: string, text: string): Promise<string> {
  return new Promise(resolve => {
    const child = execFile(exe, [], { windowsHide: true, timeout: 13_000, encoding: 'utf8' },
      (error, stdout) => resolve(error ? 'unknown' : stdout.trim()));
    child.stdin?.on('error', () => { /* The process callback resolves the attempt. */ });
    child.stdin?.end(id + '\n' + text);
  });
}

export class DoubaoWorkWriter {
  private directory: string;
  private helper?: string;
  private nextCheck = 0;
  private busy = false;

  constructor(directory: string) { this.directory = directory; }
  get available() { return !!this.helper; }

  async refresh() {
    if (Date.now() < this.nextCheck) return;
    this.nextCheck = Date.now() + 15_000;
    const { compilerPresent, appRunning, bundled } = await doubaoDesktopStatus();
    try {
      if (!appRunning) this.helper = undefined;
      else if (bundled) this.helper = packagedHelper;
      else this.helper = compilerPresent ? await prepareDoubaoDesktop(this.directory) : undefined;
    } catch {
      this.helper = undefined;
      this.nextCheck = Date.now() + 60_000;
      console.warn('[node] 豆包工作桌面组件无法编译，仅同步历史');
    }
  }

  async send(row: Pick<FileSession, 'localId' | 'file'>, text: string) {
    if (!this.helper) throw new DoubaoDeliveryError(desktopErrors.window);
    if (this.busy) throw new DoubaoDeliveryError('豆包工作输入框正在投递其他消息，请稍后再发。');
    this.busy = true;
    try {
      await deliverDoubaoText(row, text, submit.bind(null, this.helper));
    } finally { this.busy = false; }
  }
}

export async function deliverDoubaoText(row: Pick<FileSession, 'localId' | 'file'>, text: string,
  dispatch: (id: string, text: string) => Promise<string>, receiptMs = 8_000) {
  const file = assignmentPath(row.file);
  const prompt = text.replaceAll('\r\n', '\n').trim();
  let before: string;
  try { before = fs.readFileSync(file, 'utf8'); }
  catch { throw new DoubaoDeliveryError(desktopErrors.target); }
  const status = await dispatch(row.localId, prompt);
  if (status !== 'clicked' && desktopErrors[status]) throw new DoubaoDeliveryError(desktopErrors[status]);
  const until = Date.now() + receiptMs;
  do {
    try {
      const current = fs.readFileSync(file, 'utf8');
      if (current.length > before.length && current.startsWith(before)) {
        const added = doubaoAssignments(current.slice(before.length));
        if (added[0]?.text === prompt) return;
      }
    } catch { /* The client can briefly hold the task file open. */ }
    if (Date.now() >= until) break;
    await delay(150);
  } while (true);
  throw new DoubaoDeliveryError(unknownDelivery);
}
