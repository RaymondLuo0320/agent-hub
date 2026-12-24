// DSH 会话文件解析：~/.dsh/sessions/--<cwd>--/<session-id>/session.v4.jsonl.zstd
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Zstd } from '@hpcc-js/wasm-zstd';

// Reuse one decoder: a synchronous Node 24.14 zlib context per tiny DSH
// frame retained gigabytes of native memory on long sessions.
const zstd = await Zstd.load();

export interface DshSessionFile {
  sessionId: string;
  cwd: string;
  file: string;
  header?: DshHeader;
}

export interface DshHeader {
  type: 'session';
  version: number;
  id: string;
  createdAt: number;
  cwd: string;
  agentPreset?: string;
}

export interface DshEvent {
  type: string;
  seq?: number;
  time?: number;
  data?: any;
  [k: string]: any;
}

export function dshSessionsRoot(): string {
  return process.env.DSH_SESSIONS_ROOT || path.join(os.homedir(), '.dsh', 'sessions');
}

/** 扫描所有会话文件（只取每个会话目录里版本最高的文件） */
export function scanDshSessions(root = dshSessionsRoot()): DshSessionFile[] {
  if (!fs.existsSync(root)) return [];
  const out: DshSessionFile[] = [];
  for (const projDir of fs.readdirSync(root)) {
    const projPath = path.join(root, projDir);
    if (!fs.statSync(projPath).isDirectory()) continue;
    for (const sid of fs.readdirSync(projPath)) {
      const sdir = path.join(projPath, sid);
      if (!fs.statSync(sdir).isDirectory()) continue;
      const best = pickBestSessionFile(sdir);
      if (best) out.push({ sessionId: sid, cwd: '', file: best });
    }
  }
  return out;
}

function pickBestSessionFile(dir: string): string | null {
  const files = fs.readdirSync(dir);
  // 优先 v4 压缩 > v4 纯文本 > 其它版本 > 纯 jsonl
  const candidates = [
    'session.v4.jsonl.zstd', 'session.v4.jsonl',
    'session.v3.jsonl.zstd', 'session.v3.jsonl',
    'session.v2.jsonl.zstd', 'session.v2.jsonl',
    'session.v1.jsonl.zstd', 'session.v1.jsonl',
    'session.jsonl.zstd', 'session.jsonl',
  ];
  for (const c of candidates) {
    const f = path.join(dir, c);
    if (files.includes(c) && fs.statSync(f).size > 0) return f;
  }
  return null;
}

export function scanDshEvents(file: string, size: number, visit: (event: DshEvent, index: number) => void) {
  let header: DshHeader | null = null;
  let count = 0;
  let remaining = size;
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let leftover = '';

  function consumeLine(line: string) {
    if (!line.trim()) return;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj?.type === 'session' && obj?.version !== undefined && !header) header = obj as DshHeader;
    else visit(obj, count++);
  }

  function consume(bytes: Uint8Array) {
    const lines = (leftover + decoder.decode(bytes, { stream: true })).split('\n');
    leftover = lines.pop()!;
    for (const line of lines) consumeLine(line);
  }

  const compressed = file.endsWith('.zstd');
  const buf = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
  let pending: Buffer | undefined;
  const fd = fs.openSync(file, 'r');
  try {
    while (remaining > 0) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (!n) break;
      remaining -= n;
      const chunk = buf.subarray(0, n);
      if (!compressed) consume(chunk);
      else {
        const bytes = pending ? Buffer.concat([pending, chunk]) : chunk;
        const offset = decodeFrames(bytes, consume);
        pending = offset < bytes.length ? Buffer.from(bytes.subarray(offset)) : undefined;
      }
    }
    consumeLine(leftover + decoder.decode());
  } finally {
    fs.closeSync(fd);
  }
  return { header: header as DshHeader | null, count, bytesRead: size - remaining };
}

export function readDshSessionFile(file: string, size = fs.statSync(file).size) {
  const events: DshEvent[] = [];
  const { header, bytesRead } = scanDshEvents(file, size, event => events.push(event));
  return { header, events, bytesRead };
}

// RFC 8878 sections 3.1.1.1-2: a magic byte sequence can also occur inside
// a block. Only commit a frame once its last block and checksum are present.
function frameEnd(buf: Buffer, start: number): number | undefined {
  if (start + 5 > buf.length || buf.readUInt32LE(start) !== 0xfd2fb528) return;
  const flags = buf[start + 4];
  const single = (flags & 32) !== 0;
  const dictionary = [0, 1, 2, 4][flags & 3];
  const contentSize = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
  let pos = start + 5 + (single ? 0 : 1) + dictionary + contentSize;
  while (pos + 3 <= buf.length) {
    const block = buf.readUIntLE(pos, 3);
    const rle = ((block >>> 1) & 3) === 1;
    pos += 3 + (rle ? 1 : block >>> 3);
    if (block & 1) return pos + (flags & 4);
  }
}

function decodeFrames(buf: Buffer, consume: (bytes: Uint8Array) => void): number {
  let offset = 0;
  while (offset < buf.length) {
    const end = frameEnd(buf, offset);
    if (end === undefined || end > buf.length) break;
    const output = zstd.decompress(buf.subarray(offset, end));
    consume(output);
    offset = end;
  }
  return offset;
}

export function decompressFrames(buf: Buffer): string {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0xfd2fb528) return buf.toString('utf8');
  const chunks: Uint8Array[] = [];
  decodeFrames(buf, bytes => chunks.push(bytes));
  return Buffer.concat(chunks).toString('utf8');
}
