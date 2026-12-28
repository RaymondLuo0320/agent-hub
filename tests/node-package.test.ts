import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createServer as createIpcServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { loadNode } from '../agent/src/node-config.ts';
import { manageService, scheduledTaskScript } from '../agent/package/service.mjs';
import { publishPackage } from '../scripts/build-node.mjs';

const builder = fileURLToPath(new URL('../scripts/build-node.mjs', import.meta.url));

function fixtureDir(t: TestContext, cleanUp = true) {
  const parent = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'AgentHub Node test '));
  const remove = () => {
    assert.equal(path.dirname(dir), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  if (cleanUp) t.after(remove);
  return { dir, remove };
}

function publishFixture(t: TestContext) {
  const { dir } = fixtureDir(t);
  const staging = fs.mkdtempSync(path.join(dir, '.agenthub-node-'));
  const dest = path.join(dir, 'agenthub-node-lite');
  fs.writeFileSync(path.join(staging, 'package.json'), 'candidate');
  return { staging, dest };
}

const renameError = (code: string) => Object.assign(new Error(`Fixture rename failed: ${code}`), { code });

test('package publish retries Windows locks and commits the staging directory only once', async t => {
  const { staging, dest } = publishFixture(t);
  const waits: number[] = [];
  const failures = ['EPERM', 'EBUSY', 'EACCES'];
  let calls = 0;
  await publishPackage(staging, dest, {
    platform: 'win32',
    rename: (from: string, to: string) => {
      assert.equal(from, staging);
      assert.equal(to, dest);
      const code = failures[calls++];
      if (code) throw renameError(code);
      fs.renameSync(from, to);
    },
    wait: async (delay: number) => {
      waits.push(delay);
      assert(!fs.existsSync(dest));
    },
  });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [25, 50, 100]);
  assert(!fs.existsSync(staging));
  assert.equal(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'), 'candidate');
});

test('package publish preserves the last rename error after its bounded Windows retries', async t => {
  const { staging, dest } = publishFixture(t);
  const waits: number[] = [];
  const errors: Error[] = [];
  await assert.rejects(publishPackage(staging, dest, {
    platform: 'win32',
    rename: () => {
      const error = renameError('EPERM');
      errors.push(error);
      throw error;
    },
    wait: async (delay: number) => { waits.push(delay); },
  }), (error: unknown) => error === errors.at(-1));
  assert.deepEqual(waits, [25, 50, 100, 200, 400, 800]);
  assert.equal(errors.length, 7);
  assert(fs.existsSync(staging));
  assert(!fs.existsSync(dest));
});

test('package publish does not retry unrelated errors or locks on non-Windows hosts', async t => {
  const { staging, dest } = publishFixture(t);
  for (const [platform, code] of [['win32', 'EXDEV'], ['linux', 'EPERM'], ['darwin', 'EBUSY']] as const) {
    let calls = 0;
    const error = renameError(code);
    await assert.rejects(publishPackage(staging, dest, {
      platform,
      rename: () => { calls++; throw error; },
      wait: async () => { assert.fail('Non-retryable error must not wait'); },
    }), (actual: unknown) => actual === error);
    assert.equal(calls, 1);
  }
  assert(fs.existsSync(staging));
  assert(!fs.existsSync(dest));
});

test('package publish preserves output created by another writer during a retry', async t => {
  const { staging, dest } = publishFixture(t);
  let calls = 0;
  await assert.rejects(publishPackage(staging, dest, {
    platform: 'win32',
    rename: () => { calls++; throw renameError('EPERM'); },
    wait: async () => {
      fs.mkdirSync(dest);
      fs.writeFileSync(path.join(dest, 'unrelated-file'), 'other writer');
    },
  }), /Output already exists/);
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(dest), ['unrelated-file']);
  assert.equal(fs.readFileSync(path.join(dest, 'unrelated-file'), 'utf8'), 'other writer');
  assert.equal(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'), 'candidate');
});

async function checkRelocatedPackage(t: TestContext, lite: boolean) {
  const { dir, remove } = fixtureDir(t, false);
  const license = path.join(dir, 'Fixture license');
  if (!lite) fs.writeFileSync(license, 'test license; this temporary package is not a deliverable');
  const pairedDevice = 'node-package-test-device';
  const pairCode = 'test-only-pairing-code';
  const token = 'test-only-private-token';
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/pair/exchange') { res.writeHead(404).end(); return; }
    const buffers: Buffer[] = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers).toString());
    requests.push(body);
    res.setHeader('Content-Type', 'application/json');
    if (body.code !== pairCode) res.writeHead(400).end(JSON.stringify({ error: body.code }));
    else res.end(JSON.stringify({ deviceId: pairedDevice, token }));
  });
  const events = new EventEmitter();
  const wss = new WebSocketServer({ noServer: true });
  let rejectCredentials = false;
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (rejectCredentials || url.pathname !== '/ws/node' || url.searchParams.get('deviceId') !== pairedDevice ||
      url.searchParams.get('token') !== token) {
      socket.once('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'ECONNRESET') throw error; });
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.name === 'hello') events.emit('hello', msg.payload.device, ws);
      });
    });
  });
  const children: Array<{ child: ReturnType<typeof spawn>; done: Promise<number | null> }> = [];
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(children.map(({ done }) => done));
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    remove();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const hub = `http://127.0.0.1:${address.port}`;
  const native = `${process.platform}-${process.arch}`;
  const out = path.join(dir, 'Original output');
  const buildArgs = [builder, '--out', out, ...(lite ? ['--lite'] : ['--license', license])];
  const result = spawnSync(process.execPath, buildArgs, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  if (lite) {
    const duplicate = spawnSync(process.execPath, buildArgs, { encoding: 'utf8' });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /Output already exists/);
  }
  const pkg = path.join(dir, 'Relocated \u5b89\u88c5\u5305');
  fs.renameSync(path.join(out, `agenthub-node-${lite ? 'lite' : native}`), pkg);
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const exe = lite ? process.execPath : path.join(pkg, exeName);
  const launcher = path.join(pkg, 'agenthub.mjs');
  const common = ['README.md', 'agent', 'agenthub.mjs', 'antigravity-sidecar', 'dsh-connector', 'node_modules', 'package.json',
    'scripts', 'service.mjs', 'setup.mjs', 'shared'];
  assert.deepEqual(fs.readdirSync(pkg).sort(), (lite ? common : [...common, 'LICENSE-node', exeName]).sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')),
    { private: true, type: 'module', ...(lite ? { agenthubLite: true } : {}) });
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'scripts')), ['check-hermes-live.mjs']);
  assert.ok(fs.existsSync(path.join(pkg, 'agent', 'src', 'doubao-work-windows.cs')));
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'antigravity-sidecar')).sort(), ['README.md', 'bridge.mjs', 'sidecar.json']);
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'dsh-connector')).sort(),
    ['cordis.patch.yml', 'docs', 'icon.svg', 'index.js', 'locale', 'package.json']);
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'dsh-connector', 'locale')).sort(), ['en.json', 'zh.json']);
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'node_modules')).sort(), ['@hpcc-js', 'ws']);
  assert(fs.existsSync(path.join(pkg, 'node_modules', '@hpcc-js', 'wasm-zstd', 'THIRD-PARTY-NOTICES.txt')));
  assert.deepEqual(fs.readdirSync(path.join(pkg, 'shared')).sort(), ['feishu-export.ts', 'types.ts']);
  assert(fs.existsSync(path.join(pkg, 'node_modules', 'ws', 'LICENSE')));

  const home = path.join(dir, 'Empty home');
  fs.mkdirSync(home);
  const configDir = path.join(dir, 'Custom \u914d\u7f6e');
  const config = path.join(configDir, 'node.json');
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: '', HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'codex'),
    DSH_SESSIONS_ROOT: path.join(home, 'dsh'), CODEX_APP_TOOLS_PIPE_PATH: 'disabled-for-test',
    AGENTHUB_NODE_CONFIG_DIR: configDir,
  };
  const launch = (args: string[], extra?: Record<string, string>) => {
    const child = spawn(exe, [launcher, ...args], { cwd: home, env: { ...env, ...extra }, windowsHide: true });
    const done = once(child, 'close').then(([code]) => code as number | null);
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    children.push({ child, done });
    return { child, done, output: () => Buffer.concat(chunks).toString() };
  };
  const check = async (args: string[], code: number, extra?: Record<string, string>) => {
    const cmd = launch(args, extra);
    assert.equal(await cmd.done, code, cmd.output());
    assert.doesNotMatch(cmd.output(), new RegExp(`${pairCode}|${token}|invalid-fixture-code`));
    return cmd.output();
  };
  const doctor = async (extra?: Record<string, string>) => {
    const output = await check(['doctor', '--config-dir', configDir], 0, extra);
    assert.doesNotMatch(output, new RegExp(`${pairedDevice}|private-fixture|127\\.0\\.0\\.1`));
    assert(!output.includes(JSON.stringify(configDir).slice(1, -1)));
    assert(!output.includes(JSON.stringify(home).slice(1, -1)));
    return JSON.parse(output);
  };
  const initial = await doctor();
  assert.deepEqual(JSON.parse(await check(['codex-writer', 'not-present'], 0)), { writer: 'missing' });
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
  const peerDir = path.join(dir, 'Peer settings');
  const initArgs = ['peer-init', '--config-dir', peerDir, '--agent', 'claude-code', '--as', 'relay-dev',
    '--cwd', home, '--project', 'Relay', '--model', 'claude-sonnet-5-5', '--context', 'private-fixture'];
  const created = JSON.parse(await check(initArgs, 0, {
    AGENTHUB_CLAUDE_BIN: fileURLToPath(new URL('./fixtures/peer-claude.mjs', import.meta.url)),
  }));
  assert.equal(created.status, 'created');
  assert.equal(created.peer.model, 'claude-sonnet-5-5');
  assert.ok(created.peer.session);
  assert.deepEqual(JSON.parse(await check(initArgs, 0, { AGENTHUB_CLAUDE_BIN: 'must-not-be-called' })),
    { status: 'existing', peer: created.peer });
  const savedPeers = fs.readFileSync(path.join(peerDir, 'peers.json'), 'utf8');
  assert.deepEqual(JSON.parse(savedPeers), { peers: [created.peer] });
  assert.doesNotMatch(savedPeers, /private-fixture/);
  const owned = JSON.parse(await check([...initArgs, '--owner', 'alice'], 0, {
    AGENTHUB_CLAUDE_BIN: fileURLToPath(new URL('./fixtures/peer-claude.mjs', import.meta.url)),
  }));
  assert.equal(owned.peer.peerId, 'alice/relay-dev');
  assert.equal(owned.peer.ownerId, 'alice');
  assert.notEqual(owned.peer.session, created.peer.session);
  assert.deepEqual(JSON.parse(await check(initArgs.map(v => v === 'relay-dev' ? 'alice/relay-dev' : v), 0,
    { AGENTHUB_CLAUDE_BIN: 'must-not-be-called' })), { status: 'existing', peer: owned.peer });
  const update = [...initArgs, '--owner', 'alice', '--address', '192.0.2.17:80', '--address', 'relay.test:8080',
    '--description', 'Relay API maintainer'];
  const changed = JSON.parse(await check(update, 0, { AGENTHUB_CLAUDE_BIN: 'must-not-be-called' }));
  assert.equal(changed.status, 'updated');
  assert.deepEqual(changed.peer, { ...owned.peer, addresses: ['192.0.2.17:80', 'relay.test:8080'], description: 'Relay API maintainer' });
  assert.equal(JSON.parse(await check(update, 0, { AGENTHUB_CLAUDE_BIN: 'must-not-be-called' })).status, 'existing');
  assert.equal(initial.platform, process.platform);
  assert.equal(initial.architecture, process.arch);
  assert.equal(initial.pairingFilePresent, false);
  assert.deepEqual(initial.adapters, { names: ['dsh', 'codex'], source: 'default', invalid: false });
  assert.deepEqual(initial.agents.dsh, { sessionsPresent: false, mode: 'read-only', configFileInvalid: false });
  assert.deepEqual(initial.agents.codex, { sessionsPresent: false, cliFound: false, desktopConnectionDiscovered: false });
  assert.equal(initial.feishuExports, 'disabled');
  assert(!fs.existsSync(configDir));

  const agDir = path.join(home, '.gemini', 'config', 'sidecars', 'agenthub-bridge');
  await check(['configure', '--install-antigravity-sidecar'], 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(agDir, 'sidecar.json'), 'utf8'));
  assert.equal(fs.realpathSync(manifest.command), fs.realpathSync(exe));
  assert.deepEqual(manifest.args, ['bridge.mjs']);
  assert.deepEqual(fs.readFileSync(path.join(agDir, 'bridge.mjs')), fs.readFileSync(path.join(pkg, 'antigravity-sidecar', 'bridge.mjs')));
  const detected = JSON.parse(await check(['doctor', '--all'], 0));
  assert.equal(detected.agents.antigravity.sidecarConfigured, true);
  assert.equal(detected.agents['doubao-work'].sessionsPresent, false);
  if (process.platform === 'win32' && detected.agents['doubao-work'].compilerPresent) {
    assert.equal(detected.agents['doubao-work'].bundled, true);
    assert.ok(fs.existsSync(path.join(pkg, 'agent', 'bin', 'doubao-work.exe')));
  }
  assert.deepEqual(detected.adapters, initial.adapters);
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\ag-${randomUUID()}` : path.join(os.tmpdir(), `ag-${randomUUID()}.sock`);
  const ipc = createIpcServer();
  const signal = AbortSignal.timeout(5000);
  ipc.listen(endpoint);
  await once(ipc, 'listening', { signal });
  const connected = once(ipc, 'connection', { signal });
  const sidecarProcess = spawn(manifest.command, manifest.args, { cwd: agDir, windowsHide: true,
    env: { ...env, AGENTHUB_ANTIGRAVITY_BRIDGE_PIPE: endpoint } });
  const bridgeDone = once(sidecarProcess, 'close');
  try {
    const [socket] = await connected;
    const lines = createInterface({ input: socket });
    const [helloFrame] = await once(lines, 'line', { signal });
    const frame = JSON.parse(helloFrame);
    assert.equal(frame.op, 'hello');
    assert.equal(frame.agentapiAvailable, false);
  } finally {
    sidecarProcess.kill();
    await bridgeDone;
    ipc.close();
  }
  const unrelated = path.join(agDir, 'local-notes.txt');
  fs.writeFileSync(unrelated, 'keep');
  await check(['configure', '--uninstall-antigravity-sidecar'], 0);
  assert.equal(fs.existsSync(path.join(agDir, 'sidecar.json')), false);
  assert.equal(fs.existsSync(path.join(agDir, 'bridge.mjs')), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');

  await check(['pair', hub, 'invalid-fixture-code'], 1);
  assert(!fs.existsSync(config));
  const settingsFile = path.join(configDir, 'node-settings.json');
  const configured = ['configure', '--adapters', 'claude-code,hermes,claude-code', '--config-dir', configDir];
  await check(configured, 0);
  const settings = fs.readFileSync(settingsFile, 'utf8');
  assert.deepEqual(JSON.parse(settings), { adapters: ['claude-code', 'hermes'] });
  assert.match(await check(['pair', hub, pairCode], 0, { AGENTHUB_HUB: 'http://127.0.0.1:1' }), /Paired/);
  const saved = fs.readFileSync(config, 'utf8');
  assert.equal(JSON.parse(saved).hub, hub.replace('http:', 'ws:'));
  assert.equal(JSON.parse(saved).deviceId, pairedDevice);
  assert.match(await check(['pair', `${hub}/`, pairCode], 0), /Already paired/);
  assert.match(await check(['run', '--hub', 'http://127.0.0.1:1'], 1), /different Hub/);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);
  assert.equal(requests.length, 2);
  assert.deepEqual((requests[1] as { adapters: string[] }).adapters, ['claude-code', 'hermes']);
  assert.equal(wss.clients.size, 0);

  const hello = () => once(events, 'hello', { signal: AbortSignal.timeout(12_000) });
  const firstHello = hello();
  const running = launch(['run', '--config-dir', configDir], { AGENTHUB_NODE_CONFIG_DIR: path.join(dir, 'ignored config') });
  const [device, ws] = await firstHello;
  assert.equal(device.id, pairedDevice);
  assert.deepEqual(device.adapters, ['claude-code', 'hermes']);
  const reconnected = hello();
  ws.terminate();
  assert.equal((await reconnected)[0].id, pairedDevice);
  running.child.kill();
  await running.done;
  assert.doesNotMatch(running.output(), new RegExp(`${pairCode}|${token}`));

  const afterRestart = hello();
  const restarted = launch(['run']);
  const [restartedDevice] = await afterRestart;
  assert.equal(restartedDevice.id, pairedDevice);
  assert.deepEqual(restartedDevice.adapters, ['claude-code', 'hermes']);
  restarted.child.kill();
  await restarted.done;
  const overrideHello = hello();
  const overridden = launch(['run'], { AGENTHUB_ADAPTERS: 'codex' });
  assert.deepEqual((await overrideHello)[0].adapters, ['codex']);
  overridden.child.kill();
  await overridden.done;
  assert.equal(requests.length, 2);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);

  const legacyEnv = { AGENTHUB_NODE_CONFIG_DIR: path.join(dir, 'Legacy config') };
  const legacyFile = path.join(legacyEnv.AGENTHUB_NODE_CONFIG_DIR, 'node.json');
  const { hub: _savedHub, ...credentials } = JSON.parse(saved);
  const legacy = { ...credentials, extra: { setting: true } };
  fs.mkdirSync(legacyEnv.AGENTHUB_NODE_CONFIG_DIR);
  fs.writeFileSync(legacyFile, JSON.stringify(legacy));
  await check(['pair', `${hub}/`, pairCode], 0, legacyEnv);
  assert.deepEqual(JSON.parse(fs.readFileSync(legacyFile, 'utf8')), { ...legacy, hub: hub.replace('http:', 'ws:') });
  const afterLegacyPair = hello();
  const legacyRun = launch(['run'], legacyEnv);
  const [legacyDevice] = await afterLegacyPair;
  assert.equal(legacyDevice.id, pairedDevice);
  assert.deepEqual(legacyDevice.adapters, ['dsh', 'codex']);
  legacyRun.child.kill();
  await legacyRun.done;
  assert.equal(requests.length, 2);

  rejectCredentials = true;
  assert.match(await check(['run'], 1), /rejected device credentials/);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);

  // The doctor and configure commands operate on disconnected, untrusted fixture data.
  const history = path.join(configDir, 'history-cursors.json');
  const writers = path.join(configDir, 'claude-writers.json');
  const hermesWriters = path.join(configDir, 'hermes-writers.json');
  const dshFile = path.join(configDir, 'dsh.json');
  const fixtureData = 'private-fixture';
  fs.writeFileSync(history, fixtureData);
  fs.writeFileSync(writers, fixtureData);
  fs.writeFileSync(hermesWriters, fixtureData);
  fs.writeFileSync(dshFile, '{"unrelated":"private-fixture"}');
  await check(configured, 0);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settings);
  const allAgents = { AGENTHUB_ADAPTERS: 'dsh,codex,claude-code,hermes,private-fixture',
    AGENTHUB_CLAUDE_BIN: path.join(home, 'claude-fixture.mjs'),
    AGENTHUB_HERMES_BIN: path.join(home, 'hermes-fixture.mjs'), DSH_LAUNCH_TOKEN: fixtureData };
  for (const dir of [env.DSH_SESSIONS_ROOT, path.join(env.CODEX_HOME, 'sessions'), path.join(home, '.claude', 'projects'),
    path.join(home, '.hermes')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, '.hermes', 'state.db'), fixtureData);
  fs.writeFileSync(allAgents.AGENTHUB_CLAUDE_BIN, 'throw new Error("must never be invoked")');
  fs.writeFileSync(allAgents.AGENTHUB_HERMES_BIN, 'throw new Error("must never be invoked")');
  await check(['configure', '--dsh-apiproxy', 'http://127.0.0.1:1', '--enable-feishu-exports'], 0);
  const proxyConfig = { unrelated: fixtureData, protocol: 'apiproxy', guiUrl: 'http://127.0.0.1:1' };
  assert.deepEqual(JSON.parse(fs.readFileSync(dshFile, 'utf8')), proxyConfig);
  assert.deepEqual((await doctor(allAgents)).agents.dsh, { sessionsPresent: true, mode: 'apiproxy', configFileInvalid: false });
  await check(['configure', '--dsh-bridge', 'http://127.0.0.1:2'], 0);
  const bridge = fs.readFileSync(dshFile, 'utf8');
  assert.deepEqual(JSON.parse(bridge), { unrelated: fixtureData, guiUrl: 'http://127.0.0.1:1', bridgeUrl: 'http://127.0.0.1:2' });
  const complete = await doctor(allAgents);
  assert.equal(complete.pairingFilePresent, true);
  assert.deepEqual(complete.adapters, { names: ['dsh', 'codex', 'claude-code', 'hermes'], source: 'environment', invalid: true });
  assert.deepEqual(complete.agents, {
    dsh: { sessionsPresent: true, mode: 'bridge', configFileInvalid: false },
    codex: { sessionsPresent: true, cliFound: false, desktopConnectionDiscovered: false },
    'claude-code': { projectsPresent: true, cliFound: true },
    hermes: { stateFilePresent: true, cliFound: true, mode: 'existing-cli-feishu-text' },
  });
  assert.deepEqual((await doctor({ ...allAgents, AGENTHUB_HERMES_BIN: 'relative.mjs' })).agents.hermes,
    { stateFilePresent: true, cliFound: false, mode: 'read-only' });
  assert.equal(complete.feishuExports, 'present');
  assert.equal((await doctor({ AGENTHUB_FEISHU_EXPORT_DIR: 'private-fixture' })).feishuExports, 'invalid');
  const invalid = ['configure', '--adapters', 'codex', '--dsh-bridge', 'https://private-fixture@127.0.0.1:3/'];
  assert.doesNotMatch(await check(invalid, 1), /private-fixture/);
  assert.equal(fs.readFileSync(dshFile, 'utf8'), bridge);
  fs.writeFileSync(dshFile, `not JSON: ${fixtureData}`);
  fs.writeFileSync(settingsFile, `not JSON: ${fixtureData}`);
  const broken = await doctor();
  assert.deepEqual(broken.adapters, { names: ['dsh', 'codex'], source: 'default', invalid: true });
  assert.deepEqual(broken.agents.dsh, { sessionsPresent: true, mode: 'read-only', configFileInvalid: true });
  const recovered = await doctor({ AGENTHUB_DSH_BRIDGE: 'http://127.0.0.1:2' });
  assert.deepEqual(recovered.agents.dsh, { sessionsPresent: true, mode: 'bridge', configFileInvalid: true });
  const malformed = JSON.stringify({ adapters: ['claude-code', fixtureData] });
  fs.writeFileSync(settingsFile, malformed);
  assert.deepEqual((await doctor()).adapters, { names: ['claude-code'], source: 'file', invalid: true });
  assert.equal(fs.readFileSync(dshFile, 'utf8'), `not JSON: ${fixtureData}`);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), malformed);
  assert.equal(fs.readFileSync(history, 'utf8'), fixtureData);
  assert.equal(fs.readFileSync(writers, 'utf8'), fixtureData);
  assert.equal(fs.readFileSync(hermesWriters, 'utf8'), fixtureData);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);
  assert.equal(requests.length, 2);
  assert(!fs.readdirSync(configDir).some(file => file.endsWith('.tmp')));

  // Observe the actual launcher-to-service arguments without invoking a host service manager.
  fs.writeFileSync(path.join(pkg, 'service.mjs'),
    'export function manageService(command, options) { console.log(JSON.stringify({ command, options })); }\n');
  const service = spawnSync(process.execPath, [launcher, 'install', '--config-dir', configDir], { cwd: home, env, encoding: 'utf8' });
  assert.equal(service.status, 0, service.stderr);
  const { command, options } = JSON.parse(service.stdout);
  assert.equal(command, 'install');
  assert.equal(options.runtime, exe);
  assert.equal(options.launcher, launcher);
  assert.equal(options.configDir, configDir);

  if (lite) return;
  const explicitRuntime = path.join(dir, 'Target runtime fixture');
  fs.writeFileSync(explicitRuntime, 'cross-build target binary fixture');
  const target = native.startsWith('linux-') ? 'win32-x64' : 'linux-x64';
  const noRuntime = spawnSync(process.execPath, [builder, '--target', target, '--out', out], { encoding: 'utf8' });
  assert.equal(noRuntime.status, 1);
  assert.match(noRuntime.stderr, /require --runtime/);
  const cross = spawnSync(process.execPath, [builder, '--target', target, '--runtime', explicitRuntime, '--license', license, '--out', out], { encoding: 'utf8' });
  assert.equal(cross.status, 0, cross.stderr);
  const staged = path.join(out, `agenthub-node-${target}`, target.startsWith('win32-') ? 'node.exe' : 'node');
  assert.equal(fs.readFileSync(staged, 'utf8'), fs.readFileSync(explicitRuntime, 'utf8'));
  if (process.platform !== 'win32' && target.startsWith('linux-')) fs.accessSync(staged, fs.constants.X_OK);
}

test('a relocated full package pairs and runs with its bundled Node', { timeout: 40_000 }, t => checkRelocatedPackage(t, false));
test('a relocated lite package pairs and runs with an external Node and empty PATH', { timeout: 40_000 }, t => checkRelocatedPackage(t, true));

test('legacy node.json is unchanged by run; only explicit pair records its address without exchanging the code', async t => {
  const { dir } = fixtureDir(t);
  const file = path.join(dir, 'node.json');
  const legacy = { deviceId: 'legacy', deviceName: 'local', token: 'test-only' };
  const original = JSON.stringify(legacy);
  fs.writeFileSync(file, original);
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected pair exchange'); });
  const options = { configDir: dir, hub: 'https://example.invalid/' };
  const result = await loadNode(options, []);
  assert.equal(result.hub, 'wss://example.invalid');
  assert.deepEqual(result.config, legacy);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const paired = await loadNode({ ...options, pairOnly: true, code: 'fixture-code' }, []);
  assert.deepEqual(paired.config, { ...legacy, hub: 'wss://example.invalid' });
  const updated = fs.readFileSync(file, 'utf8');
  await assert.rejects(loadNode({ ...options, hub: 'https://other.invalid', pairOnly: true, code: 'fixture-code' }, []), /different Hub/);
  assert.equal(fs.readFileSync(file, 'utf8'), updated);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(dir), ['node.json']);
});

const success = { status: 0, stdout: '', stderr: '' };
type Exec = (file: string, args: string[]) => { status: number; stdout: string; stderr: string };

test('Linux user unit quotes stable absolute paths, does not restart, and preserves the custom config', t => {
  const { dir } = fixtureDir(t);
  const options = {
    platform: 'linux', home: dir, xdgConfig: path.join(dir, 'User config'),
    runtime: '/opt/AgentHub %i/bin $HOME/node', launcher: '/opt/AgentHub %i/agenthub.mjs',
    configDir: path.join(dir, 'Paired state'),
  };
  const outfile = path.join(options.xdgConfig, 'systemd', 'user', 'agenthub-node.service');
  fs.mkdirSync(options.configDir);
  const file = path.join(options.configDir, 'node.json');
  fs.writeFileSync(file, 'private-fixture');
  const calls: string[][] = [];
  const output: string[] = [];
  const exec: Exec = (tool, args) => {
    assert.equal(tool, 'systemctl');
    calls.push(args.slice());
    return { ...success, stdout: args[1] === 'show' ? 'inactive\n' : '' };
  };
  for (const action of ['install', 'install', 'status', 'stop']) manageService(action, options, exec, output.push.bind(output));
  const text = fs.readFileSync(outfile, 'utf8');
  assert.match(text, /ExecStart=:"\/opt\/AgentHub %%i\/bin \$HOME\/node" .* "--config-dir" /);
  assert.doesNotMatch(text, /private-fixture|Restart=|Environment=/);
  assert.deepEqual(output, ['AgentHub Node service: inactive']);
  manageService('start', options, exec);
  assert.throws(() => manageService('uninstall', options, () => ({ ...success, status: 1, stderr: 'failure fixture' })), /failure fixture/);
  assert(fs.existsSync(outfile));
  manageService('uninstall', options, exec);
  assert.deepEqual(calls.map(args => args.slice(0, 2)), ['daemon-reload', 'enable', 'restart', 'daemon-reload',
    'enable', 'restart', 'show', 'stop', 'start', 'disable', 'daemon-reload'].map(action => ['--user', action]));
  assert.equal(fs.readFileSync(file, 'utf8'), 'private-fixture');
  assert(!fs.existsSync(outfile));
});

test('macOS login agent supports install, stop without unregistering, re-start and removal', t => {
  const { dir } = fixtureDir(t);
  const options = {
    platform: 'darwin', home: dir, uid: 501, runtime: '/Applications/Hub & tools/node',
    launcher: '/Applications/Hub & tools/agenthub.mjs', configDir: '/Users/Tester/Node State',
  };
  const file = path.join(dir, 'Library', 'LaunchAgents', 'com.agenthub.node.plist');
  const target = 'gui/501/com.agenthub.node';
  const domain = 'gui/501';
  const calls: string[][] = [];
  const output: string[] = [];
  let running = false;
  const exec: Exec = (tool, args) => {
    assert.equal(tool, '/bin/launchctl');
    calls.push(args.slice());
    if (args[0] === 'print' && args[1] === target) return running ? { ...success, stdout: '\tstate = running\n' } : { ...success, status: 113 };
    if (args[0] === 'bootstrap' || args[0] === 'kickstart') running = true;
    if (args[0] === 'bootout') running = false;
    return success;
  };
  const perform = (action: string) => manageService(action, options, exec, output.push.bind(output));
  perform('install');
  assert.match(fs.readFileSync(file, 'utf8'), /<string>\/Applications\/Hub &amp; tools\/node<\/string>/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /KeepAlive|EnvironmentVariables/);
  perform('install');
  perform('status');
  perform('stop');
  assert(fs.existsSync(file));
  perform('status');
  perform('start');
  perform('uninstall');
  assert.deepEqual(calls.filter(([action]) => action !== 'print'), [
    ['bootstrap', domain, file], ['bootout', target], ['bootstrap', domain, file], ['bootout', target],
    ['bootstrap', domain, file], ['bootout', target],
  ]);
  assert.deepEqual(output, ['AgentHub Node service: running', 'AgentHub Node service: stopped']);
  assert(!fs.existsSync(file));
});

test('Windows uses an encoded per-user logon task with direct runtime invocation and no restart policy', () => {
  const options = {
    platform: 'win32', home: 'C:\\Users\\Test', systemRoot: 'C:\\Windows',
    configDir: "C:\\User's data\\\u4fdd\u5b58\\",
    runtime: 'C:\\Test Tools\\node.exe', launcher: 'C:\\Test Tools\\agenthub.mjs',
  };
  const outputs: string[] = [];
  for (const action of ['install', 'start', 'status', 'stop', 'uninstall']) {
    manageService(action, options, (tool, args) => {
      assert.equal(tool, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      const script = Buffer.from(args[4], 'base64').toString('utf16le');
      assert.equal(script, scheduledTaskScript(action, options));
      assert.match(script, /\$identity.User.Value/);
      if (action === 'install') {
        assert.match(script, /LogonType Interactive -RunLevel Limited/);
        assert.match(script, /-AtLogOn -User \$identity.Name/);
        assert.match(script, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
        assert.match(script, /-Argument '"C:\\Test Tools\\agenthub.mjs" "run" "--config-dir" "C:\\User''s data\\\u4fdd\u5b58\\\\"'/);
      }
      if (action === 'stop') assert.doesNotMatch(script, /Unregister-ScheduledTask/);
      if (action === 'uninstall') assert.match(script, /Unregister-ScheduledTask/);
      assert.doesNotMatch(script, /RestartCount|RestartInterval|Remove-Item|NODE_OPTIONS/);
      return { ...success, stdout: action === 'status' ? 'AgentHub Node service: Running\r\n' : '' };
    }, outputs.push.bind(outputs));
  }
  assert.deepEqual(outputs, ['AgentHub Node service: Running']);
  assert.throws(() => manageService('start', options, () => ({ ...success, status: 1, stderr: 'failure fixture' })), /failure fixture/);
});

test('Windows task query distinguishes absence and query failures without calling Task Scheduler', {
  skip: process.platform !== 'win32',
}, () => {
  const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = scheduledTaskScript('status', {
    runtime: 'C:\\fixture\\node.exe', launcher: 'C:\\fixture\\agenthub.mjs', configDir: 'C:\\fixture\\config',
  });
  const runWithStub = (body: string) => {
    const stub = `function Get-ScheduledTask { [CmdletBinding()] param() ${body} }\n`;
    const encoded = Buffer.from(stub + script, 'utf16le').toString('base64');
    return spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', windowsHide: true,
    });
  };
  const absent = runWithStub(`
    [pscustomobject]@{ TaskPath = '\\other\\'; TaskName = $name; State = 'Running' }
    [pscustomobject]@{ TaskPath = '\\'; TaskName = "$name obsolete"; State = 'Running' }
  `);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /not installed/);
  const found = runWithStub(`[pscustomobject]@{ TaskPath = '\\'; TaskName = $name; State = 'Running' }`);
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /service: Running/);
  const failure = runWithStub("Write-Error 'task-query-failure-fixture'");
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /task-query-failure-fixture/);
  assert.doesNotMatch(failure.stdout, /not installed/);
});
