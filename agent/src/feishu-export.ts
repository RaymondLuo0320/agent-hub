import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { exportBasename, FEISHU_CHUNK_BYTES } from '../../shared/feishu-export.ts';

const unavailable = () => new Error('本设备未导出此文件，或者文件不符合发送限制');

export function isFeishuFileAgent(agent: unknown): agent is 'dsh' | 'codex' | 'claude-code' | 'hermes' {
  return agent === 'dsh' || agent === 'codex' || agent === 'claude-code' || agent === 'hermes';
}

export async function feishuExportRoot(configDirectory: string, configured: string | undefined) {
  if (configured !== undefined) return isAbsolute(configured) ? configured : undefined;
  const fallback = resolve(configDirectory, 'feishu-exports');
  try { if ((await lstat(fallback)).isDirectory()) return fallback; }
  catch { /* An absent directory does not opt in to exports. */ }
  return undefined;
}

export async function realFeishuDirectory(root: string) {
  if (!isAbsolute(root)) throw unavailable();
  const directory = await realpath(root);
  if (!(await stat(directory)).isDirectory()) throw unavailable();
  return directory;
}

export async function checkFeishuDirectory(directory: string) {
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw unavailable();
}

export async function createFeishuDirectory(root: string, ...segments: string[]) {
  let directory = root;
  for (const segment of segments) {
    await checkFeishuDirectory(directory);
    directory = join(directory, segment);
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  await checkFeishuDirectory(directory);
  return directory;
}

function exportSegments(agent: string, localId: string, turn?: string) {
  if (!isFeishuFileAgent(agent) || !exportBasename(localId)) return;
  if (agent === 'hermes') return exportBasename(turn) ? [agent, localId, turn] : undefined;
  if (turn === undefined) return [agent, localId];
}

export async function prepareFeishuExportDirectory(root: string | undefined, agent: string, localId: string, turn?: string) {
  const segments = exportSegments(agent, localId, turn);
  if (!root || !segments) return undefined;
  try { return await createFeishuDirectory(await realFeishuDirectory(root), ...segments); }
  catch { return undefined; }
}

function sameSource(before: Stats, after: Stats) {
  return after.isFile() && after.nlink === 1 && after.dev === before.dev && after.ino === before.ino &&
    after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;
}

export async function openFeishuExport(root: string | undefined, agent: string, localId: string, name: unknown, turn?: string) {
  const segments = exportSegments(agent, localId, turn);
  if (!root || !segments || !exportBasename(name)) {
    throw unavailable();
  }
  try {
    const parent = await realFeishuDirectory(root);
    const directory = join(parent, ...segments);
    // The configured root is trusted, but an agent/session directory cannot redirect reads.
    await checkFeishuDirectory(directory);
    const file = join(directory, name);
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1 || !Number.isSafeInteger(before.size) || before.size < 1) throw unavailable();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    async function checkSource() {
      await checkFeishuDirectory(directory);
      if (!sameSource(before, await lstat(file)) || !sameSource(before, await handle.stat())) throw unavailable();
    }
    try {
      await checkSource();
    } catch (error) {
      await handle.close();
      throw error;
    }
    let position = 0;
    return {
      size: before.size,
      async read(size = FEISHU_CHUNK_BYTES) {
        try {
          await checkSource();
          const data = Buffer.alloc(Math.min(size, before.size - position));
          let offset = 0;
          while (offset < data.length) {
            const { bytesRead } = await handle.read(data, offset, data.length - offset, position + offset);
            if (!bytesRead) throw unavailable();
            offset += bytesRead;
          }
          await checkSource();
          position += offset;
          return { content: data.toString('base64'), done: position === before.size };
        } catch { throw unavailable(); }
      },
      async close() { await handle.close(); },
    };
  } catch { throw unavailable(); }
}

export async function readFeishuExport(
  root: string | undefined, agent: string, localId: string, name: unknown, contentBudget = Infinity, turn?: string,
) {
  const transfer = await openFeishuExport(root, agent, localId, name, turn);
  try {
    if (4 * Math.ceil(transfer.size / 3) > contentBudget) {
      throw new Error('文件无法通过旧版 Hub 的单条消息传输，请升级 AgentHub Hub 后重试');
    }
    const { content } = await transfer.read(transfer.size);
    return { content };
  } finally { await transfer.close(); }
}
