import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const invoke = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeUserSegment(raw) {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'user';
}

function defaultEndpoint() {
  const configured = process.env.AGENTHUB_ANTIGRAVITY_BRIDGE_PIPE?.trim();
  if (configured) return configured;
  if (process.platform === 'win32') {
    const user = sanitizeUserSegment(os.userInfo().username || process.env.USERNAME || 'user');
    return `\\\\.\\pipe\\agenthub-antigravity-bridge-${user}`;
  }
  const base = process.env.AGENTHUB_NODE_CONFIG_DIR || path.join(os.homedir(), '.agenthub');
  return path.join(base, 'antigravity-bridge.sock');
}

function resolveAgentApi() {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32'
    ? ['agentapi.exe', 'agentapi.bat', 'agentapi.cmd', 'agentapi']
    : ['agentapi'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (!fs.existsSync(full)) continue;
      if (/\.(bat|cmd)$/i.test(full)) {
        try {
          const body = fs.readFileSync(full, 'utf8');
          const m = /"([^"]+\.exe)"\s+agentapi\s+%\*/i.exec(body);
          if (m && fs.existsSync(m[1])) {
            return { command: m[1], prefix: ['agentapi'], via: full };
          }
        } catch { /* ignore */ }
      }
      return { command: full, prefix: [], via: full };
    }
  }
  return undefined;
}

export function sendMessageArgs(prefix, conversationId, text) {
  return [...prefix, 'send-message', '--as-user', conversationId, text];
}

export function receiptState(stdout, conversationId) {
  try {
    const parsed = JSON.parse(stdout.trim());
    if (parsed?.response?.sendMessage?.recipientId === conversationId) return 'accepted';
  } catch { /* A successful exit without a matching receipt is inconclusive. */ }
  return 'command_exited';
}

async function deliver({ requestId, conversationId, text }) {
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
    return { requestId, state: 'not_started', error: '无效的 Antigravity 原生会话 ID' };
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { requestId, state: 'not_started', error: '消息不能为空' };
  }
  const resolved = resolveAgentApi();
  if (!resolved) {
    return { requestId, state: 'not_started', error: 'Sidecar 环境中未找到 agentapi' };
  }
  try {
    const { stdout } = await invoke(resolved.command, sendMessageArgs(resolved.prefix, conversationId, text), {
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    return { requestId, state: receiptState(stdout, conversationId) };
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined;
    if (code === 'ENOENT') {
      return { requestId, state: 'not_started', error: 'agentapi 可执行文件不可用' };
    }
    // execFile errors can contain the full command line, including the user's message.
    return { requestId, state: 'unknown' };
  }
}

const endpoint = defaultEndpoint();
let delayMs = 1000;
let socket;

function sendFrame(obj) {
  if (!socket || socket.destroyed) return;
  socket.write(`${JSON.stringify(obj)}\n`);
}

function connect() {
  const s = net.createConnection(endpoint);
  socket = s;
  let buf = '';
  s.setEncoding('utf8');

  s.on('connect', () => {
    delayMs = 1000;
    const resolved = resolveAgentApi();
    console.log(`[agenthub-bridge] connected to ${endpoint} (agentapi=${Boolean(resolved)})`);
    sendFrame({ op: 'hello', pid: process.pid, platform: process.platform, agentapiAvailable: Boolean(resolved) });
  });

  s.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.op === 'send' && typeof msg.requestId === 'string') {
        void deliver(msg).then(result => sendFrame({ op: 'result', ...result }));
      }
    }
  });

  s.on('close', () => {
    if (socket !== s) return;
    socket = undefined;
    const wait = delayMs;
    delayMs = Math.min(delayMs * 2, 10_000);
    setTimeout(connect, wait);
  });

  s.on('error', () => { /* close triggers backoff reconnect */ });
}

if (import.meta.main) {
  console.log(`[agenthub-bridge] starting passive bridge for ${endpoint}`);
  connect();
}
