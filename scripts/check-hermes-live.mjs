import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Linux (Node 24): node scripts/check-hermes-live.mjs [--install /path/to/hermes-agent]
// Offline substitute for the CLI: node scripts/check-hermes-live.mjs --fixture /path/to/fixture.mjs
// Add --bridge to exercise resume and (with the real installation) creation and file transfers.
const runFile = promisify(execFile);
const missingId = '20000101_000000_abc123';
const attachment = {
  name: 'input.txt',
  output: 'echo.txt',
  bytes: Buffer.from('AgentHub Hermes file verification. Synthetic content only.\n'),
};
const fileReply = 'AGENTHUB_FIXTURE_FILE_REPLY';
const prompts = [
  'AgentHub fixture: open a new conversation.',
  'AgentHub fixture: continue the same conversation.',
  'AgentHub fixture: open a continuation candidate.',
  'AgentHub fixture: resume through the compressed parent.',
  'AgentHub fixture: this missing session must not run.',
  'AgentHub fixture: first turn from the Feishu project card.',
  'AgentHub fixture: next turn in the newly created Feishu topic.',
];
const answers = prompts.map((_, i) => `AGENTHUB_FIXTURE_REPLY_${i + 1}`);

function check(value) {
  if (!value) throw new Error();
}

function roles(messages) {
  return messages.filter(m => m?.role === 'user' || m?.role === 'assistant').map(m => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : Array.isArray(m.content)
      ? m.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '',
  }));
}

function pair(index) {
  return [{ role: 'user', content: prompts[index] }, { role: 'assistant', content: answers[index] }];
}

function isInside(directory, target) {
  const relative = path.relative(directory, target);
  return relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function mirrorAttachment(prompt, work, exports) {
  const lines = prompt?.split(/\r?\n/) ?? [];
  const source = lines.find(line => line.startsWith('- ') && line.endsWith(`/${attachment.name}`))?.slice(2);
  const lead = `\uFF1A${exports}/`;
  const exportLine = lines.find(line => line.includes(lead));
  const destination = exportLine?.slice(exportLine.indexOf(lead) + 1);
  check(source && destination && path.isAbsolute(source) && path.isAbsolute(destination));
  check(isInside(path.join(work, '.agenthub', 'inbox', 'hermes'), source) && isInside(path.join(exports, 'hermes'), destination));
  check(fs.realpathSync(source) === source && fs.realpathSync(destination) === destination &&
    fs.lstatSync(source).isFile() && fs.lstatSync(destination).isDirectory());
  check(fs.readFileSync(source).equals(attachment.bytes));
  fs.copyFileSync(source, path.join(destination, attachment.output), fs.constants.COPYFILE_EXCL);
}

function modelFixture(files) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    // Count attempts even when the payload is malformed or unexpected.
    const call = {};
    calls.push(call);
    try {
      const request = JSON.parse(await req.setEncoding('utf8').toArray().then(parts => parts.join('')));
      call.dialogue = roles(request.messages);
      const lastUser = call.dialogue.findLast(message => message.role === 'user');
      const index = prompts.findIndex(prompt => lastUser?.content.includes(prompt));
      let content;
      if (index === -1 && files) {
        mirrorAttachment(lastUser?.content, files.work, files.exports);
        content = fileReply;
      } else {
        check(index >= 0 && index !== 4);
        content = answers[index];
      }
      const common = { id: `chatcmpl-fixture-${calls.length}`, model: 'fixture', created: Math.floor(Date.now() / 1000) };
      const usage = { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 };
      if (request.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = (delta, finish_reason) => ({ ...common, object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }] });
        for (const event of [chunk({ role: 'assistant', content: '' }, null),
          chunk({ content }, null), chunk({}, 'stop'),
          { ...common, object: 'chat.completion.chunk', choices: [], usage }]) {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          ...common, object: 'chat.completion', usage,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }));
      }
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  return { server, calls };
}

function openState(profile, query, writable = false) {
  const file = path.join(profile, 'state.db');
  check(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file);
  const db = new DatabaseSync(file, { readOnly: !writable });
  try { return query(db); }
  finally { db.close(); }
}

function snapshot(profile, id) {
  return openState(profile, db => ({
    session: db.prepare('SELECT * FROM sessions WHERE id = ?').get(id),
    messages: db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id').all(id),
  }));
}

function verifyDialogue(state, work, expected) {
  check(state.session?.cwd === work);
  const dialogue = roles(state.messages.filter(message => message.active === 1));
  check(isDeepStrictEqual(dialogue, expected));
}

export async function main(args, fileIO) {
  const bridge = args.includes('--bridge');
  const cliArgs = args.filter(arg => arg !== '--bridge');
  const fixture = cliArgs[0] === '--fixture';
  const mode = fixture ? 'fixture' : 'live';
  let stage = 'usage';
  let result;
  let temp;
  let server;
  try {
    check(args.length === cliArgs.length + Number(bridge));
    check(!cliArgs.length || (cliArgs.length === 2 && ['--fixture', '--install'].includes(cliArgs[0]) && cliArgs[1]));
    check(fileIO === undefined || (bridge && !fixture && fileIO &&
      ['streamResource', 'uploadFilePath', 'replyFile'].every(key => typeof fileIO[key] === 'function')));
    stage = 'platform';
    check(Number(process.versions.node.split('.')[0]) >= 24 && (fixture || process.platform === 'linux'));
    stage = 'installation';
    const install = fixture ? undefined : fs.realpathSync(cliArgs[1] ?? path.join(os.homedir(), '.hermes', 'hermes-agent'));
    const bin = fixture ? path.resolve(cliArgs[1]) : path.join(install, 'venv', 'bin', 'hermes');
    // A development checkout can load install/.env even with a separate HERMES_HOME.
    check(fixture || !fs.lstatSync(path.join(install, '.env'), { throwIfNoEntry: false }));
    check(fs.statSync(bin).isFile());
    fs.accessSync(bin, fixture ? fs.constants.R_OK : fs.constants.X_OK);

    stage = 'bridge_module';
    const harness = bridge ? await import('../tests/fixtures/hermes-live-bridge.mjs') : undefined;

    stage = 'setup';
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hermes-live-'));
    const root = fs.realpathSync(temp);
    const home = path.join(root, 'home');
    const profile = path.join(home, '.hermes');
    const work = path.join(root, 'work');
    const exports = path.join(root, 'exports');
    const createdViaBridge = bridge && !fixture;
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { mode: 0o700 });
    if (createdViaBridge) fs.mkdirSync(exports, { mode: 0o700 });
    const model = modelFixture(createdViaBridge ? { work, exports } : undefined);
    server = model.server;
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    fs.writeFileSync(path.join(profile, 'config.yaml'), JSON.stringify({
      model: { default: 'fixture', provider: 'custom', api_key: 'fixture', base_url: base },
      memory: { memory_enabled: false, user_profile_enabled: false },
      display: { auto_title: false },
    }), { mode: 0o600 });
    const env = {
      HOME: home, TMPDIR: home, HERMES_HOME: profile,
      PATH: install ? `${path.join(install, 'venv', 'bin')}:/usr/bin:/bin` : '',
      LANG: 'C.UTF-8', OPENAI_API_KEY: 'fixture', OPENAI_BASE_URL: base,
      PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1', TERM: 'dumb',
    };
    if (fixture && process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

    async function turn(index, resume) {
      const args = ['chat', '-Q', ...(resume ? ['--resume', resume] : []), '-q', prompts[index]];
      try {
        const { stderr } = await runFile(fixture ? process.execPath : bin, fixture ? [bin, ...args] : args, {
          cwd: work, env, timeout: 60_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024,
        });
        const ids = [...stderr.matchAll(/^session_id:[ \t]+(\S+)[ \t]*$/gm)];
        return { code: 0, id: ids.length === 1 ? ids[0][1] : undefined };
      } catch (error) {
        return { code: error.code };
      }
    }

    function requireModel(index, count, expected) {
      check(model.calls.length === count);
      const dialogue = model.calls.at(-1)?.dialogue ?? [];
      let next = 0;
      for (const message of dialogue) {
        if (message.role === expected[next]?.role && message.content.includes(expected[next].content)) next++;
      }
      check(next === expected.length && dialogue.findLast(message => message.role === 'user')?.content.includes(prompts[index]));
    }

    stage = 'create';
    const created = await turn(0);
    check(created.code === 0 && created.id && created.id !== missingId);
    requireModel(0, 1, [pair(0)[0]]);
    verifyDialogue(snapshot(profile, created.id), work, pair(0));

    stage = bridge ? 'bridge_resume' : 'resume';
    const resumed = harness
      ? await harness.resumeViaBridge({ env, fixture, bin, work, id: created.id, prompt: prompts[1], answer: answers[1],
        ...(createdViaBridge && {
          create: {
            turns: [5, 6].map(index => ({ prompt: prompts[index], answer: answers[index] })),
            empty(id) {
              check(model.calls.length === 2 && id !== created.id);
              const state = snapshot(profile, id);
              check(state.session?.source === 'cli' && state.messages.length === 0);
              verifyDialogue(state, work, []);
            },
            continued(id, turn) {
              const index = 5 + turn;
              const previous = turn ? pair(5) : [];
              requireModel(index, 3 + turn, [...previous, pair(index)[0]]);
              verifyDialogue(snapshot(profile, id), work, [...previous, ...pair(index)]);
            },
            attachment: {
              ...attachment, exports, answer: fileReply, fileIO,
              begin() { stage = 'bridge_attachment'; },
              complete(id) {
                check(model.calls.length === 5);
                const dialogue = model.calls.at(-1)?.dialogue ?? [];
                const prompt = dialogue.findLast(message => message.role === 'user');
                let next = 0;
                const prior = [...pair(5), ...pair(6)];
                for (const message of dialogue) {
                  if (message.role === prior[next]?.role && message.content.includes(prior[next].content)) next++;
                }
                check(next === prior.length && prompt);
                verifyDialogue(snapshot(profile, id), work, [...prior, prompt, { role: 'assistant', content: fileReply }]);
              },
            },
          },
          resumed() {
            requireModel(1, 2, [...pair(0), pair(1)[0]]);
            stage = 'bridge_create';
          },
        }),
      })
      : await turn(1, created.id);
    check(resumed.code === 0 && resumed.id === created.id);
    if (!createdViaBridge) requireModel(1, 2, [...pair(0), pair(1)[0]]);
    const priorCalls = createdViaBridge ? 5 : 2;
    const resumedState = snapshot(profile, created.id);
    verifyDialogue(resumedState, work, [...pair(0), ...pair(1)]);

    stage = 'missing';
    const missing = await turn(4, missingId);
    check(missing.code === 1 && model.calls.length === priorCalls);
    check(!snapshot(profile, missingId).session && isDeepStrictEqual(snapshot(profile, created.id), resumedState));

    stage = 'continuation_create';
    const tip = await turn(2);
    check(tip.code === 0 && tip.id && tip.id !== created.id && tip.id !== missingId);
    requireModel(2, priorCalls + 1, [pair(2)[0]]);
    verifyDialogue(snapshot(profile, tip.id), work, pair(2));

    stage = 'continuation_setup';
    // Create only the lineage edge in the temporary database; no actual compression is needed.
    openState(profile, db => {
      db.exec('BEGIN');
      check(db.prepare("UPDATE sessions SET end_reason = 'compression', ended_at = ? WHERE id = ?")
        .run(Date.now() / 1000, created.id).changes === 1);
      check(db.prepare('UPDATE sessions SET parent_session_id = ? WHERE id = ?').run(created.id, tip.id).changes === 1);
      db.exec('COMMIT');
    }, true);
    const parentBefore = snapshot(profile, created.id);
    const tipBefore = snapshot(profile, tip.id);

    stage = 'continuation_resume';
    const redirected = await turn(3, created.id);
    check(redirected.code === 0 && redirected.id === tip.id);
    requireModel(3, priorCalls + 2, [...pair(2), pair(3)[0]]);
    const tipAfter = snapshot(profile, tip.id);
    verifyDialogue(tipAfter, work, [...pair(2), ...pair(3)]);
    check(tipAfter.session.parent_session_id === created.id &&
      isDeepStrictEqual(tipAfter.messages.slice(0, tipBefore.messages.length), tipBefore.messages) &&
      isDeepStrictEqual(snapshot(profile, created.id), parentBefore));
    result = { ok: true, mode, modelCalls: model.calls.length, sameSession: true, sameProject: true, priorContext: true,
      missingRejectedWithoutModel: true, compressionRedirect: true, parentUnchanged: true, feishu: bridge,
      ...(createdViaBridge && { feishuCreate: true, feishuFiles: true }) };
  } catch {
    result = { ok: false, mode, stage };
  } finally {
    try {
      if (server?.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      }
    } catch {
      result = { ok: false, mode, stage: 'cleanup' };
    } finally {
      if (temp) {
        try { fs.rmSync(temp, { recursive: true, force: true }); }
        catch { result = { ok: false, mode, stage: 'cleanup' }; }
      }
    }
  }
  return result;
}

if (import.meta.main) {
  const result = await main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
