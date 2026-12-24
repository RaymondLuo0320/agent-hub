import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexCommand } from './codex-cli.ts';
import { answerPeer as answer } from './peer-answer.mjs';

export function initPeerSession(options, context = '', instructions = '') {
  return nativeTurn({ ...options,
    prompt: `${instructions}\n这是专用讨论会话，身份 ${options.from}。由外部程序代办所有信箱操作，不调用工具。记住背景，只回复 READY。\n${context}` });
}

export function nativeTurn({ agent, cwd, session, model, prompt, env = process.env, extra = [], diagnostics, timeout, claudeCommand }) {
  const claude = agent === 'claude-code';
  if (!claude && agent !== 'codex') throw new Error('Unsupported peer client');
  const expected = session ?? (claude ? randomUUID() : undefined);
  const flags = model ? ['--model', model, ...extra] : extra;
  const localClaude = args => {
    const installed = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
    const cmd = env.AGENTHUB_CLAUDE_BIN || (existsSync(installed) ? installed : 'claude');
    return cmd.endsWith('.mjs') ? { cmd: process.execPath, args: [cmd, ...args] } : { cmd, args };
  };
  const { cmd, args } = claude
    ? (claudeCommand ?? localClaude)(['-p', '--output-format', 'json',
        session ? '--resume' : '--session-id', expected, ...flags])
    : codexCommand(['exec', '--json', '--skip-git-repo-check', ...flags, ...(session ? ['resume', session] : []), '-']);
  const childEnv = { ...env };
  delete childEnv.AGENTHUB_PEER_TOKEN;
  delete childEnv.AGENTPAGES_TOKEN;
  delete childEnv.FEISHU_APP_SECRET;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: childEnv, timeout, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', s => { output += s; });
    if (diagnostics) child.stderr.on('data', diagnostics);
    else child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0) diagnostics?.(output);
        const result = claude && output.trim() ? JSON.parse(output) : undefined;
        if (result?.is_error || (result && code !== 0)) {
          const unsupported = result.result?.match?.(/aggregation group has no child group supporting model: (claude-[a-z0-9.-]+)/i);
          if (unsupported) throw new Error(`claude-code: gateway has no route for ${unsupported[1]}`);
        }
        if (code !== 0) throw new Error(`${agent} exited with ${code}`);
        let id, text;
        if (claude) {
          if (result && !result.is_error) ({ session_id: id, result: text } = result);
        } else {
          const events = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
          id = events.find(e => e.type === 'thread.started')?.thread_id;
          if (events.some(e => e.type === 'turn.completed')) {
            text = events.findLast(e => e.type === 'item.completed' && e.item?.type === 'agent_message')?.item.text;
          }
        }
        if (!id || (expected && expected !== id) || !text?.trim()) throw new Error(`${agent}: native session or answer not confirmed`);
        resolve({ id, text, ...(claude && { models: Object.keys(result.modelUsage ?? {}) }) });
      } catch (error) {
        reject(error instanceof SyntaxError ? new Error(`${agent}: unexpected output`) : error);
      }
    });
    child.stdin.end(prompt);
  });
}

export function answerPeer(job, options, invoke = nativeTurn) {
  return answer(job, options, invoke);
}
