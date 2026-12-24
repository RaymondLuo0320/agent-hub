import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';

export const fixturePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfpUAAAAASUVORK5CYII=', 'base64',
);

export async function fileFingerprint(file: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, digest: hash.digest('hex') };
}

export async function expectImportedFile(cwd: string, prompt: string, expectedName: string | RegExp,
  expected: Buffer | Awaited<ReturnType<typeof fileFingerprint>>) {
  const inbox = path.join(cwd, '.agenthub', 'inbox');
  const entries = await fs.readdir(inbox, { recursive: true, withFileTypes: true });
  const attachment = entries.filter(entry => entry.isFile()
    && (typeof expectedName === 'string' ? entry.name === expectedName : expectedName.test(entry.name)));
  assert.equal(attachment.length, 1, 'A retried message must not create a second file');
  const stored = await fs.realpath(path.join(attachment[0].parentPath, attachment[0].name));
  assert.ok(prompt.includes(stored), 'The actual local attachment path must be passed to the Agent');
  if (Buffer.isBuffer(expected)) assert.deepEqual(await fs.readFile(stored), expected);
  else assert.deepEqual(await fileFingerprint(stored), expected);
}

export function assertAttachmentsNotStored(db: Database.Database, keys: readonly string[], binaries: readonly Buffer[]) {
  const snapshot = db.serialize();
  for (const key of keys) assert.ok(!snapshot.includes(Buffer.from(key)), 'Inbound provider key leaked to SQLite');
  for (const bytes of binaries) {
    assert.ok(!snapshot.includes(bytes), 'Raw attachment bytes leaked to SQLite');
    assert.ok(!snapshot.includes(Buffer.from(bytes.toString('base64'))), 'Encoded attachment bytes leaked to SQLite');
  }
}
