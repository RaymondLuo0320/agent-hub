import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { feishuExportRoot, openFeishuExport, prepareFeishuExportDirectory, readFeishuExport } from '../agent/src/feishu-export.ts';
import { openFeishuImport, writeFeishuImport } from '../agent/src/feishu-import.ts';
import { FeishuTransfers } from '../agent/src/feishu-transfers.ts';
import { FEISHU_CHUNK_BYTES } from '../shared/feishu-export.ts';

test('device export reader is opt-in, session-scoped, binary safe and refuses redirects and empty files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agenthub-exports-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const area = join(root, 'codex', 'session-a');
  const other = join(root, 'dsh', 'session-a');
  await mkdir(area, { recursive: true });
  await mkdir(other, { recursive: true });
  const fixture = Buffer.from([0, 255, 8, 10, 1]);
  const name = 'Quarterly Report.zip';
  await writeFile(join(area, name), fixture);
  await writeFile(join(other, name), Buffer.from([11]));
  assert.equal((await readFeishuExport(root, 'codex', 'session-a', name)).content, fixture.toString('base64'));
  assert.notEqual((await readFeishuExport(root, 'dsh', 'session-a', name)).content, fixture.toString('base64'));
  for (const path of [undefined, 'relative']) await assert.rejects(readFeishuExport(path, 'codex', 'session-a', name));
  for (const forbidden of [root, '../Quarterly Report.zip', '..\\other.zip', 'C:secret.txt', 'NUL.pdf', 'folder/file']) {
    await assert.rejects(readFeishuExport(root, 'codex', 'session-a', forbidden));
  }
  await assert.rejects(readFeishuExport(root, 'codex', 'session-b', name));
  await assert.rejects(readFeishuExport(root, 'codex', '../../dsh/session-a', name));

  await writeFile(join(area, 'empty'), '');
  await assert.rejects(readFeishuExport(root, 'codex', 'session-a', 'empty'));
  await mkdir(join(area, 'directory'));
  await assert.rejects(readFeishuExport(root, 'codex', 'session-a', 'directory'));
  await link(join(other, name), join(area, 'hardlink'));
  await assert.rejects(readFeishuExport(root, 'codex', 'session-a', 'hardlink'));
  await symlink(other, join(root, 'codex', 'session-linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readFeishuExport(root, 'codex', 'session-linked', name));
});

test('export root defaults to disabled unless the Node config directory opts in', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenthub-export-config-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fallback = join(root, 'feishu-exports');
  const explicit = join(root, 'explicit');
  await mkdir(explicit);
  assert.equal(await feishuExportRoot(root, undefined), undefined);
  assert.equal(await prepareFeishuExportDirectory(join(root, 'missing'), 'codex', 'session-a'), undefined);
  await symlink(explicit, fallback, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await feishuExportRoot(root, undefined), undefined, 'a redirected path is not an explicit config-dir opt-in');
  await rm(fallback);
  await mkdir(fallback);
  assert.equal(await feishuExportRoot(root, undefined), fallback);
  assert.equal(await feishuExportRoot(root, explicit), explicit);
  assert.equal(await feishuExportRoot(root, ''), undefined, 'an explicit value does not fall back');
  const exportDir = await prepareFeishuExportDirectory(fallback, 'claude-code', 'session-a');
  assert.equal(exportDir, join(fallback, 'claude-code', 'session-a'));
  await writeFile(join(exportDir!, 'file'), Buffer.from([0, 255]));
  assert.deepEqual(await readFeishuExport(fallback, 'claude-code', 'session-a', 'file'), { content: 'AP8=' });
  await symlink(explicit, join(fallback, 'claude-code', 'session-linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await prepareFeishuExportDirectory(fallback, 'claude-code', 'session-linked'), undefined);

  const turnDir = await prepareFeishuExportDirectory(fallback, 'hermes', 'session-a', 'turn-a');
  assert.equal(turnDir, join(fallback, 'hermes', 'session-a', 'turn-a'));
  await writeFile(join(turnDir!, 'file'), Buffer.from([0, 255]));
  assert.deepEqual(await readFeishuExport(fallback, 'hermes', 'session-a', 'file', Infinity, 'turn-a'), { content: 'AP8=' });
  await assert.rejects(readFeishuExport(fallback, 'hermes', 'session-a', 'file'));
  await assert.rejects(readFeishuExport(fallback, 'hermes', 'session-a', 'file', Infinity, 'turn-b'));
  await assert.rejects(readFeishuExport(fallback, 'hermes', 'session-b', 'file', Infinity, 'turn-a'));
});

test('device imports keep exact bytes and names, infer image extensions and never reuse a path', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenthub import ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from([0, 255, 8, 1]);
  const standard = { name: 'Quarterly Report (1).zip', type: 'file', content: bytes.toString('base64') };
  const [first, second] = await Promise.all([
    writeFeishuImport(root, 'codex', 'session-a', standard),
    writeFeishuImport(root, 'codex', 'session-a', standard),
  ]);
  assert.notEqual(first, second);
  for (const file of [first, second]) {
    assert.equal(basename(file), standard.name);
    assert.equal(dirname(dirname(file)), join(root, '.agenthub', 'inbox', 'codex', 'session-a'));
    assert.deepEqual(await readFile(file), bytes);
    if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);
  }
  const png = Buffer.from('89504e470d0a1a0a0003', 'hex');
  for (const [submitted, expected] of [['', 'image.png'], ['Photo.JPG', 'Photo.png'], ['My Photo.PNG', 'My Photo.PNG']]) {
    const image = await writeFeishuImport(root, 'claude-code', 'session-b', {
      name: submitted, type: 'image', content: png.toString('base64'),
    });
    assert.equal(basename(image), expected);
    assert.deepEqual(await readFile(image), png);
  }
  for (const [submitted, expected] of [['', 'image.bin'], ['My Photo.unknown', 'My Photo.bin']]) {
    const image = await writeFeishuImport(root, 'claude-code', 'session-b', {
      name: submitted, type: 'image', content: bytes.toString('base64'),
    });
    assert.equal(basename(image), expected);
    assert.deepEqual(await readFile(image), bytes);
  }

  const largeFile = Buffer.alloc(9 * 1024 * 1024, 255);
  const largePath = await writeFeishuImport(root, 'codex', 'session-a', { ...standard, content: largeFile.toString('base64') });
  assert.deepEqual(await readFile(largePath), largeFile);
  for (const name of ['', '../outside', 'dir\\file', 'C:escape', 'NUL.pdf', 'note.txt:stream', '.hidden', 'file.']) {
    await assert.rejects(writeFeishuImport(root, 'codex', 'session-a', { ...standard, name }));
  }
  for (const content of ['', '?', 'AB==', 'YQ', 'Y Q==']) {
    await assert.rejects(writeFeishuImport(root, 'codex', 'session-a', { ...standard, content }));
  }
  await assert.rejects(writeFeishuImport(root, 'codex', 'session-a', { ...standard, type: 'video' }));
  const hermesPath = await writeFeishuImport(root, 'hermes', 'session-a', standard);
  assert.equal(dirname(dirname(hermesPath)), join(root, '.agenthub', 'inbox', 'hermes', 'session-a'));
  assert.deepEqual(await readFile(hermesPath), bytes);
  await assert.rejects(writeFeishuImport(root, 'codex', '..\\outside', standard));
  await assert.rejects(writeFeishuImport('relative', 'codex', 'session-a', standard));
});

test('chunked files preserve exact bytes above 8 MiB and sniff image headers across writes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenthub-chunks-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imported = await openFeishuImport(root, 'codex', 'session-a', 'capture.JPG', 'image');
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 3, 0xff);
  Buffer.from('RIFF0000WEBP').copy(bytes);
  await imported.write(bytes.subarray(0, 2).toString('base64'));
  for (let offset = 2; offset < bytes.length; offset += FEISHU_CHUNK_BYTES) {
    await imported.write(bytes.subarray(offset, offset + FEISHU_CHUNK_BYTES).toString('base64'));
  }
  const file = await imported.finish();
  assert.equal(basename(file), 'capture.webp');
  assert.deepEqual(await readdir(dirname(file)), [basename(file)]);
  assert.deepEqual(await readFile(file), bytes);
  const exported = await prepareFeishuExportDirectory(root, 'codex', 'session-a');
  assert.ok(exported);
  await writeFile(join(exported, basename(file)), bytes);
  const reader = await openFeishuExport(root, 'codex', 'session-a', basename(file));
  let position = 0;
  assert.equal(reader.size, bytes.length);
  try {
    while (position < reader.size) {
      const { content, done } = await reader.read();
      const actual = Buffer.from(content, 'base64');
      assert.equal(actual.length, Math.min(FEISHU_CHUNK_BYTES, reader.size - position));
      assert.deepEqual(actual, bytes.subarray(position, position + actual.length));
      position += actual.length;
      assert.equal(done, position === reader.size);
    }
  } finally { await reader.close(); }
  assert.deepEqual(Buffer.from((await readFeishuExport(root, 'codex', 'session-a', basename(file))).content, 'base64'), bytes);
  const changed = await openFeishuExport(root, 'codex', 'session-a', basename(file));
  try {
    assert.equal((await changed.read()).done, false);
    await appendFile(join(exported, basename(file)), '!');
    await assert.rejects(changed.read());
  } finally { await changed.close(); }
  const exportedPath = join(exported, basename(file));
  const retimed = await openFeishuExport(root, 'codex', 'session-a', basename(file));
  try {
    const initial = await lstat(exportedPath);
    await utimes(exportedPath, initial.atime, new Date(initial.mtimeMs - 5000));
    await assert.rejects(retimed.read(), 'the same inode and size with a new modification time is not the opened source');
  } finally { await retimed.close(); }
  const replaced = await openFeishuExport(root, 'codex', 'session-a', basename(file));
  try {
    const other = join(exported, 'new-image');
    await writeFile(other, await readFile(exportedPath));
    await rename(exportedPath, join(exported, 'old-image'));
    await rename(other, exportedPath);
    await assert.rejects(replaced.read(), 'an opened inode is not served when its name is replaced');
  } finally { await replaced.close(); }
});

test('aborted, idle and invalid chunked writes remove incomplete files', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agenthub-import-cleanup-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = new FeishuTransfers(30);
  const inbox = join(root, '.agenthub', 'inbox', 'dsh', 'session-a');
  async function create(gate?: Promise<void>) {
    const { transferId } = await registry.add(async () => {
      const file = await openFeishuImport(root, 'dsh', 'session-a', 'incoming.dat', 'file');
      await gate;
      return { kind: 'import', file, check() {}, async prepare() { return undefined; } };
    });
    return transferId;
  }
  const aborted = await create();
  await registry.run(aborted, 'import', ({ file }) => file.write('AA=='));
  await registry.abort(aborted);
  assert.deepEqual(await readdir(inbox), []);
  const invalid = await create();
  await assert.rejects(registry.run(invalid, 'import', ({ file }) =>
    file.write(Buffer.alloc(FEISHU_CHUNK_BYTES + 1).toString('base64'))));
  assert.deepEqual(await readdir(inbox), []);
  const idle = await create();
  await registry.run(idle, 'import', ({ file }) => file.write('AA=='));
  for (let attempt = 0; attempt < 20 && (await readdir(inbox)).length; attempt++) await sleep(20);
  assert.deepEqual(await readdir(inbox), []);
  await assert.rejects(registry.run(idle, 'import', ({ file }) => file.write('AA==')));
  const disconnected = await create();
  await registry.run(disconnected, 'import', ({ file }) => file.write('AA=='));
  let release!: () => void;
  const opening = create(new Promise<void>(resolve => { release = resolve; }));
  const stopped = registry.close();
  release();
  await assert.rejects(opening, 'an open completing after close must not leak a file');
  await stopped;
  assert.deepEqual(await readdir(inbox), []);
  await assert.rejects(create());
  assert.deepEqual(await readdir(inbox), []);
});

test('device imports refuse project inbox symlinks and Windows junctions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agenthub-import-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const outside = join(root, 'other');
  await mkdir(project);
  await mkdir(outside);
  await symlink(outside, join(project, '.agenthub'), process.platform === 'win32' ? 'junction' : 'dir');
  const payload = { name: 'file', type: 'file', content: 'AA==' };
  await assert.rejects(writeFeishuImport(project, 'codex', 'session-a', payload));
  await assert.rejects(lstat(join(outside, 'inbox')), { code: 'ENOENT' });
  await rm(join(project, '.agenthub'));
  const parent = join(project, '.agenthub', 'inbox', 'codex');
  await mkdir(parent, { recursive: true });
  await symlink(outside, join(parent, 'session-a'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(writeFeishuImport(project, 'codex', 'session-a', payload));
  await assert.rejects(writeFeishuImport(join(root, 'not created'), 'codex', 'session-a', payload));
});
