import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { exportBasename, FEISHU_CHUNK_BYTES } from '../../shared/feishu-export.ts';
import { checkFeishuDirectory, createFeishuDirectory, isFeishuFileAgent, realFeishuDirectory } from './feishu-export.ts';

const unavailable = () => new Error('无法在此会话的项目目录中存放飞书附件');

function decode(content: unknown, limit: number) {
  if (typeof content !== 'string' || content.length > Math.ceil(limit / 3) * 4) throw new Error('飞书附件数据无效');
  const bytes = Buffer.from(content, 'base64');
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== content) throw new Error('飞书附件数据无效');
  return bytes;
}

function imageExtensions(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return ['.png'];
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return ['.jpg', '.jpeg'];
  const prefix = bytes.toString('latin1', 0, 6);
  if (prefix === 'GIF87a' || prefix === 'GIF89a') return ['.gif'];
  if (prefix.startsWith('RIFF') && bytes.toString('latin1', 8, 12) === 'WEBP') return ['.webp'];
  if (prefix.startsWith('BM')) return ['.bmp'];
  if (['49492a00', '4d4d002a'].includes(bytes.subarray(0, 4).toString('hex'))) return ['.tif', '.tiff'];
  return ['.bin'];
}

const sameIdentity = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);

async function writeAll(handle: FileHandle, bytes: Buffer, length: number, position: number) {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(bytes, offset, length - offset, position + offset);
    if (!bytesWritten) throw unavailable();
    offset += bytesWritten;
  }
}

export async function openFeishuImport(cwd: string, agent: string, localId: string, name: unknown, type: unknown) {
  if (!isFeishuFileAgent(agent) || !exportBasename(localId) || (type !== 'file' && type !== 'image') ||
    !(exportBasename(name) || (type === 'image' && name === ''))) throw new Error('无效的飞书附件');

  try {
    const root = await realFeishuDirectory(cwd);
    const inbox = await createFeishuDirectory(root, '.agenthub', 'inbox', agent, localId);
    const directory = join(inbox, randomUUID());
    await mkdir(directory, { mode: 0o700 });
    const made = await lstat(directory);
    const stage = join(directory, '.partial');
    let handle: FileHandle | undefined;
    let created: Stats | undefined;
    let published: { file: string; identity: Stats } | undefined;
    let closing: Promise<void> | undefined;
    let size = 0;
    const header = Buffer.alloc(12);
    const close = () => closing ??= handle?.close() ?? Promise.resolve();
    const checkDirectory = async () => {
      await checkFeishuDirectory(directory);
      if (!sameIdentity(made, await lstat(directory))) throw unavailable();
    };
    const checkFile = async (file: string, identity: Stats) => {
      await checkDirectory();
      const entry = await lstat(file);
      if (!sameIdentity(identity, entry) || !entry.isFile() || entry.nlink !== 1) throw unavailable();
      return entry;
    };
    const abort = async () => {
      await close().catch(() => {});
      try {
        for (const entry of [created ? { file: stage, identity: created } : undefined, published]) {
          if (!entry) continue;
          await checkDirectory();
          const actual = await lstat(entry.file).catch(error => { if (!missing(error)) throw error; });
          if (actual && sameIdentity(entry.identity, actual)) await unlink(entry.file);
        }
        await checkDirectory();
        await rmdir(directory);
      } catch { /* The directory can have disappeared or been taken over. */ }
    };
    try {
      await checkDirectory();
      handle = await open(stage, exclusive, 0o600);
      created = await handle.stat();
      await checkFile(stage, created);
      const output = handle;
      const identity = created;
      return {
        async write(content: unknown, limit = FEISHU_CHUNK_BYTES) {
          const bytes = decode(content, limit);
          if (size < header.length) bytes.copy(header, size, 0, Math.min(bytes.length, header.length - size));
          await writeAll(output, bytes, bytes.length, size);
          size += bytes.length;
        },
        async finish() {
          if (!size) throw new Error('飞书附件数据无效');
          let fileName = name;
          if (type === 'image') {
            const ext = extname(name);
            const extensions = imageExtensions(header.subarray(0, Math.min(size, header.length)));
            if (!extensions.includes(ext.toLowerCase())) fileName = (name.slice(0, name.length - ext.length) || 'image') + extensions[0];
          }
          if (!exportBasename(fileName)) throw new Error('无效的飞书附件文件名');
          await close();
          if (await realFeishuDirectory(cwd) !== root || (await checkFile(stage, identity)).size !== size) throw unavailable();
          const file = join(directory, fileName);
          // A hard link publishes the completed file without ever replacing an existing name.
          try {
            await link(stage, file);
            published = { file, identity };
          } catch (error) {
            if (!['ENOSYS', 'ENOTSUP', 'EPERM', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            // Volumes without hard links still support an exclusive, bounded copy.
            const source = await open(stage, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            try {
              if (!sameIdentity(identity, await source.stat())) throw unavailable();
              await checkDirectory();
              const target = await open(file, exclusive, 0o600);
              try {
                published = { file, identity: await target.stat() };
                const buffer = Buffer.allocUnsafe(FEISHU_CHUNK_BYTES);
                let position = 0;
                while (position < size) {
                  const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - position), position);
                  if (!bytesRead) throw unavailable();
                  await writeAll(target, buffer, bytesRead, position);
                  position += bytesRead;
                }
              } finally { await target.close(); }
            } finally { await source.close(); }
          }
          await checkDirectory();
          await unlink(stage);
          if (!published || (await checkFile(file, published.identity)).size !== size || await realFeishuDirectory(cwd) !== root) throw unavailable();
          return file;
        },
        abort,
      };
    } catch (error) {
      await abort();
      throw error;
    }
  } catch { throw unavailable(); }
}

export async function writeFeishuImport(cwd: string, agent: string, localId: string, attachment: {
  name: unknown; type: unknown; content: unknown;
}, verify?: () => Promise<void>) {
  const transfer = await openFeishuImport(cwd, agent, localId, attachment.name, attachment.type);
  try {
    await transfer.write(attachment.content, Infinity);
    const file = await transfer.finish();
    await verify?.();
    return file;
  } catch (error) {
    await transfer.abort();
    throw error;
  }
}
