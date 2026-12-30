import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { FEISHU_CHUNK_BYTES } from '../shared/feishu-export.ts';

// The preload replaces both file scanners and the app-server transport before the Node entry is evaluated.
test('Node routes through cached metadata, preserves create group and acknowledges only confirmed sends', { timeout: 20_000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-node-test-'));
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(hub, 'listening');
  const base = new URL('../agent/src/', import.meta.url);
  const id = '00000000-0000-4000-8000-000000000001';
  const turn = '00000000-0000-4000-8000-000000000002';
  const externalClaude = '00000000-0000-4000-8000-000000000003';
  const project = path.join(home, 'Project With Spaces');
  await fs.mkdir(project);
  // Advertise CLI capability for attachment routing. The preload replaces the actual transport.
  await fs.writeFile(path.join(home, process.platform === 'win32' ? 'codex.exe' : 'codex'), '', { mode: 0o700 });
  const preload = path.join(home, 'fixture.mjs');
  // Discover only this fixture pipe/socket, never an installed Desktop instance.
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + path.basename(home) : path.join(home, 'desktop.sock');
  if (process.platform !== 'win32') {
    const desktop = net.createServer(socket => socket.destroy());
    desktop.listen(pipe);
    await once(desktop, 'listening');
    t.after(() => new Promise<void>(resolve => desktop.close(() => resolve())));
  }
  const exportRoot = path.join(home, 'exports');
  const fileDir = path.join(exportRoot, 'dsh', 'fixture-dsh');
  const attachment = Buffer.from([0, 255, 1]);
  await fs.mkdir(fileDir, { recursive: true });
  await fs.writeFile(path.join(fileDir, 'fixture.dat'), attachment);
  const externalDir = path.join(exportRoot, 'claude-code', externalClaude);
  await fs.mkdir(externalDir, { recursive: true });
  await fs.writeFile(path.join(externalDir, 'fixture.dat'), attachment);
  await fs.mkdir(path.join(home, '.agenthub'));
  await fs.writeFile(path.join(home, '.agenthub', 'node.json'), JSON.stringify({ deviceId: 'fixture', token: 'fixture', deviceName: 'fixture' }));
  await fs.writeFile(preload, `
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    import { DshAdapter } from ${JSON.stringify(new URL('dsh-adapter.ts', base))};
    import { CodexAdapter } from ${JSON.stringify(new URL('codex-adapter.ts', base))};
    import { ClaudeAdapter } from ${JSON.stringify(new URL('claude-adapter.ts', base))};
    import { CodexAppServerClient as Client, CodexRpcError } from ${JSON.stringify(new URL('codex-app-server.ts', base))};
    import { CodexDesktopClient } from ${JSON.stringify(new URL('codex-desktop.ts', base))};
    const cwd = ${JSON.stringify(project)};
    const marker = path.join(cwd, 'generation-changed');
    const open = fsp.open;
    const link = fsp.link;
    const desktopSendLog = path.join(cwd, 'desktop-sends');
    let movedClaude;
    fsp.link = async function(from, to) {
      if (path.basename(to) === 'chunked.dat') throw Object.assign(new Error('hard links unavailable'), {code: 'ENOTSUP'});
      return link(from, to);
    };
    fsp.open = async function(file, ...args) {
      const handle = await open(file, ...args);
      if (path.basename(file) === '.partial' && fs.existsSync(path.join(cwd, 'race-write'))) {
        const write = handle.write.bind(handle);
        handle.write = async function(...data) {
          const result = await write(...data);
          fs.writeFileSync(marker, '');
          return result;
        };
      } else if (path.basename(file) === 'change-during-read.dat') {
        const read = handle.read.bind(handle);
        handle.read = async function(...data) {
          const result = await read(...data);
          movedClaude = path.basename(path.dirname(file));
          return result;
        };
      } else if (path.basename(file) === 'legacy-overflow.dat' && !fs.existsSync(path.join(cwd, 'allow-overflow-read'))) {
        handle.read = async function() {
          fs.writeFileSync(path.join(cwd, 'unexpected-overflow-read'), '');
          throw new Error('overflow should be rejected before file bytes are read');
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    // Suppress ticks during the race assertions so only a fresh command scan can see the change.
    const setIntervalFixture = globalThis.setInterval;
    globalThis.setInterval = (tick, delay, ...args) => setIntervalFixture(delay === 20 ? (...tickArgs) => {
      if (!fs.existsSync(path.join(cwd, 'pause-poll'))) tick(...tickArgs);
    } : tick, delay, ...args);
    let continued = false;
    let orcaLoaded = false;
    CodexDesktopClient.prototype.threadStatus = async function(threadId) {
      if (threadId !== 'desktop-fixture') throw new Error('unexpected desktop status lookup');
      return 'waiting_input';
    };
    CodexDesktopClient.prototype.hasLoadedThread = async function(threadId) {
      if (threadId !== 'orca-fixture') throw new Error('unexpected lookup');
      if (orcaLoaded) return true;
      orcaLoaded = true;
      return false;
    };
    CodexDesktopClient.prototype.sendMessage = async function(threadId, text, beforeSend) {
      if (threadId === 'orca-fixture' && text === 'after takeover' && orcaLoaded) {
        beforeSend?.();
        fs.appendFileSync(path.join(cwd, 'orca-sends'), text + '\\n');
        return;
      }
      if (threadId === 'desktop-fixture' && ['private-fixture-text', 'change-before-dispatch'].includes(text)) {
        if (text === 'change-before-dispatch') fs.writeFileSync(marker, '');
        beforeSend?.();
        fs.appendFileSync(desktopSendLog, text + '\\n');
        return;
      }
      if (threadId !== '${id}' || text !== 'same original fixture' || continued) throw new Error('wrong desktop route');
      continued = true;
    };
    for (const Adapter of [CodexAdapter, DshAdapter]) Adapter.prototype.list = () => [];
    let createdGeneration;
    for (const Adapter of [CodexAdapter, DshAdapter]) {
      Adapter.prototype.discard = () => {};
      Adapter.prototype.seedGeneration = (_id, generation) => { createdGeneration = generation; };
    }
    DshAdapter.prototype.list = () => [{ id: '', deviceId: '', localId: 'fixture-dsh', agent: 'dsh', title: 'fixture', cwd,
      status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 1, file: 'fixture', generation: 'dsh-fixture' }];
    DshAdapter.prototype.readNew = () => [];
    ClaudeAdapter.prototype.list = () => ['${externalClaude}', ...(movedClaude ? [movedClaude] : [])].map(localId => ({
      id: '', deviceId: '', localId, agent: 'claude-code',
      title: 'external', cwd, status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 1, file: 'fixture', generation: 'claude-external',
    }));
    ClaudeAdapter.prototype.discard = () => {};
    let persisted = false;
    const messages = [{ sessionId: '${id}', seq: 2, kind: 'assistant', role: 'assistant', text: 'first live answer', time: 1 }];
    const added = [{ ...messages[0], seq: 5, text: 'continued live answer' }];
    CodexAdapter.prototype.list = () => [
      { id: '', deviceId: '', localId: 'work-fixture', agent: 'codex', originator: 'codex_work_desktop', title: 'Work',
        cwd, status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 1, file: 'work', generation: 'work-v1' },
      { id: '', deviceId: '', localId: 'orca-fixture', agent: 'codex', originator: 'orca_desktop', title: 'Home',
        cwd, status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 1, file: 'orca', generation: 'orca-fixture' },
      { id: '', deviceId: '', localId: 'desktop-fixture', agent: 'codex', originator: 'Codex Desktop', title: 'desktop',
        cwd, status: 'idle', createdAt: 1, updatedAt: 1, lastSeq: 1, file: 'fixture', revision: 'quiet',
        generation: fs.existsSync(path.join(cwd, 'generation-changed')) ? 'desktop-replaced' : 'desktop-fixture' },
      ...(persisted ? [{ id: '', deviceId: '', localId: '${id}', agent: 'codex', originator: 'agenthub', title: 'created', cwd: 'fixture', status: 'idle',
        outcome: 'success', createdAt: 1, updatedAt: 1, lastSeq: continued ? 6 : 3, file: continued ? 'continuation' : 'created',
        generation: createdGeneration, revision: continued ? 'second' : 'first' }] : []),
    ];
    CodexAdapter.prototype.readNew = (_id, file) => file === 'continuation' ? added : file === 'created' ? messages : [];
    CodexAdapter.prototype.takeResults = file => file === 'continuation' ? [{ seq: 6, startSeq: 4, outcome: 'success' }]
      : file === 'created' ? [{ seq: 3, startSeq: 1, outcome: 'success' }] : [];
    Client.prototype.start = async function() { this.ready = true; };
    Client.prototype.request = async function(method, params) {
      if (method === 'thread/queue/add' && params.threadId === 'work-fixture') {
        return { queuedSubmission: { id: '${turn}', clientUserMessageId: params.clientUserMessageId } };
      }
      if (method === 'thread/resume' && ['orca-fixture', 'work-fixture'].includes(params.threadId)) {
        throw new CodexRpcError(method, 'fixture already has an active writer');
      }
      if (method === 'thread/start') return {thread: {id: '${id}', cwd: params.cwd}};
      if (method === 'turn/start') {
        if (params.input[0].text !== 'private-fixture-text') throw new Error('unexpected synthetic prompt');
        if (this.sent) throw new Error('unexpected second start');
        this.sent = true;
        persisted = true;
        this.emit('turn/completed', { threadId: '${id}', turn: { id: '${turn}', status: 'completed' } });
        return {turn:{id:'${turn}'}};
      }
      if (method === 'thread/unsubscribe') {
        this.unsubscribed = params.threadId === '${id}';
        return { status: 'unsubscribed' };
      }
      if (method === 'thread/resume' && params.threadId === '${id}' && this.unsubscribed) {
        throw new CodexRpcError(method, 'fixture already has an active writer');
      }
      throw new Error('unexpected fixture request');
    };
  `);
  const address = hub.address();
  assert.ok(address && typeof address === 'object');
  const received: any[] = [];
  const connected = new Promise<WebSocket>(resolve => hub.once('connection', socket => {
    socket.on('message', bytes => received.push(JSON.parse(bytes.toString())));
    resolve(socket);
  }));
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('index.ts', base))], {
    cwd: home, env: { HOME: home, USERPROFILE: home, PATH: home, SystemRoot: process.env.SystemRoot,
      AGENTHUB_HUB: `ws://127.0.0.1:${address.port}`, AGENTHUB_POLL_MS: '20',
      AGENTHUB_ADAPTERS: 'dsh,codex,claude-code', AGENTHUB_CLAUDE_BIN: preload,
      AGENTHUB_CODEX_WORK_HISTORY: '1', AGENTHUB_CODEX_WORK_WRITE: '1',
      AGENTHUB_FEISHU_EXPORT_DIR: exportRoot, CODEX_APP_TOOLS_PIPE_PATH: pipe }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', v => { output += v; }); child.stderr.on('data', v => { output += v; });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill(); await exited;
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    await fs.rm(home, { recursive: true, force: true });
  });
  const socket = await Promise.race([connected, exited.then(() => { throw new Error('fixture node exited: ' + output); })]);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(received[0]?.payload.history, true);
  assert.equal(received[0]?.payload.feishuChunks, true);
  assert.equal(received.filter(row => row.name === 'session.append').length, 0, 'initial sync is metadata only');
  assert.equal(received.filter(row => row.name === 'session.upsert' && row.payload.session.agent === 'dsh').length, 1, 'unchanged metadata must not be rebroadcast');
  let serial = 0;
  const call = (name: string, payload: unknown) => new Promise<any>(resolve => {
    const requestId = String(++serial);
    function message(bytes: Buffer) {
      const event = JSON.parse(bytes.toString());
      if (event.payload.for === requestId) { socket.off('message', message); resolve(event); }
    }
    socket.on('message', message);
    socket.send(JSON.stringify({ id: requestId, type: 'command', name, payload }));
  });
  const made = await call('session.create', { deviceId: 'fixture', agent: 'codex', cwd: home, group: 'codex' });
  assert.equal(made.payload.result.localId, id);
  assert.equal(received.find(row => row.name === 'session.upsert' && row.payload.session.localId === id)?.payload.session.createdVia, 'codex');
  const desktopStatus = (status: string) => new Promise<void>(resolve => {
    function changed(bytes: Buffer) {
      const frame = JSON.parse(bytes.toString());
      if (frame.name !== 'session.upsert' || frame.payload.session.localId !== 'desktop-fixture' ||
          frame.payload.session.status !== status) return;
      assert.equal(frame.payload.session.controls.stop, false);
      socket.off('message', changed);
      resolve();
    }
    socket.on('message', changed);
  });
  const waiting = desktopStatus('waiting_input');
  await call('session.watch', { sessions: [{ agent: 'codex', sessionId: 'desktop-fixture' }] });
  await waiting;
  const unwatched = desktopStatus('idle');
  assert.equal((await call('session.watch', { sessions: [{ agent: 'codex', sessionId: id }] })).name, 'ack');
  await unwatched;
  assert.equal(received.some(m => m.name === 'session.inputs' && m.payload.sessionId === 'desktop-fixture'), false);
  assert.equal(received.some(row => row.name === 'session.prune'), false);
  const payload = { sessionId: id, text: 'private-fixture-text' };
  const work = received.find(row => row.name === 'session.upsert' && row.payload.session.localId === 'work-fixture');
  assert.deepEqual(work.payload.session.controls, { send: true, stop: false, model: true, codexHandoff: true });
  const queued = await call('session.send', { sessionId: 'work-fixture', agent: 'codex', source: 'feishu', text: 'fixture' });
  assert.deepEqual(queued.payload.result, { delivery: 'queued' });
  const busy = await call('session.send', { ...payload, sessionId: 'orca-fixture', agent: 'codex' });
  assert.equal(busy.name, 'error');
  assert.equal(busy.payload.code, 'orca_writer_busy');
  assert.match(busy.payload.error, /Orca.*未投递/);
  const resumed = await call('session.send', { sessionId: 'orca-fixture', agent: 'codex', text: 'after takeover', generation: 'orca-fixture' });
  assert.deepEqual(resumed.payload.result, { delivery: 'accepted' });
  assert.equal(await fs.readFile(path.join(project, 'orca-sends'), 'utf8'), 'after takeover\n');
  assert.equal((await call('session.send', { ...payload, agent: 'dsh' })).name, 'error');
  assert.equal((await call('session.send', { ...payload, deviceId: 'wrong' })).name, 'error');
  const nextAppend = (seq: number) => new Promise<any>(resolve => {
    function onAppend(bytes: Buffer) {
      const frame = JSON.parse(bytes.toString());
      if (frame.name !== 'session.append' || frame.payload.sessionId !== id || frame.payload.lastSeq !== seq) return;
      socket.off('message', onAppend);
      resolve(frame.payload);
    }
    socket.on('message', onAppend);
  });
  const firstPersist = nextAppend(3);
  assert.deepEqual((await call('session.send', payload)).payload.result, { delivery: 'accepted' });
  const first = await firstPersist;
  assert.equal(first.replace, false, 'first persistence of a session created on this connection is live');
  assert.equal(first.generation, received.find(row => row.name === 'session.upsert' && row.payload.session.localId === id)?.payload.generation);
  assert.deepEqual(first.results, [{ seq: 3, startSeq: 1, outcome: 'success' }]);
  assert.equal(first.messages[0].text, 'first live answer');
  assert.equal((await call('session.send', payload)).name, 'error');
  const overflowName = 'legacy-overflow.dat';
  const overflowPath = path.join(fileDir, overflowName);
  await fs.writeFile(overflowPath, '');
  // The Base64 content alone fits exactly; the actual ACK envelope puts it over the WS limit.
  const overflowSize = 75 * 1024 * 1024;
  await fs.truncate(overflowPath, overflowSize);
  const overflowParams = { agent: 'dsh', sessionId: 'fixture-dsh', name: overflowName };
  const overflow = await call('session.feishuExport', overflowParams);
  assert.equal(overflow.type, 'error');
  assert.match(overflow.payload.error, /请升级 AgentHub Hub/);
  await assert.rejects(fs.lstat(path.join(project, 'unexpected-overflow-read')), { code: 'ENOENT' });
  assert.deepEqual((await call('session.send', { ...payload, sessionId: 'desktop-fixture' })).payload.result, { delivery: 'accepted' });
  await fs.writeFile(path.join(project, 'allow-overflow-read'), '');
  const chunkedOverflow = (await call('session.feishuExport.open', overflowParams)).payload.result;
  assert.equal(chunkedOverflow.size, overflowSize);
  const chunkedRead = (await call('session.feishuExport.read', { transferId: chunkedOverflow.transferId })).payload.result;
  assert.equal(chunkedRead.done, false);
  assert.deepEqual(Buffer.from(chunkedRead.content, 'base64'), Buffer.alloc(FEISHU_CHUNK_BYTES));
  assert.equal((await call('session.feishuTransfer.abort', { transferId: chunkedOverflow.transferId })).type, 'ack');
  const continuedPersist = nextAppend(6);
  assert.deepEqual((await call('session.send', { sessionId: id, text: 'same original fixture' })).payload.result, { delivery: 'accepted' });
  const second = await continuedPersist;
  assert.equal(second.replace, false, 'new continuation must not suppress a live answer');
  assert.equal(second.generation, first.generation);
  assert.deepEqual(second.results, [{ seq: 6, startSeq: 4, outcome: 'success' }]);
  assert.deepEqual(second.messages.map((row: any) => row.text), ['continued live answer']);
  const exported = await call('session.feishuExport', { agent: 'dsh', sessionId: 'fixture-dsh', name: 'fixture.dat' });
  assert.deepEqual(exported.payload.result, { content: attachment.toString('base64') });
  assert.equal((await call('session.feishuExport', { agent: 'codex', sessionId: 'fixture-dsh', name: 'fixture.dat' })).name, 'error');
  const desktopImport = { agent: 'codex', sessionId: 'desktop-fixture', generation: 'desktop-fixture',
    type: 'file', name: 'Report With Spaces.dat', content: attachment.toString('base64') };
  for (const update of [{ generation: 'old' }, { generation: undefined }, { agent: 'dsh' },
    { deviceId: 'wrong' }, { agent: 'dsh', sessionId: 'fixture-dsh', generation: 'dsh-fixture' },
    { agent: 'claude-code', sessionId: externalClaude, generation: 'claude-external' }]) {
    assert.equal((await call('session.feishuImport', { ...desktopImport, ...update })).type, 'error');
  }
  await assert.rejects(fs.lstat(path.join(project, '.agenthub')), { code: 'ENOENT' });
  const imported = (await call('session.feishuImport', desktopImport)).payload.result;
  assert.equal(path.basename(imported.path), desktopImport.name);
  assert.equal(path.dirname(path.dirname(imported.path)), path.join(await fs.realpath(project), '.agenthub', 'inbox', 'codex', 'desktop-fixture'));
  assert.equal(imported.exportDir, path.join(await fs.realpath(exportRoot), 'codex', 'desktop-fixture'));
  assert.deepEqual(await fs.readFile(imported.path), attachment);
  await fs.writeFile(path.join(project, 'pause-poll'), '');
  await fs.writeFile(path.join(project, 'race-write'), '');
  const duringWrite = await call('session.feishuImport', { ...desktopImport, name: 'change-during-write.dat' });
  await fs.rm(path.join(project, 'race-write'));
  assert.equal(duringWrite.type, 'error');
  assert.match(duringWrite.payload.error, /会话代际已更改/);
  await fs.lstat(path.join(project, 'generation-changed'));
  const desktopPrompt = { agent: 'codex', sessionId: 'desktop-fixture', text: payload.text };
  assert.equal((await call('session.send', { ...desktopPrompt, generation: desktopImport.generation })).type, 'error');
  assert.equal((await call('session.send', { ...desktopPrompt, generation: 'desktop-replaced' })).type, 'ack');
  await fs.rm(path.join(project, 'generation-changed'));
  const duringDispatch = await call('session.send', { ...desktopPrompt,
    generation: desktopImport.generation, text: 'change-before-dispatch' });
  assert.equal(duringDispatch.type, 'error');
  assert.equal(await fs.readFile(path.join(project, 'desktop-sends'), 'utf8'), `${payload.text}\n${payload.text}\n`);
  const newImport = (await call('session.feishuImport', { ...desktopImport, generation: 'desktop-replaced' })).payload.result;
  assert.notEqual(newImport.path, imported.path);
  assert.deepEqual(await fs.readFile(newImport.path), attachment);
  const chunkImport = { ...desktopImport, generation: 'desktop-replaced', name: 'chunked.dat' };
  async function startImport() {
    const response = await call('session.feishuImport.open', chunkImport);
    assert.equal(response.type, 'ack');
    return response.payload.result.transferId;
  }
  async function writeChunk(transferId: string) {
    const response = await call('session.feishuImport.write', { transferId, content: desktopImport.content });
    assert.deepEqual(response.payload.result, {});
  }
  const inbox = path.dirname(path.dirname(newImport.path));
  assert.deepEqual((await fs.readdir(inbox)).sort(), [path.basename(path.dirname(imported.path)),
    path.basename(path.dirname(newImport.path))].sort(), 'a failed legacy import must not leave a file');
  const beforeChunks = (await fs.readdir(inbox)).sort();
  const abortedImport = await startImport();
  await writeChunk(abortedImport);
  assert.equal((await call('session.feishuTransfer.abort', { transferId: abortedImport })).type, 'ack');
  assert.deepEqual((await fs.readdir(inbox)).sort(), beforeChunks);
  const emptyImport = await startImport();
  assert.equal((await call('session.feishuImport.finish', { transferId: emptyImport })).type, 'error');
  assert.deepEqual((await fs.readdir(inbox)).sort(), beforeChunks);
  const staleImport = await startImport();
  await writeChunk(staleImport);
  await fs.rm(path.join(project, 'generation-changed'));
  const staleFinish = await call('session.feishuImport.finish', { transferId: staleImport });
  assert.equal(staleFinish.type, 'error');
  assert.match(staleFinish.payload.error, /会话代际已更改/);
  assert.deepEqual((await fs.readdir(inbox)).sort(), beforeChunks);
  await fs.writeFile(path.join(project, 'generation-changed'), '');
  const successfulImport = await startImport();
  const fullChunk = Buffer.alloc(FEISHU_CHUNK_BYTES, 0xff);
  assert.equal((await call('session.feishuImport.write', { transferId: successfulImport, content: fullChunk.toString('base64') })).type, 'ack');
  await writeChunk(successfulImport);
  const chunkedPath = (await call('session.feishuImport.finish', { transferId: successfulImport })).payload.result.path;
  assert.deepEqual(await fs.readFile(chunkedPath), Buffer.concat([fullChunk, attachment]), 'a filesystem without hard links still imports exactly');

  const largeExport = Buffer.alloc(FEISHU_CHUNK_BYTES + 2, 0xff);
  const largeExportPath = path.join(fileDir, 'large.dat');
  await fs.writeFile(largeExportPath, largeExport);
  const exportParams = { agent: 'dsh', sessionId: 'fixture-dsh', name: 'large.dat' };
  const exportOpened = (await call('session.feishuExport.open', exportParams)).payload.result;
  assert.equal(exportOpened.size, largeExport.length);
  const readChunk = (transferId: string) => call('session.feishuExport.read', { transferId });
  const firstChunk = (await readChunk(exportOpened.transferId)).payload.result;
  assert.equal(firstChunk.done, false);
  assert.deepEqual(Buffer.from(firstChunk.content, 'base64'), largeExport.subarray(0, FEISHU_CHUNK_BYTES));
  assert.deepEqual((await readChunk(exportOpened.transferId)).payload.result,
    { content: largeExport.subarray(FEISHU_CHUNK_BYTES).toString('base64'), done: true });
  assert.equal((await readChunk(exportOpened.transferId)).type, 'error');
  const changedExport = (await call('session.feishuExport.open', exportParams)).payload.result;
  await fs.appendFile(largeExportPath, 'x');
  assert.equal((await readChunk(changedExport.transferId)).type, 'error');
  assert.equal((await call('session.feishuExport', { agent: 'claude-code', sessionId: externalClaude, name: 'fixture.dat' })).type, 'error');

  const madeClaude = (await call('session.create', { agent: 'claude-code', cwd: project })).payload.result;
  assert.ok(madeClaude?.localId);
  const claudeGeneration = received.find(row => row.name === 'session.upsert' && row.payload.session.localId === madeClaude.localId)?.payload.generation;
  assert.ok(claudeGeneration);
  const image = Buffer.from('89504e470d0a1a0a0102', 'hex');
  const claudeImport = (await call('session.feishuImport', { agent: 'claude-code', sessionId: madeClaude.localId,
    generation: claudeGeneration, type: 'image', name: '', content: image.toString('base64') })).payload.result;
  assert.equal(path.basename(claudeImport.path), 'image.png');
  assert.deepEqual(await fs.readFile(claudeImport.path), image);
  const claudeExport = { agent: 'claude-code', sessionId: madeClaude.localId, name: 'output.dat' };
  const outputFile = Buffer.from([255, 17, 0]);
  await fs.writeFile(path.join(claudeImport.exportDir, claudeExport.name), outputFile);
  assert.deepEqual((await call('session.feishuExport', claudeExport)).payload.result, { content: outputFile.toString('base64') });
  const movingName = 'change-during-read.dat';
  await fs.writeFile(path.join(claudeImport.exportDir, movingName), outputFile);
  const duringRead = await call('session.feishuExport', { ...claudeExport, name: movingName });
  assert.equal(duringRead.type, 'error');
  assert.equal(duringRead.payload.result, undefined);
  assert.ok(received.some(row => row.name === 'session.upsert' && row.payload.session.localId === madeClaude.localId &&
    row.payload.generation === 'claude-external'));
  assert.equal((await call('session.cancel', claudeExport)).type, 'error', 'file access does not enable stop on Claude');
  assert.equal(output.includes(payload.text), false);

  const beforeDisconnect = (await fs.readdir(inbox)).sort();
  const disconnectedTransfer = await startImport();
  await writeChunk(disconnectedTransfer);
  assert.equal((await fs.readdir(inbox)).length, beforeDisconnect.length + 1);
  const replay = new Promise<any[]>(resolve => hub.once('connection', replacement => {
    const frames: any[] = [];
    replacement.on('message', bytes => {
      frames.push(JSON.parse(bytes.toString()));
      if (frames.filter(frame => frame.name === 'session.upsert').length === 5) {
        setTimeout(() => resolve(frames), 150);
      }
    });
  }));
  socket.terminate();
  const frames = await replay;
  assert.equal(frames[0].name, 'hello');
  assert.equal(frames[0].payload.history, true);
  assert.equal(frames[0].payload.feishuChunks, true);
  assert.deepEqual((await fs.readdir(inbox)).sort(), beforeDisconnect, 'disconnect removes incomplete files');
  assert.equal(frames.filter(frame => frame.name === 'session.append').length, 0);
  assert.ok(frames.filter(frame => frame.name === 'session.upsert').every(frame => frame.payload.baseline === true));
  assert.equal(received.filter(frame => frame.name === 'session.append' && frame.payload.sessionId === id).length, 2, 'live replies must not be repeated');
  const created = frames.find(frame => frame.name === 'session.upsert' && frame.payload.session.localId === id).payload;
  assert.equal(created.generation, first.generation);
  assert.equal(created.session.lastSeq, 6);
});

test('Node sends metadata baselines, reads actual file pages and sends only watched increments', { timeout: 12_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-node-history-'));
  const sid = 'fixture-dsh-history';
  const dshRoot = path.join(dir, 'dsh');
  const file = path.join(dshRoot, 'project', sid, 'session.v4.jsonl');
  const configDir = path.join(dir, 'node-config');
  const event = (type: string, data: unknown) => ({ type, data, time: Date.now() });
  const turn = (n: number) => [
    event('turn/start', { turn: n }),
    event('user/message', { role: 'user', content: `fixture question ${n}` }),
    event('tool/result', { output: 'fixture raw tool output' }),
    event('assistant/message', { message: { content: [{ type: 'text', text: `fixture answer ${n}` }] } }),
    event('turn/end', { turn: n, reason: 'completed' }),
  ];
  const jsonl = (rows: unknown[]) => rows.map(x => JSON.stringify(x)).join('\n') + '\n';
  const writeTurn = (n: number) => fs.appendFile(file, jsonl(turn(n)));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(configDir);
  await fs.writeFile(path.join(configDir, 'node.json'), JSON.stringify({ deviceId: 'fixture', token: 'fixture', deviceName: 'fixture' }));
  await fs.writeFile(file, jsonl([{ type: 'session', version: 4, id: sid, cwd: 'fixture', createdAt: 1 },
    event('session/title', { title: 'history fixture' }), ...Array.from({ length: 6 }, (_, i) => turn(i + 1)).flat()]));
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(hub, 'listening');
  const address = hub.address();
  assert.ok(address && typeof address === 'object');
  const frames: any[] = [];
  const [connected, setConnected] = (() => {
    let resolve!: (socket: WebSocket) => void;
    const promise = new Promise<WebSocket>(done => { resolve = done; });
    return [promise, resolve] as const;
  })();
  hub.once('connection', socket => {
    socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
    setConnected(socket);
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/src/index.ts', import.meta.url))], {
    cwd: dir, env: { HOME: dir, USERPROFILE: dir, PATH: '', SystemRoot: process.env.SystemRoot,
      CODEX_HOME: path.join(dir, 'codex'), DSH_SESSIONS_ROOT: dshRoot, AGENTHUB_NODE_CONFIG_DIR: configDir,
      CODEX_APP_TOOLS_PIPE_PATH: 'disabled', AGENTHUB_HUB: `ws://127.0.0.1:${address.port}`, AGENTHUB_POLL_MS: '50' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', v => { output += v; });
  child.stderr.on('data', v => { output += v; });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill(); await exited;
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(done => hub.close(() => done()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const socket = await Promise.race([connected, exited.then(() => { throw new Error('fixture node exited: ' + output); })]);
  async function expectFrame(predicate: (frame: any) => boolean, start = 0) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = frames.slice(start).find(predicate);
      if (found) return found;
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('expected Node frame not received: ' + JSON.stringify(frames) + output);
  }
  const upsert = (seq: number, start = 0) => expectFrame(f => f.name === 'session.upsert' && f.payload.session.lastSeq === seq, start);
  const live = (seq: number, start = 0) => expectFrame(f => f.name === 'session.append' && f.payload.lastSeq === seq, start);
  let serial = 0;
  async function call(name: string, payload: unknown) {
    const id = String(++serial);
    const start = frames.length;
    socket.send(JSON.stringify({ id, type: 'command', name, payload }));
    return expectFrame(f => f.payload.for === id, start);
  }
  const key = { agent: 'dsh', sessionId: sid };
  const first = (await upsert(31)).payload;
  assert.equal(frames[0].payload.history, true);
  assert.equal(first.baseline, true);
  assert.equal(first.session.title, 'history fixture');
  assert.ok(first.generation);
  const recent = (await call('session.history', key)).payload.result;
  assert.deepEqual(recent.messages.map((m: any) => m.seq), [13, 15, 18, 20, 23, 25, 28, 30]);
  assert.equal(recent.nextBeforeSeq, 13);
  assert.equal(recent.generation, first.generation);
  const older = (await call('session.history', { ...key, beforeSeq: recent.nextBeforeSeq })).payload.result;
  assert.deepEqual(older.messages.map((m: any) => m.seq), [3, 5, 8, 10]);
  assert.equal(older.hasMore, false);
  assert.equal((await call('session.history', { ...key, beforeSeq: 8, fromSeq: 0 })).type, 'error');
  assert.equal((await call('session.history', { ...key, sessionId: file, file })).type, 'error');

  // Whether the periodic poll or watch admission sees these rows first, they are not live.
  await writeTurn(7);
  assert.equal((await call('session.watch', { sessions: [key] })).type, 'ack');
  assert.equal((await upsert(36)).payload.baseline, false);
  assert.equal(frames.filter(f => f.name === 'session.append').length, 0);
  await writeTurn(8);
  const concurrentRead = call('session.history', key);
  const update = (await live(41)).payload;
  await concurrentRead;
  assert.equal(update.generation, first.generation);
  assert.deepEqual(update.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.text), ['fixture answer 8']);
  assert.deepEqual(update.results, [{ seq: 41, startSeq: 37, outcome: 'success' }]);

  const original = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, original.replace('fixture answer 2', 'a much longer corrected fixture answer') + jsonl(turn(9)));
  const rewrite = (await upsert(46)).payload;
  assert.equal(rewrite.baseline, true);
  assert.notEqual(rewrite.generation, first.generation);
  const corrected = (await call('session.history', { ...key, fromSeq: 5 })).payload.result;
  assert.equal(corrected.generation, rewrite.generation);
  assert.ok(corrected.messages.some((m: any) => m.text === 'a much longer corrected fixture answer'));
  await writeTurn(10);
  const afterRewrite = (await live(51)).payload;
  assert.equal(afterRewrite.generation, rewrite.generation);
  assert.deepEqual(afterRewrite.results, [{ seq: 51, startSeq: 47, outcome: 'success' }]);

  assert.equal((await call('session.watch', { sessions: [] })).type, 'ack');
  await writeTurn(11);
  await upsert(56);
  assert.deepEqual(frames.filter(f => f.name === 'session.append').map(f => f.payload.lastSeq), [41, 51]);
  assert.ok(!JSON.stringify(frames).includes('fixture raw tool output'));
  const unsolicited = JSON.stringify(frames.filter(f => f.type === 'event' && f.name !== 'session.append'));
  assert.ok(!unsolicited.includes('fixture question'));
  assert.ok(!unsolicited.includes('fixture answer'));
  const checkpoint = await fs.readFile(path.join(configDir, 'history-cursors.json'), 'utf8');
  assert.ok(!checkpoint.includes('fixture answer'));
  assert.ok(!checkpoint.includes('results'));
});
