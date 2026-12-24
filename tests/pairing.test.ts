import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { hubAddresses } from '../server/src/pairing.ts';

test('management stays local while invitations use the reachable origin only', () => {
  for (const host of ['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']) {
    assert.equal(hubAddresses({ AGENTHUB_HOST: host }).remote, undefined);
  }
  assert.deepEqual(hubAddresses({ AGENTHUB_HOST: '0.0.0.0', AGENTHUB_PORT: '8799',
    AGENTHUB_PUBLIC_URL: 'https://user:private@hub.example.com/?token=private#private' }),
    { local: 'http://127.0.0.1:8799', remote: 'https://hub.example.com' });
  assert.equal(hubAddresses({ AGENTHUB_HOST: '192.0.2.3' }).remote, 'http://192.0.2.3:8700');
  assert.equal(hubAddresses({ AGENTHUB_HOST: '2001:db8::3' }).remote, 'http://[2001:db8::3]:8700');
});

test('packaged Hub and Node pair without Web and report the indexed count, not session content', { timeout: 45_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'agenthub-pair-'));
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const run = promisify(execFile);
  const out = join(home, 'package');
  await run(process.execPath, ['scripts/build-skills.mjs', '--out', out], { windowsHide: true });
  const setup = join(out, 'agenthub-setup');
  const hub = join(setup, 'hub');
  const node = join(setup, 'agenthub-node-lite');
  const env = { SystemRoot: process.env.SystemRoot, PATH: '', HOME: home, USERPROFILE: home,
    AGENTHUB_NODE_CONFIG_DIR: join(home, 'config'), CLAUDE_CONFIG_DIR: join(home, 'claude') };
  const admin = { ...env, AGENTHUB_DATA: join(home, 'db'), AGENTHUB_PORT: '0', AGENTHUB_USER_TOKEN: randomUUID() };
  // Use the checkout's installed native dependencies, not a network install.
  await symlink(resolve('node_modules'), join(hub, 'node_modules'), 'junction');
  const server = spawn(process.execPath, ['server/src/index.ts'], { cwd: hub, env: admin, windowsHide: true });
  children.push(server);
  admin.AGENTHUB_PORT = await new Promise<string>((resolve, reject) => {
    server.stdout.on('data', data => {
      const port = data.toString().match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (port) resolve(port[1]);
    });
    server.once('exit', () => reject(new Error('Hub exited before listening')));
  });
  const manage = async (command: string, extra = {}) => (await run(process.execPath, ['server/src/manage.ts', command],
    { cwd: hub, env: { ...admin, ...extra }, windowsHide: true })).stdout.trim();
  const device = async (...args: string[]) => (await run(process.execPath, ['agenthub.mjs', ...args],
    { cwd: node, env, windowsHide: true })).stdout;
  assert.equal(await manage('devices'), '[]');
  await assert.rejects(manage('pair-local', { AGENTHUB_USER_TOKEN: 'wrong' }), /401/);
  await assert.rejects(manage('pair'), /AGENTHUB_PUBLIC_URL/);
  const prompt = await manage('pair', { AGENTHUB_PUBLIC_URL: 'https://hub.example.com' });
  assert.match(prompt, /https:\/\/hub\.example\.com/);
  assert.ok(prompt.includes('https://github.com/RaymondLuo0320/agent-hub.git'));
  assert.ok(!prompt.includes(admin.AGENTHUB_USER_TOKEN));
  const project = join(env.CLAUDE_CONFIG_DIR, 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  const sessionId = randomUUID();
  await writeFile(join(project, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', sessionId, cwd: home,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'PRIVATE_FIXTURE' } }) + '\n');
  const report = JSON.parse(await device('doctor', '--all'));
  assert.equal(report.agents['claude-code'].projectsPresent, true);
  assert.deepEqual(report.adapters.names, ['dsh', 'codex']);
  await device('configure', '--adapters', 'claude-code');
  const local = await manage('pair-local');
  assert.match(local, /^node agenthub\.mjs pair http:\/\/127\.0\.0\.1:\d+ [0-9a-f]{8}$/);
  assert.match(await device(...local.split(' ').slice(2)), /^Paired:/);
  const [paired] = JSON.parse(await manage('devices'));
  assert.equal(paired.online, false);
  assert.equal(paired.sessionCount, 0);
  children.push(spawn(process.execPath, ['agenthub.mjs', 'run'], { cwd: node, env, windowsHide: true }));
  const [online] = JSON.parse((await run(process.execPath, ['server/src/manage.ts', 'wait-new'],
    { cwd: hub, env: admin, timeout: 15_000, windowsHide: true })).stdout);
  assert.equal(online.id, paired.id);
  assert.equal(online.online, true);
  for (let i = 0; i < 30; i++) {
    const output = await manage('devices');
    assert.doesNotMatch(output, /PRIVATE_FIXTURE/);
    const [live] = JSON.parse(output);
    if (live.online && live.sessionCount === 1) {
      assert.equal(live.id, paired.id);
      assert.deepEqual(live.adapters, ['claude-code']);
      return;
    }
    await delay(200);
  }
  assert.fail('Node did not sync the fixture');
});
