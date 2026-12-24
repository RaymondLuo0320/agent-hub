import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexWriterStatus } from '../agent/src/codex-writer-status.ts';

test('one-shot Codex diagnostics distinguish an absent file, lock conflict and release without modifying the file',
  { timeout: 20000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'writer test '));
    const dir = join(home, 'thread-writer-locks');
    const file = join(dir, 'test.lock');
    t.after(() => rmSync(home, { recursive: true, maxRetries: 3 }));
    mkdirSync(dir);
    assert.equal(codexWriterStatus('test', home), 'missing');
    assert.deepEqual(readdirSync(dir), []);
    mkdirSync(join(dir, 'directory.lock'));
    assert.equal(codexWriterStatus('directory', home), 'unknown');
    writeFileSync(file, '');
    const win = process.platform === 'win32';
    if (!win && spawnSync('perl', ['-e', 'exit 0']).error) {
      assert.equal(codexWriterStatus('test', home), 'unknown');
      return t.skip('Perl unavailable');
    }
    const child = spawn(win ? 'powershell.exe' : 'perl', win
      ? ['-NonInteractive', '-NoProfile', '-Command', `
        $ErrorActionPreference = 'Stop'
        $f = [IO.File]::Open($env:TEST_FILE, 'Open', 'ReadWrite', 'ReadWrite, Delete')
        $f.Lock(0, 1)
        [Console]::WriteLine('ready')
        [Console]::ReadLine() | Out-Null
        $f.Dispose()`]
      : ['-e', `use Fcntl qw(:flock); open(my $f,'+<',$ENV{TEST_FILE}) or die;
        flock($f, LOCK_EX | LOCK_NB) or die; $|=1; print "ready\\n"; <STDIN>; close($f)`],
    { env: { ...process.env, TEST_FILE: file }, windowsHide: true, timeout: 12000 });
    const closed = once(child, 'close');
    try {
      const [chunk] = await Promise.race([once(child.stdout, 'data'), closed]);
      assert.equal(String(chunk).trim(), 'ready');
      assert.equal(codexWriterStatus('test', home), 'busy');
    } finally {
      child.stdin.end('\n');
      await closed;
    }
    assert.equal(codexWriterStatus('test', home), 'free');
    assert.equal(readFileSync(file, 'utf8'), '');
  });
