import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseFeishuEvent, reactionAlreadyAbsent, validId, type FeishuEvent, type FeishuScope, type FeishuTransport } from './feishu.ts';
import { defaultCliApp } from './feishu-defaults.ts';

const profile = process.env.AGENTHUB_FEISHU_CLI_PROFILE?.trim() || 'agenthub-feishu';
const appId = process.env.AGENTHUB_FEISHU_CLI_APP_ID?.trim() || defaultCliApp;
const textKey = 'im.message.receive_v1';
const cardKey = 'card.action.trigger';
const flags = ['--profile', profile, '--as', 'bot'];
type Key = typeof textKey | typeof cardKey;
type Fields = Record<string, unknown>;
type Start = (args: string[], cwd?: string) => ChildProcessWithoutNullStreams;

const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
function json(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return undefined; }
}
const ownerId = (value: unknown): value is string => validId(value, 'ou_') && value.length > 3;

export function localFeishuCli(): Start | undefined {
  const paths = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'win32' && process.env.APPDATA) paths.push(join(process.env.APPDATA, 'npm'));
  const executable = paths.flatMap(path => process.platform === 'win32'
    ? [join(path, 'lark-cli.exe'), join(path, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe')]
    : [join(path, 'lark-cli')]).find(path => existsSync(path));
  if (!executable) return;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LARKSUITE_|FEISHU_)/i.test(key)));
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1';
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
  return (args, cwd) => spawn(executable, args, { env, cwd, windowsHide: true });
}

function command(start: Start, args: string[], input?: string, cwd?: string, readApiError = false): Promise<unknown> {
  return new Promise(resolve => {
    const child = start(args, cwd);
    let output = '', stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 25_000);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    if (readApiError) {
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < 32_000) stderr += chunk;
      });
    } else child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (output.length < 128_000) output += chunk;
    });
    child.on('error', () => { clearTimeout(timer); resolve(undefined); });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) return resolve(undefined);
      if (code === 0) return resolve(json(output));
      const error = readApiError ? fields(json(stderr)) : {};
      resolve(error.ok === false ? error : undefined);
    });
  });
}

export async function resolveFeishuCli(start: Start, env = process.env): Promise<FeishuScope | undefined> {
  // The compact CLI event schema does not carry tenant keys. Use the SDK for a pinned tenant.
  if (env.FEISHU_TENANT_KEY?.trim() || (env.FEISHU_APP_ID?.trim() && env.FEISHU_APP_ID.trim() !== appId)) return;
  const profiles = await command(start, ['profile', 'list', '--profile', profile]);
  if (!Array.isArray(profiles)) return;
  const matching = profiles.map(fields).filter(row => row.appId === appId
    || (typeof row.name === 'string' && row.name.toLowerCase() === profile.toLowerCase()));
  if (matching.length !== 1 || matching[0].name !== profile || matching[0].appId !== appId
    || matching[0].brand !== 'feishu') return;

  const explicit = env.FEISHU_OWNER_OPEN_ID?.trim();
  if (explicit) return env.FEISHU_APP_ID?.trim() === appId && ownerId(explicit) ? { appId, owner: explicit } : undefined;

  const details = fields(await command(start, ['api', 'GET', `/open-apis/application/v6/applications/${appId}`,
    ...flags, '--params', JSON.stringify({ lang: 'zh_cn', user_id_type: 'open_id' }), '--format', 'json']));
  const app = fields(fields(details.data).app);
  const id = fields(app.owner).owner_id;
  if (details.ok !== true || details.identity !== 'bot' || details.dry_run === true || app.app_id !== appId || !ownerId(id)) return;
  return { appId, owner: id };
}

export function parseFeishuCliEvent(cfg: FeishuScope, key: Key, data: unknown): FeishuEvent | undefined {
  const row = fields(data);
  if (cfg.appId !== appId || cfg.tenant || row.type !== key) return;
  if (key === textKey) {
    if (typeof row.content !== 'string') return;
    return parseFeishuEvent(cfg, 'text', {
      app_id: appId, sender: { sender_type: row.sender_type, sender_id: { open_id: row.sender_id } },
      message: {
        chat_type: row.chat_type, chat_id: row.chat_id,
        // The CLI has already rendered post content into a plain string.
        message_type: row.message_type === 'post' ? 'text' : row.message_type,
        message_id: row.message_id, root_id: row.root_id, parent_id: row.reply_to, thread_id: row.thread_id,
        content: JSON.stringify({ text: row.content }),
      },
    });
  }
  if (row.host !== 'im_message' || (row.chat_type !== undefined && row.chat_type !== 'p2p')
    || typeof row.action_value !== 'string' || row.action_value.length > 1024) return;
  // The CLI omits chat_type for callbacks. The DM and topic handlers still require a matching
  // scoped chat/root from a bot-created private card before executing any callback operation.
  return parseFeishuEvent(cfg, 'action', {
    app_id: appId, event_id: row.event_id, operator: { open_id: row.operator_id },
    context: { open_chat_id: row.chat_id, open_message_id: row.message_id },
    action: { value: json(row.action_value), input_value: row.input_value },
  });
}

export async function feishuCliIdle(start: Start) {
  const status = fields(await command(start, ['event', 'status', '--current', '--profile', profile, '--json']));
  if (!Array.isArray(status.apps) || status.apps.length !== 1) return false;
  const app = fields(status.apps[0]);
  return app.app_id === appId && app.status === 'not_running' && app.running === false;
}

export function startFeishuCli(start: Start, cfg: FeishuScope, onEvent: (event: FeishuEvent) => void) {
  const listeners = ([textKey, cardKey] as const).map(key => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopChild: (() => void) | undefined;
    let childClosed: Promise<void> | undefined;
    let delay = 1000;
    const launch = () => {
      const child = start(['event', 'consume', key, ...flags]);
      const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
      let ready = false;
      let kill: ReturnType<typeof setTimeout> | undefined;
      stopChild = () => {
        child.stdin.end();
        kill ??= setTimeout(() => child.kill(), 5000);
      };
      const timeout = setTimeout(stopChild, 30_000);
      child.stdin.on('error', () => {});
      child.on('error', () => {});
      stderr.on('line', line => {
        if (!stopped && !ready && line === `[event] ready event_key=${key}`) {
          ready = true;
          delay = 1000;
          clearTimeout(timeout);
          console.log(`[feishu] CLI listener ready: ${key}`);
        }
      });
      stdout.on('line', line => {
        if (stopped || !ready || line.length > 128_000) return;
        const event = parseFeishuCliEvent(cfg, key, json(line));
        if (event) {
          try { onEvent(event); } catch { console.error('[feishu] failed to queue event'); }
        }
      });
      childClosed = new Promise(resolve => child.once('close', () => {
        clearTimeout(timeout);
        clearTimeout(kill);
        stopChild = undefined;
        resolve();
        if (stopped) return;
        console.error(`[feishu] CLI listener unavailable: ${key}; retrying`);
        retry = setTimeout(launch, delay);
        delay = Math.min(delay * 2, 60_000);
      }));
    };
    launch();
    return () => {
      stopped = true;
      clearTimeout(retry);
      stopChild?.();
      return childClosed;
    };
  });
  let stopping: Promise<void> | undefined;
  return () => stopping ??= Promise.all(listeners.map(stop => stop())).then(async () => {
    // Target only this app. Without --force the CLI refuses to stop a bus with active consumers.
    await command(start, ['event', 'stop', '--app-id', appId, '--profile', profile, '--json']);
  });
}

export class FeishuCliTransport implements FeishuTransport {
  private start: Start;
  private owner: string;
  constructor(start: Start, cfg: FeishuScope) {
    this.start = start;
    this.owner = cfg.owner;
  }

  private async im(args: string[], input?: string, cwd?: string, deletingReaction = false): Promise<Fields> {
    const result = fields(await command(this.start, ['im', ...args, ...flags, '--format', 'json'], input, cwd, deletingReaction));
    if (deletingReaction && result.ok === false && result.identity === 'bot' && reactionAlreadyAbsent(fields(result.error).code)) return {};
    if (result.ok !== true || result.identity !== 'bot' || result.dry_run === true) {
      throw new Error('Feishu CLI request failed');
    }
    return fields(result.data);
  }

  async createRoot(card: unknown, idempotencyKey: string) {
    const result = await this.im(['+messages-send', '--user-id', this.owner, '--msg-type', 'interactive',
      '--content', '-', '--idempotency-key', idempotencyKey], JSON.stringify(card));
    if (!validId(result.message_id, 'om_') || !validId(result.chat_id, 'oc_')) throw new Error('Feishu did not confirm DM root and chat');
    return { root: result.message_id, chat: result.chat_id, ...this.thread(result) };
  }

  async updateRoot(root: string, card: unknown) {
    await this.im(['messages', 'patch', '--message-id', root, '--data', '-'], JSON.stringify({ content: JSON.stringify(card) }));
  }

  reply(root: string, text: string, idempotencyKey: string) {
    return this.replyMessage(root, 'text', { text }, idempotencyKey);
  }

  replyCard(root: string, card: unknown, idempotencyKey: string) {
    return this.replyMessage(root, 'interactive', card, idempotencyKey);
  }

  replyFile(root: string, key: string, idempotencyKey: string) {
    return this.replyMessage(root, 'file', { file_key: key }, idempotencyKey);
  }

  async addReaction(message: string, emoji: string) {
    const result = await this.im(['reactions', 'create', '--params', JSON.stringify({ message_id: message }), '--data', '-'],
      JSON.stringify({ reaction_type: { emoji_type: emoji } }));
    if (typeof result.reaction_id !== 'string' || !result.reaction_id) throw new Error('Feishu did not confirm reaction');
    return result.reaction_id;
  }

  async removeReaction(message: string, reactionId: string) {
    await this.im(['reactions', 'delete', '--params', JSON.stringify({ message_id: message, reaction_id: reactionId })], undefined, undefined, true);
  }

  async uploadFile(name: string, bytes: Buffer) {
    if (!bytes.length) throw new Error('Invalid Feishu upload size');
    const dir = await mkdtemp(join(tmpdir(), 'agenthub-feishu-'));
    const path = join(dir, 'payload');
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      return await this.uploadFilePath(name, path);
    } finally {
      await rm(path, { force: true });
      await rmdir(dir).catch(() => {});
    }
  }

  async uploadFilePath(name: string, path: string) {
    if (!(await stat(path)).size) throw new Error('Invalid Feishu upload size');
    const result = await this.im(['files', 'create', '--file', `file=${basename(path)}`, '--data', '-'],
      JSON.stringify({ file_type: 'stream', file_name: name }), dirname(path));
    if (!validId(result.file_key, 'file_')) throw new Error('Feishu did not confirm file upload');
    return result.file_key;
  }

  private async replyMessage(root: string, type: string, content: unknown, idempotencyKey: string) {
    const result = await this.im(['+messages-reply', '--message-id', root, '--msg-type', type,
      '--content', '-', '--reply-in-thread', '--idempotency-key', idempotencyKey], JSON.stringify(content));
    if (type === 'interactive' && validId(result.message_id, 'om_')) return { ...this.thread(result), message: result.message_id };
    return this.thread(result);
  }

  private thread(result: Fields) {
    const thread = result.thread_id;
    return validId(thread, 'omt_') || validId(thread, 'om_') ? { thread } : {};
  }
}
