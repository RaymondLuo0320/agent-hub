import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const secret = 'PRIVATE_FIXTURE_HERMES_DIAGNOSTIC';
const childModule = fileURLToPath(import.meta.url);
const script = fileURLToPath(new URL('../scripts/check-hermes-live.mjs', import.meta.url));

// The smoke check runs the fixture as a subprocess with the same CLI arguments as Hermes.
async function fixtureCli(args: string[]) {
  const [chat, quiet, option, targetOrPrompt, query, resumedPrompt] = args;
  const resume = option === '--resume' ? targetOrPrompt : undefined;
  const prompt = resume ? resumedPrompt : targetOrPrompt;
  assert.equal(chat, 'chat');
  assert.equal(quiet, '-Q');
  assert.equal(resume ? query : option, '-q');
  assert.equal(args.length, resume ? 6 : 4);
  assert.equal(process.env.AGENTHUB_PARENT_SECRET, undefined);
  assert.equal(process.env.HTTPS_PROXY, undefined);
  const bin = process.env.PATH?.split(':')[0];
  assert.equal(process.env.PATH, bin ? `${bin}:/usr/bin:/bin` : '');
  if (bin) assert.ok(fs.statSync(path.join(bin, 'hermes')).isFile());
  const home = process.env.HOME!;
  const profile = process.env.HERMES_HOME!;
  assert.equal(process.env.TMPDIR, home);
  assert.equal(profile, path.join(home, '.hermes'));
  assert.equal(process.cwd(), path.join(path.dirname(home), 'work'));
  const { model, display, memory } = JSON.parse(fs.readFileSync(path.join(profile, 'config.yaml'), 'utf8'));
  assert.deepEqual([model.default, model.provider, model.api_key], ['fixture', 'custom', 'fixture']);
  assert.deepEqual([display.auto_title, memory.memory_enabled, memory.user_profile_enabled], [false, false, false]);
  assert.equal(model.base_url, process.env.OPENAI_BASE_URL);
  assert.equal(process.env.OPENAI_API_KEY, 'fixture');
  assert.match(model.base_url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);

  const fault = path.basename(childModule);
  const db = new DatabaseSync(path.join(profile, 'state.db'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, cwd TEXT, parent_session_id TEXT, ended_at REAL, end_reason TEXT,
      source TEXT DEFAULT 'cli', title TEXT, git_repo_root TEXT, started_at REAL DEFAULT 1760000000,
      archived INTEGER DEFAULT 0, model_config TEXT, user_id TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, active INTEGER DEFAULT 1,
      timestamp REAL DEFAULT 1760000001
    );`);
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(resume ?? '');
    const id = resume
      ? session?.end_reason === 'compression' && fault !== 'wrong-tip.ts'
        ? db.prepare('SELECT id FROM sessions WHERE parent_session_id = ?').get(resume)?.id as string
        : resume
      : `fixture-session-${Number(db.prepare('SELECT COUNT(*) AS count FROM sessions').get()?.count) + 1}`;
    const history = db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY id').all(id);
    const stream = Boolean(resume);
    const requestModel = () => fetch(`${model.base_url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'fixture', stream,
        messages: [...(fault === 'forgot-context.ts' ? [] : history), { role: 'user', content: prompt }] }),
    });
    if (resume && !session) {
      if (fault === 'called-model.ts') assert.equal((await requestModel()).status, 400);
      process.exitCode = 1;
      return;
    }
    if (!session) db.prepare('INSERT INTO sessions(id, cwd) VALUES (?, ?)').run(id, process.cwd());
    const response = await requestModel();
    assert.ok(response.ok);
    let answer;
    if (stream) {
      assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
      const events = (await response.text()).trim().split('\n\n').map(event => event.slice('data: '.length));
      assert.equal(events.pop(), '[DONE]');
      answer = events.map(event => JSON.parse(event).choices?.[0]?.delta?.content ?? '').join('');
    } else {
      answer = (await response.json()).choices[0].message.content;
    }
    const message = db.prepare('INSERT INTO messages(session_id,role,content) VALUES (?,?,?)');
    message.run(id, 'user', prompt);
    message.run(id, 'assistant', fault === 'bad-transcript.ts' ? secret : answer);
    console.log(answer);
    console.error(`${secret} ${profile}\nsession_id: ${id}`);
  } finally {
    db.close();
  }
}

if (process.argv[2] === 'chat') {
  await fixtureCli(process.argv.slice(2));
} else {
  test('Hermes smoke verifies CLI continuity, loopback requests and isolated database state', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes fixture # '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const temp = path.join(root, 'temp');
    fs.mkdirSync(temp);
    const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp,
      AGENTHUB_PARENT_SECRET: secret, HTTPS_PROXY: 'http://127.0.0.1:1' };

    function run(args: string[], status: number) {
      const result = spawnSync(process.execPath, ['--no-warnings', script, ...args], {
        encoding: 'utf8', env, timeout: 15_000, windowsHide: true,
      });
      assert.ifError(result.error);
      assert.equal(result.status, status, result.stdout);
      assert.equal(result.stderr, '');
      assert.ok(!result.stdout.includes(secret) && !result.stdout.includes('fixture-session-') &&
        !result.stdout.includes('AGENTHUB_FIXTURE_REPLY') && !result.stdout.includes(root));
      assert.deepEqual(fs.readdirSync(temp), []);
      return JSON.parse(result.stdout);
    }

    const expected = {
      ok: true, mode: 'fixture', modelCalls: 4, sameSession: true, sameProject: true, priorContext: true,
      missingRejectedWithoutModel: true, compressionRedirect: true, parentUnchanged: true, feishu: false,
    };
    assert.deepEqual(run(['--fixture', childModule], 0), expected);
    assert.deepEqual(run(['--bridge', '--fixture', childModule], 0), { ...expected, feishu: true });
    for (const [fault, stage] of [
      ['bad-transcript.ts', 'create'],
      ['forgot-context.ts', 'resume'],
      ['called-model.ts', 'missing'],
      ['wrong-tip.ts', 'continuation_resume'],
    ]) {
      const cli = path.join(root, fault);
      fs.copyFileSync(childModule, cli);
      assert.deepEqual(run(['--fixture', cli], 1), { ok: false, mode: 'fixture', stage });
    }
    assert.deepEqual(run(['--fixture'], 1), { ok: false, mode: 'fixture', stage: 'usage' });
    if (process.platform === 'linux') {
      const install = path.join(root, 'local install');
      const bin = path.join(install, 'venv', 'bin');
      const called = path.join(root, 'executable-was-called');
      fs.mkdirSync(bin, { recursive: true });
      fs.symlinkSync(path.join(install, 'missing-env'), path.join(install, '.env'));
      fs.writeFileSync(path.join(bin, 'hermes'), `#!/bin/sh\ntouch '${called}'\n`, { mode: 0o700 });
      assert.deepEqual(run(['--install', install], 1), { ok: false, mode: 'live', stage: 'installation' });
      assert.equal(fs.existsSync(called), false);
    }
  });

  test('Hermes bridge with an official-shaped venv creates a session and roundtrips a synthetic file', {
    skip: process.platform !== 'linux',
  }, async t => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes install # '));
    t.after(() => fs.rmSync(install, { recursive: true, force: true }));
    const venv = path.join(install, 'venv');
    const setup = spawnSync('python3', ['-m', 'venv', '--without-pip', venv], { encoding: 'utf8' });
    if ((setup.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      t.skip('Python is not installed');
      return;
    }
    assert.ifError(setup.error);
    assert.equal(setup.status, 0, setup.stderr);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const bin = path.join(venv, 'bin');
    fs.writeFileSync(path.join(bin, 'hermes'),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(childModule)} "$@"\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(install, 'hermes_state.py'), `
import os
import sqlite3
import sys
from pathlib import Path

assert Path(sys.prefix) == Path(__file__).parent / "venv"

class SessionDB:
    def __init__(self, db_path):
        assert db_path == Path(os.environ["HERMES_HOME"]) / "state.db"
        self.db = sqlite3.connect(db_path)
        self.db.row_factory = sqlite3.Row

    def get_session(self, session_id):
        row = self.db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        return None if row is None else dict(row)

    def create_session(self, session_id, source, *, cwd, user_id):
        assert source == "cli" and cwd == os.getcwd() and user_id.startswith("agenthub:feishu:")
        self.db.execute("INSERT INTO sessions (id, source, cwd, user_id) VALUES (?, ?, ?, ?)", (session_id, source, cwd, user_id))
        self.db.commit()

    def close(self):
        self.db.close()
`);
    const report = spawnSync(process.execPath, ['--no-warnings', script, '--bridge', '--install', install], {
      encoding: 'utf8', timeout: 20_000,
    });
    assert.ifError(report.error);
    assert.equal(report.status, 0, report.stdout);
    assert.equal(report.stderr, '');
    const expected = {
      ok: true, mode: 'live', modelCalls: 7, sameSession: true, sameProject: true, priorContext: true,
      missingRejectedWithoutModel: true, compressionRedirect: true, parentUnchanged: true, feishu: true, feishuCreate: true,
      feishuFiles: true,
    };
    assert.deepEqual(JSON.parse(report.stdout), expected);
    const { main } = await import(new URL('../scripts/check-hermes-live.mjs', import.meta.url).href);
    const bytes = Buffer.from('AgentHub Hermes file verification. Synthetic content only.\n');
    const calls: string[] = [];
    assert.deepEqual(await main(['--bridge', '--install', install], {
      async *streamResource(message: string, attachment: unknown) {
        assert.equal(message, 'om_hermes_smoke_attachment');
        assert.deepEqual(attachment, { type: 'file', name: 'input.txt', key: 'file_hermes_smoke_input' });
        calls.push('stream');
        yield bytes;
      },
      async uploadFilePath(name: string, payload: string) {
        assert.equal(name, 'echo.txt');
        assert.deepEqual(fs.readFileSync(payload), bytes);
        calls.push('upload');
        return 'file_fixture_key';
      },
      async replyFile(root: string, key: string, uuid: string) {
        assert.match(root, /^om_hermes_smoke_\d+$/);
        assert.equal(key, 'file_fixture_key');
        assert.ok(uuid);
        calls.push('reply');
      },
    }), expected);
    assert.deepEqual(calls, ['stream', 'upload', 'reply']);
  });
}
