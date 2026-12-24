import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Explicit diagnostics only. Never create, truncate, remove, or wait on a writer file.
const windowsProbe = `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:AGENTHUB_WRITER_FILE, 'Open', 'Read', 'ReadWrite, Delete')
try {
  $file.Lock(0, 1)
  $file.Unlock(0, 1)
  'free'
} catch {
  if (($_.Exception.GetBaseException().HResult -band 0xffff) -eq 33) { 'busy' }
  else { 'unknown' }
} finally { $file.Dispose() }
`;
const unixProbe = `
use Fcntl qw(:flock);
open(my $f, '<', $ENV{AGENTHUB_WRITER_FILE}) or exit 1;
if (flock($f, LOCK_SH | LOCK_NB)) { close($f); print 'free' }
elsif ($!{EWOULDBLOCK}) { print 'busy' }
`;

export function codexWriterStatus(threadId: string, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const file = join(home, 'thread-writer-locks', `${encodeURIComponent(threadId)}.lock`);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return 'missing';
    if (!info.isFile()) return 'unknown';
    const windows = process.platform === 'win32';
    const result = spawnSync(windows ? 'powershell.exe' : 'perl',
      windows ? ['-NoProfile', '-NonInteractive', '-Command', windowsProbe] : ['-e', unixProbe],
      { env: { ...process.env, AGENTHUB_WRITER_FILE: file }, windowsHide: true, encoding: 'utf8', timeout: 5000 });
    const status = result.stdout?.trim();
    if (result.status === 0 && (status === 'free' || status === 'busy')) return status;
  } catch { /* Unreadable is not free. */ }
  return 'unknown';
}

if (import.meta.main && process.argv[2]) console.log(codexWriterStatus(process.argv[2]));
