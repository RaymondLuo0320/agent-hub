// AgentHub Node：跑在每台设备上的守护进程
// Each selected adapter reports local sessions; write controls vary by agent and session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { envelope, CodexHandoffRejected, CodexSettingsRejected, codexSettingValue, DoubaoDeliveryError, OrcaWriterBusyError, publicMessage, type Envelope, type HelloPayload, type HistoryPage, type HistoryReadOptions,
  type NodeHermesCreatePayload, type NodeHermesCreateResult, type SessionMeta, type SessionMessage, type SessionTurnResult } from '../../shared/types.ts';
import { DshAdapter } from './dsh-adapter.ts';
import { CodexAdapter } from './codex-adapter.ts';
import { ClaudeAdapter } from './claude-adapter.ts';
import { ClaudeWriters, type ClaudeOwnership, type ClaudeProjectChecks } from './claude-writers.ts';
import { HermesAdapter, type HermesTarget } from './hermes-adapter.ts';
import { HermesWriters, type HermesReceipt } from './hermes-writers.ts';
import { AntigravityAdapter, parseAntigravityLocalId } from './antigravity-adapter.ts';
import { AntigravityBridgeServer, antigravityBridgeEndpoint } from './antigravity-bridge.ts';
import { DoubaoWorkAdapter } from './doubao-work-adapter.ts';
import { DoubaoWorkWriter } from './doubao-work-writer.ts';
import { DoubaoCliAdapter, type DoubaoCliConfig } from './doubao-work-cli.ts';
import { DshHttpClient } from './dsh-http.ts';
import { DshApiProxyClient } from './dsh-apiproxy.ts';
import { getCodexAppServer } from './codex-app-server.ts';
import { CodexWriters } from './codex-writers.ts';
import { codexDesktopPipePath, getCodexDesktopClient, useMacDesktopQueue } from './codex-desktop.ts';
import { codexCliAvailable } from './codex-cli.ts';
import type { FileSession } from './adapter-projection.ts';
import { feishuExportRoot, isFeishuFileAgent, openFeishuExport, prepareFeishuExportDirectory, readFeishuExport,
  realFeishuDirectory } from './feishu-export.ts';
import { openFeishuImport, writeFeishuImport } from './feishu-import.ts';
import { FeishuTransfers } from './feishu-transfers.ts';
import { loadPeers, PeerInbox } from './peer-inbox.ts';
import { adapterSelection, loadDshConfig, loadNode, nodeConfigDirectory, nodeSettingsFile, readLocalSettings, type NodeAdapterName, type NodeOptions } from './node-config.ts';

const POLL_INTERVAL = Number(process.env.AGENTHUB_POLL_MS ?? 3000);
// Default receive limit of the WebSocket server used by legacy Hub versions.
const LEGACY_HUB_MAX_MESSAGE = 100 * 1024 * 1024;

type HermesExport = { id: string; directory: string; project: string; generation: string };

interface Adapter {
  name: string;
  checkpointVersion: number;
  checkpoints(): unknown;
  restoreCheckpoints(entries: unknown): void;
  seedGeneration(id: string, generation: string): void;
  list(collect?: (localId: string) => boolean): FileSession[];
  discard(id: string, file: string, revision?: string): void;
  readNew(id: string, file: string, revision?: string): SessionMessage[];
  takeResults(file: string): SessionTurnResult[];
  readHistory(id: string, file: string, generation: string, options: HistoryReadOptions): HistoryPage;
}

const adapterFactories: Record<NodeAdapterName, () => Adapter> = {
  dsh: () => new DshAdapter(),
  codex: () => new CodexAdapter(),
  'claude-code': () => new ClaudeAdapter(),
  hermes: () => new HermesAdapter(),
  antigravity: () => new AntigravityAdapter(),
  'doubao-work': () => new DoubaoWorkAdapter(),
};

function historyOptions(payload: HistoryReadOptions): HistoryReadOptions {
  const { beforeSeq, fromSeq, limit } = payload;
  const cursor = (value?: number) => value === undefined || Number.isSafeInteger(value) && value >= 0;
  if (!cursor(beforeSeq) || !cursor(fromSeq) || beforeSeq !== undefined && fromSeq !== undefined ||
      limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)) throw new Error('Invalid history page');
  return { beforeSeq, fromSeq, limit };
}

export async function main(options: NodeOptions = {}) {
  const selection = adapterSelection(nodeConfigDirectory(options.configDir));
  if (selection.invalid) {
    const message = selection.source === 'environment' ? 'Unrecognized name in AGENTHUB_ADAPTERS'
      : selection.source === 'file' ? 'Unrecognized or missing adapter names in node-settings.json'
      : 'Adapter settings unavailable; using defaults';
    console.warn(`[node] ${message}`);
  }
  const adapterNames = selection.names;
  const configDirectory = nodeConfigDirectory(options.configDir);
  const cliConfig = adapterNames.includes('doubao-work')
    ? readLocalSettings(configDirectory, nodeSettingsFile).doubaoCli as DoubaoCliConfig | undefined : undefined;
  const doubaoCli = cliConfig && new DoubaoCliAdapter(cliConfig, configDirectory);
  const adapters: Adapter[] = adapterNames.map(name => name === 'doubao-work' && doubaoCli ? doubaoCli : adapterFactories[name]());
  const hasCodex = adapterNames.includes('codex');
  const hasDsh = adapterNames.includes('dsh');
  const hasAntigravity = adapterNames.includes('antigravity');
  const claude = adapters.find((adapter): adapter is ClaudeAdapter => adapter instanceof ClaudeAdapter);
  const hermes = adapters.find((adapter): adapter is HermesAdapter => adapter instanceof HermesAdapter);
  const { config: cfg, hub, directory, paired } = await loadNode(options, adapterNames);
  if (paired || options.pairOnly) console.log(`${paired ? 'Paired' : 'Already paired'}: deviceId=${cfg.deviceId}`);
  if (options.pairOnly) return;
  const codexAdapter = adapters.find((a): a is CodexAdapter => a instanceof CodexAdapter);
  codexAdapter?.loadCreated(directory, cfg.deviceId);
  const peerFile = path.join(directory, 'peers.json');
  const peerVersion = () => fs.statSync(peerFile, { throwIfNoEntry: false })?.mtimeMs;
  let peerStamp: number | undefined;
  try { peerStamp = peerVersion(); } catch { /* Retry on the next poll. */ }
  const inbox = new PeerInbox(loadPeers(directory) ?? []);
  const checkpointFile = path.join(directory, 'history-cursors.json');
  try {
    const checkpoints = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
    if (checkpoints?.deviceId === cfg.deviceId) {
      for (const adapter of adapters) adapter.restoreCheckpoints(checkpoints?.adapters?.[adapter.name]);
    }
  } catch { /* An unavailable checkpoint can be rebuilt from the local files. */ }
  const claudeWriters = claude ? new ClaudeWriters(directory, cfg.deviceId) : undefined;
  const hermesWriters = hermes ? new HermesWriters(directory, cfg.deviceId) : undefined;
  const doubao = doubaoCli ?? (adapterNames.includes('doubao-work') ? new DoubaoWorkWriter(directory) : undefined);
  if (doubao instanceof DoubaoWorkWriter) await doubao.refresh();
  for (const owner of claudeWriters?.entries() ?? []) {
    if (owner.phase === 'pending') claude!.seedGeneration(owner.id, owner.generation);
  }
  let checkpointVersion = adapters.map(a => a.checkpointVersion).join(':');
  let checkpointWarning = false;
  function saveCheckpoints() {
    const current = adapters.map(a => a.checkpointVersion).join(':');
    if (current === checkpointVersion) return;
    const stage = `${checkpointFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(stage, JSON.stringify({ deviceId: cfg.deviceId,
        adapters: Object.fromEntries(adapters.map(a => [a.name, a.checkpoints()])) }), { mode: 0o600 });
      fs.renameSync(stage, checkpointFile);
      checkpointVersion = current;
      checkpointWarning = false;
    } catch {
      if (!checkpointWarning) console.warn('[node] History checkpoint unavailable');
      checkpointWarning = true;
      try { fs.rmSync(stage, { force: true }); } catch { /* Best-effort cleanup. */ }
    }
  }
  let dshHttp: DshHttpClient | undefined;
  let dshApiProxy: DshApiProxyClient | undefined;
  let dshReady = false;
  let dshBridge = false;
  const dshFileVersions = new Map<string, number>();
  let dshFileVersion = 0;
  if (hasDsh) {
    const config = loadDshConfig(directory);
    try {
      if (config.protocol === 'apiproxy') dshApiProxy = new DshApiProxyClient(config.guiUrl);
      else if (config.bridgeUrl || (config.guiUrl && config.token.trim())) {
        dshHttp = new DshHttpClient(config.guiUrl, config.token, config.bridgeUrl);
        dshBridge = !!config.bridgeUrl;
        dshReady = !dshBridge;
      }
    } catch { console.warn('[node] DSH URL 无效，仅同步本机会话'); }
  }
  function dshMeta(meta: SessionMeta, fileMeta: Pick<SessionMeta, 'status' | 'outcome'> = meta): SessionMeta {
    const controls = dshApiProxy?.controls(meta.localId) ?? { send: dshReady, stop: dshReady, model: dshReady };
    const activity = dshApiProxy?.activity(meta.localId);
    const running = activity && (dshFileVersions.get(meta.localId) ?? 0) <= activity.fileVersion ? activity.running : undefined;
    const { status, outcome } = fileMeta;
    if (running === true) return { ...meta, controls, status: status === 'waiting_input' ? status : 'running', outcome: undefined };
    if (running === false && status === 'running') return { ...meta, controls, status: 'idle', outcome };
    return { ...meta, controls, status, outcome };
  }
  function dsh() {
    const client = dshApiProxy ?? dshHttp;
    if (!client) throw new Error('DSH 只读：需要本机连接插件，或 loopback DSH_GUI_URL 和 DSH_LAUNCH_TOKEN');
    return client;
  }
  let cachedCatalog: unknown = null;
  const codexWriters = new CodexWriters(getCodexAppServer, () => codexDesktopPipePath() ? getCodexDesktopClient() : undefined);
  let antigravityBridge: AntigravityBridgeServer | undefined;
  if (hasAntigravity) {
    antigravityBridge = new AntigravityBridgeServer(antigravityBridgeEndpoint(directory), () => {
      if (connected) refreshAntigravityMeta();
    });
    antigravityBridge.start().catch(err => console.warn(`[node] Antigravity bridge IPC unavailable: ${(err as Error).message}`));
  }

  let ws: WebSocket;
  let connected = false;
  const knownSessions = new Map<string, SessionMeta>();
  const desktopActivity = new Map<string, { revision: string; status?: SessionMeta['status']; nextRead: number }>();
  const syncedFiles = new Map<string, FileSession>();
  const lastUpserts = new Map<string, string>();
  const provisional = new Map<string, string>();
  const hermesResync = new Set<string>();
  const hermesExports = new Map<string, HermesExport>();
  const hermesCreations = new Map<string, { cwd: string; result: Promise<NodeHermesCreateResult> }>();
  let hermesRecovering = false;
  let liveWatches = new Set<string>();
  const exportRoot = () => feishuExportRoot(directory, process.env.AGENTHUB_FEISHU_EXPORT_DIR);

  function send(msg: Envelope) {
    if (connected && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function publishInputs(sessionId: string) {
    if (!liveWatches.has(`codex:${sessionId}`)) return;
    send(envelope('session.inputs', { sessionId, agent: 'codex', inputs: codexWriters.prompts.list(sessionId) }));
  }
  codexWriters.prompts.onChange = publishInputs;

  function connect() {
    const url = new URL(`${hub}/ws/node`);
    url.search = new URLSearchParams({ deviceId: cfg.deviceId, token: cfg.token }).toString();
    const socket = new WebSocket(url, { handshakeTimeout: 10_000 });
    let peerIp: string | undefined;
    socket.once('upgrade', response => { peerIp = response.socket.localAddress; });
    const feishu = new FeishuTransfers();
    const pendingHermesExports = new Map<string, HermesExport>();
    const prepareImportExport = async (session: SessionMeta, generation: string, project: string, check: () => void) => {
      const id = session.agent === 'hermes' ? randomUUID() : undefined;
      const directory = await prepareFeishuExportDirectory(await exportRoot(), session.agent, session.localId, id);
      check();
      if (id && directory) pendingHermesExports.set(session.localId, { id, directory, project, generation });
      return directory ? { exportDir: directory, ...(id && { exportId: id }) } : {};
    };
    ws = socket;
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      if (socket.readyState !== WebSocket.OPEN) return;
      alive = false;
      socket.ping();
      send(envelope('device.heartbeat', {}));
    }, 30_000);
    socket.on('pong', () => { alive = true; });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      if (response.statusCode === 401) {
        console.error('[node] Hub rejected device credentials');
        process.exit(1);
      }
      socket.terminate();
    });
    socket.on('open', () => {
      connected = true;
      liveWatches.clear();
      console.log('[node] connected to hub');
      const peers = inbox.bindings();
      ws.send(JSON.stringify(envelope('hello', {
        device: { id: cfg.deviceId, name: cfg.deviceName, platform: os.platform(), adapters: adapterNames },
        history: true, feishuChunks: true,
        ...(peers.length && { peers, peerIp }),
        ...(hermesWriters?.canCreate() && { hermesCreate: true }),
      } satisfies HelloPayload)));
      lastUpserts.clear();
      lastStates.clear();
      sync(true);
      // Start the asynchronous CLI scan after the initial local file scan.
      if (doubaoCli) void doubaoCli.refresh().then(() => sync(false, undefined, doubaoCli.name));
      for (const [key, generation] of provisional) {
        if (!key.startsWith('claude-code:')) updateMeta(knownSessions.get(key)!, generation, true);
      }
    });
    socket.on('message', async raw => {
      let msg: Envelope;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (socket === ws && msg?.type === 'event') {
        if (msg.name === 'peer.ready') return inbox.connect(send, (msg.payload as { peers?: string[] })?.peers);
        if (msg.name === 'peer.result') return inbox.receive(msg.payload as Parameters<PeerInbox['receive']>[0]);
      }
      if (!msg || msg.type !== 'command' || typeof msg.id !== 'string' || !msg.payload || typeof msg.payload !== 'object') return;
      const p = msg.payload as any;
      const reply = (result?: unknown) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(envelope('ack', { for: msg.id, ok: true, result }, 'ack')));
      };
      try {
        if (p.deviceId !== undefined && p.deviceId !== cfg.deviceId) throw new Error('设备不匹配');
        switch (msg.name) {
          case 'session.watch': {
            if (!Array.isArray(p.sessions)) throw new Error('Invalid session watch list');
            const next = new Set<string>();
            for (const item of p.sessions) {
              if (!adapterNames.includes(item?.agent) || typeof item.sessionId !== 'string') throw new Error('Invalid watched session');
              next.add(`${item.agent}:${item.sessionId}`);
            }
            const added = new Set([...next].filter(key => !liveWatches.has(key) && syncedFiles.has(key)));
            for (const key of liveWatches) {
              if (!next.has(key)) {
                liveWatches.delete(key);
                desktopActivity.delete(key);
                if (key.startsWith('codex:')) codexWriters.prompts.clearAsync(key.slice('codex:'.length));
                lastStates.delete(key);
              }
            }
            // Establish the live boundary for newly watched, already persisted sessions.
            // An announced session without a file is intentionally left at sequence zero.
            if (added.size) {
              const hermesBoundaries = new Set([...added].filter(key => key.startsWith('hermes:')));
              sync(false, new Set([...liveWatches, ...added]), undefined, false, hermesBoundaries);
              // A failed scan cannot establish a safe boundary. Baseline on the next readable snapshot instead.
              for (const key of hermesBoundaries) hermesResync.add(key);
            }
            liveWatches = next;
            for (const { agent, sessionId } of p.sessions) {
              if (agent === 'codex' && codexWriters.prompts.list(sessionId).length) publishInputs(sessionId);
            }
            reply(); break;
          }
          case 'session.history': {
            const options = historyOptions(p);
            if (p.agent === 'hermes' && hermes && deferHermesHistory()) {
              // Use the saved checkpoint even during recovery before the first fresh sync.
              reply(hermes.readConfirmedHistory(p.sessionId, options));
              break;
            }
            const session = lookup(p.sessionId, p.agent);
            const key = `${session.agent}:${session.localId}`;
            const adapter = adapters.find(a => a.name === session.agent)!;
            if (adapter === doubaoCli) {
              await doubaoCli.open(session.localId);
              sync(false, new Set([key]), doubaoCli.name);
            }
            const row = syncedFiles.get(key);
            if (adapter === hermes && deferHermesHistory()) reply(hermes.readConfirmedHistory(session.localId, options));
            else if (row) reply(adapter.readHistory(session.localId, row.file, row.generation!, options));
            else {
              const generation = provisional.get(key);
              if (!generation) throw new Error('Session history unavailable');
              reply({ messages: [], generation, throughSeq: 0, hasMore: false } satisfies HistoryPage);
            }
            break;
          }
          case 'session.feishuExport': {
            if (typeof p.sessionId !== 'string' || !isFeishuFileAgent(p.agent)) throw new Error('无效的导出会话');
            const session = lookup(p.sessionId, p.agent);
            const target = session.agent === 'claude-code' || session.agent === 'hermes'
              ? exportTransferTarget(session.localId, session.agent, p.exportId, p.generation) : undefined;
            const ack = envelope('ack', { for: msg.id, ok: true, result: { content: '' } }, 'ack');
            const contentBudget = LEGACY_HUB_MAX_MESSAGE - Buffer.byteLength(JSON.stringify(ack));
            ack.payload.result = await readFeishuExport(await (target?.root() ?? exportRoot()),
              session.agent, session.localId, p.name, contentBudget, p.exportId);
            target?.check(true);
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
            break;
          }
          case 'session.feishuImport': {
            const { session, project, check } = importTransferTarget(p.sessionId, p.agent, p.generation);
            let output: Awaited<ReturnType<typeof prepareImportExport>> | undefined;
            const path = await writeFeishuImport(project, session.agent, session.localId, p, async () => {
              output = await prepareImportExport(session, p.generation, project, check);
              check(true);
              if (socket.readyState !== WebSocket.OPEN) throw new Error('飞书文件传输已结束或不可用');
            });
            reply({ path, ...output });
            break;
          }
          case 'session.feishuImport.open': {
            const { transferId } = await feishu.add(async () => {
              const { session, project, check } = importTransferTarget(p.sessionId, p.agent, p.generation);
              const file = await openFeishuImport(project, session.agent, session.localId, p.name, p.type);
              const prepare = () => prepareImportExport(session, p.generation, project, check);
              return { kind: 'import', file, check, prepare };
            });
            reply({ transferId });
            break;
          }
          case 'session.feishuImport.write': {
            await feishu.run(p.transferId, 'import', async ({ file }) => file.write(p.content));
            reply({});
            break;
          }
          case 'session.feishuImport.finish': {
            const result = await feishu.run(p.transferId, 'import', async ({ file, prepare }) => {
              const path = await file.finish();
              return { path, ...await prepare() };
            }, () => true);
            reply(result);
            break;
          }
          case 'session.feishuExport.open': {
            const { transferId, transfer } = await feishu.add(async () => {
              const { session, check, root } = exportTransferTarget(p.sessionId, p.agent, p.exportId, p.generation);
              const file = await openFeishuExport(await root(), session.agent, session.localId, p.name, p.exportId);
              return { kind: 'export', file, check };
            });
            reply({ transferId, size: transfer.file.size });
            break;
          }
          case 'session.feishuExport.read': {
            const result = await feishu.run(p.transferId, 'export', async ({ file }) => {
              const result = await file.read();
              if (result.done) await file.close();
              return result;
            }, result => result.done);
            reply(result);
            break;
          }
          case 'session.feishuTransfer.abort': {
            await feishu.abort(p.transferId);
            reply({});
            break;
          }
          case 'session.codexHandoffReady': {
            const session = codexHandoffTarget(p.sessionId, p.generation);
            codexWriters.checkHandoff(session.localId);
            reply({ ready: true });
            break;
          }
          case 'session.sendCodexHandoff': {
            const session = codexHandoffTarget(p.sessionId, p.generation);
            if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 100000 ||
                (p.settings !== undefined && (!session.controls?.model ||
                  !codexSettingValue(p.settings?.model) || !codexSettingValue(p.settings?.effort)))) {
              throw new CodexHandoffRejected('原会话的消息或模型设置无效。');
            }
            const settings = p.settings && { model: p.settings.model, effort: p.settings.effort };
            await codexWriters.send(session, p.text, () => {
              if (codexHandoffTarget(p.sessionId, p.generation).cwd !== session.cwd) {
                throw new CodexHandoffRejected('原会话的项目目录已变化。请重新打开会话。');
              }
            }, true, settings, true);
            reply({ delivery: 'accepted' });
            break;
          }
          case 'session.codexModels': {
            if (!hasCodex) throw new Error('此设备没有启用 Codex');
            codexSettingsTarget(p.sessionId, p.generation);
            reply({ models: await codexWriters.models() });
            break;
          }
          case 'session.sendCodexConfigured':
          case 'session.send': {
            const configured = msg.name === 'session.sendCodexConfigured';
            if (configured && (p.agent !== 'codex' || p.source !== 'feishu' || typeof p.generation !== 'string' ||
              !codexSettingValue(p.settings?.model) || !codexSettingValue(p.settings?.effort))) {
              throw new CodexSettingsRejected('模型或推理强度设置无效。消息未发送。');
            }
            if (p.agent === 'hermes') {
              if (!hermesWriters || p.source !== 'feishu' || typeof p.generation !== 'string' ||
                  !p.generation || typeof p.sessionId !== 'string') throw new Error('该 Hermes 会话只读，仅接受当前会话的飞书消息');
              if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('消息不能为空');
              const output = p.exportId === undefined ? undefined : pendingHermesExports.get(p.sessionId);
              if (p.exportId !== undefined && (output?.id !== p.exportId || output?.generation !== p.generation)) {
                throw new Error('会话导出目录已更改');
              }
              if (output) pendingHermesExports.delete(p.sessionId);
              await sendHermes(p.sessionId, p.generation, p.text, output);
              reply({ delivery: 'accepted' });
              break;
            }
            const generation = p.generation;
            if (generation !== undefined &&
                (typeof generation !== 'string' || typeof p.sessionId !== 'string' || !isFeishuFileAgent(p.agent))) {
              throw new Error('无效的附件会话');
            }
            const current = () => configured
              ? codexSettingsTarget(p.sessionId, generation)
              : generation === undefined ? lookup(p.sessionId, p.agent) : feishuImportTarget(p.sessionId, p.agent, generation);
            const session = current();
            if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('消息不能为空');
            const beforeSend = generation === undefined ? undefined : () => {
              if (current().cwd !== session.cwd) {
                throw new Error('会话项目目录已更改');
              }
            };
            if (session.agent === 'dsh') reply(await dsh().prompt(session.localId, p.text, beforeSend));
            else if (session.agent === 'codex') {
              // A known Hub-created rollout may carry a Desktop header.
              // Its configured turns use the normal app-server writer lock.
              const target = configured && codexAdapter?.createdHere(session.localId)
                ? { ...session, originator: 'agenthub' } : session;
              if (configured && ['running', 'waiting_input'].includes(session.status)) {
                throw new CodexSettingsRejected('请等当前 Codex 任务完成后再发送。');
              }
              const settings = configured ? { model: p.settings.model, effort: p.settings.effort } : undefined;
              const delivery = await codexWriters.send(target, p.text, beforeSend, p.source === 'feishu', settings);
              reply({ delivery });
            } else if (session.agent === 'antigravity' && antigravityBridge) {
              await antigravityBridge.send(session, msg.id, p.text, beforeSend);
              reply({ delivery: 'accepted' });
            } else if (session.agent === 'doubao-work' && doubao) {
              const row = syncedFiles.get(`doubao-work:${session.localId}`);
              if (!row) throw new DoubaoDeliveryError('未找到豆包工作原会话，消息未发送。');
              if (doubao instanceof DoubaoCliAdapter) {
                const key = 'doubao-work:' + session.localId;
                await doubao.send(row, p.text, () => sync(false, new Set([key]), doubao.name));
              } else await doubao.send(row, p.text);
              reply({ delivery: 'accepted' });
            } else if (session.agent === 'claude-code' && claudeWriters) {
              const id = session.localId;
              const key = `claude-code:${id}`;
              const only = new Set([key]);
              const target = claudeTarget(id, generation === undefined);
              if (!target) throw new Error('该 Claude Code 会话只读');
              await claudeWriters.send(id, target.transcript, p.text, {
                verify({ owner, startSeq }, failed) {
                  const scanned = sync(false, only, 'claude-code');
                  const row = syncedFiles.get(key);
                  let verified = false;
                  if (!failed && scanned && row && claudeWriters.original(owner, row)) {
                    try {
                      verified = claude!.readHistory(id, row.file, owner.generation, { fromSeq: startSeq - 1, limit: 500 })
                        .messages.some(message => message.role === 'assistant');
                    } catch { /* The terminal result remains unverifiable. */ }
                  }
                  const outcome = failed ? 'failure' : verified ? 'success' : 'unverifiable';
                  if (liveWatches.has(key)) send(envelope('session.claudeFinished', {
                    sessionId: id, agent: 'claude-code', generation: owner.generation, outcome, startSeq,
                    seq: Math.max(startSeq, row?.generation === owner.generation ? row.lastSeq : 0),
                  }));
                  return outcome;
                },
                settled() {
                  if (!syncedFiles.has(key)) claude!.unseedGeneration(id);
                  refreshClaudeMeta(id);
                },
              });
              refreshClaudeMeta(id);
              reply({ delivery: 'accepted' });
            } else throw new Error('此 Agent 仅支持只读会话');
            break;
          }
          case 'session.create': {
            if (p.agent === 'hermes' && p.source === 'feishu') {
              if (p.deviceId !== cfg.deviceId || p.prompt !== undefined ||
                  typeof p.cwd !== 'string' || !path.isAbsolute(p.cwd) || typeof p.localId !== 'string' ||
                  p.localId.length !== 22 || !/^[0-9]{8}_[0-9]{6}_[a-f0-9]{6}$/.test(p.localId)) throw new Error('无效的 Hermes 创建请求');
              reply(await createHermes(p));
              break;
            }
            if (!['codex', 'dsh', 'claude-code'].includes(p.agent) || !adapterNames.includes(p.agent)
                || (p.agent === 'claude-code' && !claudeWriters?.available())) throw new Error('此 Agent 不支持新建会话');
            if (typeof p.cwd !== 'string' || !p.cwd.trim()) throw new Error('无效的创建参数');
            if (p.agent === 'claude-code') {
              if (p.prompt !== undefined) throw new Error('请新建 Claude 会话后再发送消息');
              const owner = claudeWriters!.create(p.cwd);
              claude!.seedGeneration(owner.id, owner.generation);
              announceClaude(owner, true);
              reply({ localId: owner.id, agent: p.agent, cwd: owner.cwd });
              break;
            }
            const createdVia = p.agent === 'codex' ? (p.group ?? 'codex-cli') : undefined;
            const announce = ({ id: localId, cwd }: { id: string; cwd: string }) => {
              if (p.agent === 'codex') codexAdapter?.rememberCreated(cfg.deviceId, localId);
              const key = `${p.agent}:${localId}`;
              const existing = p.agent === 'dsh' && dshApiProxy ? knownSessions.get(key) : undefined;
              if (existing) {
                const row = syncedFiles.get(key);
                const generation = row?.generation ?? provisional.get(key);
                if (generation) {
                  updateMeta(dshMeta(existing, row ?? { status: 'idle' }), generation, false);
                  return;
                }
              }
              const now = Date.now();
              const session: SessionMeta = { id: `${cfg.deviceId}:${localId}`, deviceId: cfg.deviceId, localId, agent: p.agent,
                title: '', cwd, createdVia, originator: p.agent === 'codex' ? 'agenthub' : undefined,
                status: 'idle', createdAt: now, updatedAt: now, lastSeq: 0 };
              const generation = randomUUID();
              provisional.set(key, generation);
              adapters.find(a => a.name === p.agent)!.seedGeneration(localId, generation);
              updateMeta(p.agent === 'dsh' ? dshMeta(session) : session, generation, true);
            };
            if (p.agent === 'dsh') {
              const { sessionId: localId } = await dsh().createSession(p.cwd, p.agentPreset);
              announce({ id: localId, cwd: p.cwd });
              reply({ localId, agent: p.agent, cwd: p.cwd, createdVia });
            } else {
              const { id: localId, cwd } = await codexWriters.create(p.cwd, typeof p.prompt === 'string' ? p.prompt : undefined,
                announce, p.source === 'feishu');
              reply({ localId, agent: p.agent, cwd, createdVia });
            }
            break;
          }
          case 'session.answer': {
            const session = lookup(p.sessionId, p.agent);
            if (session.agent !== 'codex') throw new Error('此 Agent 不支持卡片答复');
            // An answer or a new turn in Desktop can arrive between two file polls.
            if (codexWriters.prompts.isAsync(p.inputId)) sync(false, new Set([`codex:${session.localId}`]), 'codex');
            await codexWriters.prompts.answer(session.localId, p.inputId, p.answers);
            reply();
            break;
          }
          case 'session.cancel': {
            const session = lookup(p.sessionId, p.agent);
            if (session.agent === 'dsh') await dsh().cancel(session.localId);
            else if (session.agent === 'codex') await codexWriters.cancel(session);
            else throw new Error('此 Agent 仅支持只读会话');
            reply(); break;
          }
          case 'session.selectModel': {
            if (lookup(p.sessionId, p.agent).agent !== 'dsh') throw new Error('此 Agent 不支持独立切换模型');
            await dsh().selectModel(p.sessionId, p.provider, p.model, p.reasoningEffort);
            reply(); break;
          }
          case 'session.modelCatalog': {
            if (p.agent !== 'dsh') throw new Error('未提供该 Agent 的模型目录');
            if (!cachedCatalog) {
              cachedCatalog = await dsh().modelCatalog();
              setTimeout(() => { cachedCatalog = null; }, 5 * 60_000);
            }
            reply({ catalog: cachedCatalog }); break;
          }
          case 'session.stateQuery': {
            const session = lookup(p.sessionId, p.agent);
            if (session.agent !== 'dsh') throw new Error('不支持该 Agent 实时状态查询');
            const state = dshApiProxy
              ? await dshApiProxy.getState(session.localId, session.status === 'running' || session.status === 'waiting_input')
              : await dsh().getState(session.localId);
            reply({ state }); break;
          }
          default: throw new Error('未知命令');
        }
      } catch (err) {
        console.error('[node] command failed');
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(envelope('error', {
          for: msg.id, error: (err as Error).message, ...(err instanceof OrcaWriterBusyError && { code: OrcaWriterBusyError.code }),
          ...(err instanceof CodexSettingsRejected && { code: CodexSettingsRejected.code }),
          ...(err instanceof CodexHandoffRejected && { code: CodexHandoffRejected.code }),
          ...(err instanceof DoubaoDeliveryError && { code: DoubaoDeliveryError.code }),
        }, 'error')));
      }
    });
    socket.on('close', code => {
      clearInterval(heartbeat);
      inbox.disconnect();
      const cleaned = feishu.close();
      connected = false;
      for (const key of liveWatches) {
        if (key.startsWith('codex:')) codexWriters.prompts.clearAsync(key.slice('codex:'.length));
      }
      liveWatches.clear();
      desktopActivity.clear();
      if (code === 4001 || code === 4002) {
        console.error('[node] Hub rejected credentials or another Node took this device ID');
        void cleaned.finally(() => process.exit(1));
        return;
      }
      console.log('[node] disconnected, retry in 5s');
      setTimeout(connect, 5000);
    });
    socket.on('error', () => console.error('[node] Hub connection failed'));
  }

  function lookup(localId: string, agent?: string) {
    const matches = (agent === undefined ? adapterNames : [agent]).map(name => knownSessions.get(`${name}:${localId}`)).filter(Boolean);
    if (matches.length !== 1) throw new Error('未知会话或 Agent 不匹配');
    return matches[0]!;
  }

  function resolveClaude(id: string, transcript?: FileSession, checks?: ClaudeProjectChecks) {
    if (transcript && claude!.isAmbiguous(id)) return undefined;
    return claudeWriters!.resolve(id, transcript, checks);
  }

  function claudeTarget(id: string, refresh: boolean) {
    const key = `claude-code:${id}`;
    const selected = knownSessions.get(key);
    const generation = syncedFiles.get(key)?.generation ?? provisional.get(key);
    if (!selected || !generation || (refresh && !sync(false, new Set([key]), 'claude-code', true))) return undefined;
    const transcript = syncedFiles.get(key);
    const owner = resolveClaude(id, transcript);
    const session = knownSessions.get(key);
    if (!owner || owner.generation !== generation || session?.cwd !== selected.cwd) return undefined;
    if (refresh && transcript) {
      try { claude!.verify(id, transcript.file, transcript.revision); }
      catch { return undefined; }
    }
    return { owner, transcript };
  }

  function codexHandoffTarget(id: string, generation: string) {
    const session = knownSessions.get(`codex:${id}`);
    const current = syncedFiles.get(`codex:${id}`)?.generation;
    if (!session?.controls?.codexHandoff || !generation || current !== generation || !codexCliAvailable() || process.env.CODEX_USE_DAEMON === '1') {
      throw new CodexHandoffRejected('设备未确认可以交接此会话。请重新打开会话。');
    }
    return session;
  }

  function codexSettingsTarget(id: string, generation: string) {
    const session = lookup(id, 'codex');
    const key = `codex:${id}`;
    if (!generation || (session.originator === 'codex_work_desktop' && !codexWriters.workEnabled) || !codexCliAvailable() ||
        (session.originator === 'Codex Desktop' && !codexAdapter?.createdHere(id)) ||
        generation !== (syncedFiles.get(key)?.generation ?? provisional.get(key))) {
      throw new CodexSettingsRejected('此会话暂不支持通过飞书设置模型或推理强度。');
    }
    return session;
  }

  function feishuImportTarget(id: string, agent: string, generation: string, refresh = true) {
    lookup(id, agent);
    const key = `${agent}:${id}`;
    if (agent === 'claude-code') {
      const target = claudeTarget(id, refresh);
      if (!target || !claudeWriters!.canSend(target.owner, target.transcript)) throw new Error('该会话不支持接收飞书附件');
    } else if (refresh && !sync(false, new Set([key]), agent, true)) throw new Error('会话状态不可用');
    const session = lookup(id, agent);
    const row = syncedFiles.get(key);
    const pendingGeneration = provisional.get(key);
    if (generation !== (row?.generation ?? pendingGeneration)) throw new Error('会话代际已更改');
    if (!(session.controls?.send ?? (pendingGeneration !== undefined))) throw new Error('该会话不支持接收飞书附件');
    return session;
  }

  function importTransferTarget(id: unknown, agent: unknown, generation: unknown) {
    if (typeof id !== 'string' || !isFeishuFileAgent(agent) || typeof generation !== 'string') throw new Error('无效的附件会话');
    if (agent === 'hermes') {
      const { session, target } = hermesTarget(id, generation, true);
      return { session, project: target.directory, check(refresh = false) {
        const current = hermesTarget(id, generation, refresh).target;
        if (current.cwd !== target.cwd || current.directory !== target.directory) throw new Error('会话项目目录已更改');
      } };
    }
    const session = feishuImportTarget(id, agent, generation);
    return { session, project: session.cwd, check(refresh = false) {
      if (feishuImportTarget(id, agent, generation, refresh).cwd !== session.cwd) throw new Error('会话项目目录已更改');
    } };
  }

  function exportTransferTarget(id: unknown, agent: unknown, exportId?: unknown, generation?: unknown) {
    if (typeof id !== 'string' || !isFeishuFileAgent(agent)) throw new Error('无效的导出会话');
    if (agent === 'hermes') {
      const exported = hermesExports.get(id);
      if (!exported || exportId !== exported.id || generation !== exported.generation) throw new Error('会话没有已确认的导出文件');
      const snapshot = (refresh: boolean) => {
        const { session, target } = hermesTarget(id, exported.generation, refresh);
        if (hermesExports.get(id) !== exported || target.directory !== exported.project) throw new Error('会话导出目录已更改');
        return session;
      };
      return { session: snapshot(true), check(refresh = false) { snapshot(refresh); },
        async root() {
          const configured = await exportRoot();
          const root = configured && await realFeishuDirectory(configured);
          if (!root || path.join(root, agent, id, exported.id) !== exported.directory) throw new Error('会话导出目录已更改');
          return root;
        } };
    }
    const key = `${agent}:${id}`;
    const snapshot = (refresh: boolean) => {
      lookup(id, agent);
      if (agent === 'claude-code') {
        if (!claudeTarget(id, refresh)) throw new Error('该会话不支持文件导出');
      } else if (refresh && !sync(false, new Set([key]), agent, true)) throw new Error('会话状态不可用');
      const generation = syncedFiles.get(key)?.generation ?? provisional.get(key);
      if (!generation) throw new Error('会话状态不可用');
      return { session: lookup(id, agent), generation };
    };
    const { session, generation: initialGeneration } = snapshot(true);
    return { session, root: exportRoot, check(refresh = false) {
      const current = snapshot(refresh);
      if (current.generation !== initialGeneration || current.session.cwd !== session.cwd) throw new Error('会话代际已更改');
    } };
  }

  function updateMeta(meta: SessionMeta, generation: string, baseline: boolean) {
    const key = `${meta.agent}:${meta.localId}`;
    meta.createdVia ??= knownSessions.get(key)?.createdVia;
    knownSessions.set(key, meta);
    const serialized = JSON.stringify({ session: meta, generation });
    if (!baseline && lastUpserts.get(key) === serialized) return;
    lastUpserts.set(key, serialized);
    send(envelope('session.upsert', { session: meta, generation, baseline }));
  }

  function claudeMeta(meta: SessionMeta, row?: FileSession, checks = claudeWriters!.projectChecks()): SessionMeta {
    const owners = claudeWriters!;
    const registered = owners.get(meta.localId);
    const owner = resolveClaude(meta.localId, row, checks);
    const running = !!registered && owners.running(registered.id) && (!row || row.generation === registered.generation);
    const managed = owner ?? (!row || running ? registered : undefined);
    const cwd = managed && !managed.external ? managed.cwd : meta.cwd;
    const controls = { send: running || (!!owner && owners.canSend(owner, row, checks)), stop: false, model: false,
      ...(owners.canCreate(cwd, checks) ? { create: true } : {}) };
    if (!managed) return { ...meta, controls };
    const finished = owners.result(managed.id);
    const uncertain = managed.inFlight || (managed.phase === 'started' && !row && finished?.outcome !== 'failure');
    const outcome = running ? undefined : uncertain ? 'unverifiable' : finished?.outcome;
    return { ...meta, ...(!managed.external && { originator: 'agenthub', createdAt: managed.createdAt }), cwd, controls,
      updatedAt: Math.max(meta.updatedAt, finished?.time ?? managed.createdAt),
      status: running ? 'running' : !outcome || outcome === 'success' ? 'idle' : 'error', outcome };
  }

  function announceClaude(owner: ClaudeOwnership, baseline: boolean, checks?: ClaudeProjectChecks) {
    const key = `claude-code:${owner.id}`;
    const previous = knownSessions.get(key);
    const session: SessionMeta = { id: `${cfg.deviceId}:${owner.id}`, deviceId: cfg.deviceId, localId: owner.id,
      agent: 'claude-code', title: previous?.title ?? '', cwd: owner.cwd, status: 'idle',
      createdAt: owner.createdAt, updatedAt: owner.createdAt, lastSeq: previous?.lastSeq ?? 0 };
    provisional.set(key, owner.generation);
    updateMeta(claudeMeta(session, undefined, checks), owner.generation, baseline);
  }

  function refreshClaudeMeta(id: string) {
    const row = syncedFiles.get(`claude-code:${id}`);
    const meta = knownSessions.get(`claude-code:${id}`);
    if (row?.generation && meta) updateMeta(claudeMeta(meta, row), row.generation, false);
    else {
      const owner = claudeWriters!.get(id);
      if (owner) announceClaude(owner, false);
    }
  }

  function hermesMeta(meta: SessionMeta, row: FileSession, available = hermesWriters!.available(),
    directory?: (cwd: string) => string | undefined): SessionMeta {
    const writers = hermesWriters!;
    const generation = row.generation!;
    const running = writers.running(row.localId)?.generation === generation;
    const interrupted = writers.interrupted(row.localId, generation);
    const result = writers.result(row.localId, generation);
    const outcome = running ? undefined : interrupted ? 'unverifiable' : result?.outcome;
    const canResume = running || available && !writers.recovering(row.localId) && !!hermes!.sendTarget(row, directory);
    return { ...meta, controls: { send: canResume, stop: false, model: false },
      status: running ? 'running' : outcome && outcome !== 'success' ? 'error' : 'idle',
      outcome, updatedAt: Math.max(meta.updatedAt, result?.time ?? 0) };
  }

  async function createHermes({ cwd, localId }: NodeHermesCreatePayload) {
    const pending = hermesCreations.get(localId);
    if (pending) {
      if (pending.cwd !== cwd) throw new Error('Hermes session ID is already in use');
      return pending.result;
    }
    const writer = hermesWriters;
    if (!hermes || !writer?.canCreate()) throw new Error('Hermes session creation is unavailable');
    if (writer.running(localId) || writer.recovering(localId)) throw new Error('Hermes session ID is already in use');
    const key = `hermes:${localId}`;
    const list = () => hermes.list(id => liveWatches.has(`hermes:${id}`), true);
    const result = (async (): Promise<NodeHermesCreateResult> => {
      let project: HermesTarget | undefined;
      try {
        for (const row of list()) {
          if (row.cwd !== cwd || writer.recovering(row.localId)) continue;
          project = hermes.sendTarget(row);
          if (project) break;
        }
      } catch { throw new Error('Hermes project state is unavailable'); }
      if (!project) throw new Error('Hermes project does not have a writable CLI session');
      await writer.create(localId, project);

      try {
        const row = list().find(session => session.localId === localId);
        const target = row && hermes.sendTarget(row);
        if (!row || !target || target.cwd !== cwd || target.directory !== project.directory) throw new Error();
        const { generation } = target;
        // Baseline just this proven-empty row, even while unrelated CLI receipts are pending.
        hermes.establishCreated(target, row, writer.createOwner());
        const { file, revision, generation: _generation, ...meta } = row;
        const selected = hermesMeta(meta, row);
        if (!selected.controls?.send) throw new Error();
        hermesResync.delete(key);
        syncedFiles.set(key, row);
        saveCheckpoints();
        updateMeta(selected, generation, true);
        return { localId, agent: 'hermes', cwd, generation };
      } catch { throw new Error('Hermes could not verify the new empty session'); }
    })();
    hermesCreations.set(localId, { cwd, result });
    try { return await result; }
    finally { hermesCreations.delete(localId); }
  }

  function hermesTarget(id: string, generation: string, refresh: boolean) {
    const writers = hermesWriters;
    const key = `hermes:${id}`;
    const session = lookup(id, 'hermes');
    if (!writers?.available()) throw new Error('该 Hermes 会话只读，请用 /recent 查看');
    if (writers.running(id) || writers.recovering(id)) throw new Error('Hermes is already running in this session');
    if (syncedFiles.get(key)?.generation !== generation) throw new Error('会话代际已更改');
    if (refresh && !sync(false, new Set([key]), 'hermes', true)) throw new Error('会话状态不可用');
    const row = syncedFiles.get(key);
    const target = row && hermes!.sendTarget(row);
    if (!row || !target || target.generation !== generation || target.cwd !== session.cwd) throw new Error('该 Hermes 会话只读，请用 /recent 查看');
    if (refresh) hermes!.verifySendTarget(target, row);
    return { session, target, row };
  }

  async function sendHermes(id: string, generation: string, text: string, output?: HermesExport) {
    const key = `hermes:${id}`;
    const { target, row } = hermesTarget(id, generation, true);
    if (output && output.project !== target.directory) throw new Error('会话项目目录已更改');
    hermesExports.delete(id);
    await hermesWriters!.send(target, text, () => hermes!.verifySendTarget(target, row), {
      verify(attempt, receipt) {
        return completeHermes(attempt, receipt, text, output);
      },
      settled() {
        if (!sync(false, undefined, 'hermes', true)) {
          const current = knownSessions.get(key);
          const snapshot = syncedFiles.get(key);
          if (current && snapshot?.generation) updateMeta(hermesMeta(current, snapshot), snapshot.generation, false);
        }
      },
    });
    updateMeta(hermesMeta(lookup(id, 'hermes'), row), generation, false);
  }

  function baselineHermes() {
    for (const key of syncedFiles.keys()) if (key.startsWith('hermes:')) hermesResync.add(key);
  }

  function deferHermesHistory() {
    return hermesWriters!.anyRunning() || hermesRecovering || hermesWriters!.anyRecovering();
  }

  function completeHermes(target: HermesTarget, receipt: HermesReceipt, text: string, output?: HermesExport) {
    const { id, generation } = target;
    const key = `hermes:${id}`;
    const reported = receipt.overlapping || hermesWriters!.anyRecovering() || hermesRecovering
      ? 'unverifiable' : receipt.outcome;
    let outcome: typeof reported = reported === 'success' ? 'unverifiable' : reported;
    let { startSeq } = target;
    let seq = startSeq;
    if (receipt.unknownDestination) {
      baselineHermes();
      hermesExports.clear();
    }
    for (const alternate of receipt.alternates) {
      const key = `hermes:${alternate}`;
      if (syncedFiles.has(key)) hermesResync.add(key);
      hermesExports.delete(alternate);
    }
    try {
      const row = hermes!.list(localId => liveWatches.has(`hermes:${localId}`), hermesWriters!.available())
        .find(session => session.localId === id);
      if (row && row.generation === generation) {
        seq = Math.max(seq, row.lastSeq);
        const turn = reported === 'success' ? hermes!.verifyTurn(target, row, text) : undefined;
        if (turn) {
          const messages = hermes!.takeVerifiedTurn(id, row.file, row.revision, turn);
          if (messages.length && !hermesResync.has(key)) send(envelope('session.append', {
            sessionId: id, agent: 'hermes', messages, generation, replace: false, lastSeq: row.lastSeq,
          }));
          ({ startSeq, seq } = turn);
          outcome = 'success';
        }
      }
    } catch { /* Preserve the terminal status; discard unverifiable deltas on the next successful scan. */ }
    if (outcome !== 'success') hermesResync.add(key);
    const exported = outcome === 'success' && !hermesResync.has(key) && output && liveWatches.has(key) ? output : undefined;
    if (exported) hermesExports.set(id, exported);
    if (liveWatches.has(key)) send(envelope('session.hermesFinished', {
      sessionId: id, agent: 'hermes', generation, outcome, startSeq, seq,
      ...(exported && { exportId: exported.id }),
    }));
    return outcome;
  }

  function refreshDshMeta() {
    for (const [key, meta] of knownSessions) {
      if (meta.agent !== 'dsh') continue;
      const row = syncedFiles.get(key);
      const generation = row?.generation ?? provisional.get(key);
      if (generation) updateMeta(dshMeta(meta, row ?? { status: 'idle' }), generation, false);
    }
  }

  function antigravityControls(localId: string) {
    const parsed = parseAntigravityLocalId(localId);
    return { send: parsed?.source === 'app' && Boolean(antigravityBridge?.connected), stop: false, model: false };
  }

  function refreshAntigravityMeta() {
    for (const [key, meta] of knownSessions) {
      if (meta.agent !== 'antigravity') continue;
      const row = syncedFiles.get(key);
      const generation = row?.generation ?? provisional.get(key);
      if (generation) updateMeta({ ...meta, controls: antigravityControls(meta.localId) }, generation, false);
    }
  }

  // Desktop can take over a Hub-created rollout without changing its originator.
  // Sample only watched, quiet turns. A later file revision supersedes the sample.
  function observeDesktop(key: string, s: FileSession, pipe: string) {
    if (!s.revision || !liveWatches.has(key) || s.outcome || s.status === 'waiting_input') {
      desktopActivity.delete(key);
      return;
    }
    const previous = desktopActivity.get(key);
    const sample = previous?.revision === s.revision ? previous : { revision: s.revision, nextRead: 0, status: undefined };
    if (sample.status === 'running' || sample.status === 'waiting_input') s.status = sample.status;
    if (sample.nextRead > Date.now()) return;
    sample.nextRead = Infinity;
    desktopActivity.set(key, sample);
    void getCodexDesktopClient(pipe).threadStatus(s.localId).then(status => {
      sample.status = status;
      sample.nextRead = Date.now() + (status === 'running' || status === 'waiting_input' ? 3000 : 30_000);
    });
  }

  function sync(full = false, only?: Set<string>, adapterName?: string, strictSnapshot = false, hermesBoundaries?: Set<string>) {
    let available = true;
    const desktop = hasCodex && codexDesktopPipePath();
    const cli = hasCodex && codexCliAvailable();
    for (const adapter of adapters) {
      if (adapterName && adapter.name !== adapterName) continue;
      let sessions: FileSession[];
      const hermesAvailable = adapter === hermes && hermesWriters!.available();
      let deferHermes = false;
      if (adapter === hermes) {
        const recovering = hermesWriters!.anyRecovering();
        // Sample the orphan before reading SQLite so its last write is included in the new baseline.
        if (hermesRecovering && !recovering) baselineHermes();
        hermesRecovering = recovering;
        deferHermes = hermesWriters!.anyRunning() || recovering;
      }
      const collect = (localId: string) => !full && liveWatches.has(`${adapter.name}:${localId}`);
      try { sessions = adapter === hermes ? hermes.list(collect, hermesAvailable) : adapter.list(collect); }
      catch { available = false; console.warn(`[node] ${adapter.name} scan unavailable`); continue; }
      if (full) console.log(`[node] full sync: ${sessions.length} ${adapter.name} sessions`);
      const claudeChecks = adapter === claude ? claudeWriters!.projectChecks() : undefined;
      const present = new Set(sessions.map(s => s.localId));
      for (const key of syncedFiles.keys()) {
        if (!key.startsWith(`${adapter.name}:`)) continue;
        const id = key.slice(adapter.name.length + 1);
        if (present.has(id)) continue;
        if (deferHermes) continue;
        if (adapterName && only && !only.has(key)) continue;
        syncedFiles.delete(key);
        desktopActivity.delete(key);
        if (adapter instanceof CodexAdapter) codexWriters.prompts.clearAsync(id);
        if (adapter === hermes) hermesResync.delete(key);
        if (dshApiProxy && adapter.name === 'dsh') dshFileVersions.delete(id);
        if (adapter !== claude || !claudeWriters!.get(id)) {
          knownSessions.delete(key);
          lastUpserts.delete(key);
        }
      }
      const hermesDirectories = hermesAvailable ? hermes!.projectDirectories() : undefined;
      for (const s of sessions) {
        const key = `${adapter.name}:${s.localId}`;
        if (only && !only.has(key)) continue;
        const prev = syncedFiles.get(key);
        if (deferHermes) {
          const cached = knownSessions.get(key);
          if (full && cached && prev?.generation) updateMeta(cached, prev.generation, true);
          // Don't turn a new watch boundary into confirmed history before the CLI receipt.
          if (hermesBoundaries?.has(key)) {
            hermes!.deferWatchBoundary(s.localId, s.file, s.revision);
            hermesBoundaries.delete(key);
          }
          continue;
        }
        if (s.agent === 'codex') {
          if (codexWriters.prompts.list(s.localId).some(input => input.blocking)) s.status = 'waiting_input';
          const active = codexWriters.canCancel(s.localId);
          const work = s.originator === 'codex_work_desktop';
          if (work && !codexWriters.workEnabled) {
            s.controls = { send: false, stop: false, model: false };
          } else s.controls = s.originator === 'Codex Desktop'
            ? { send: !!desktop || (cli && useMacDesktopQueue()), stop: false, model: cli && !!codexAdapter?.createdHere(s.localId),
              codexHandoff: cli && process.env.CODEX_USE_DAEMON !== '1' }
            : { send: cli, stop: active, model: cli,
              ...((work || s.originator === 'agenthub') && { codexHandoff: cli && process.env.CODEX_USE_DAEMON !== '1' }) };
          // The rollout can be quiet for minutes while our app-server still owns a live turn.
          if (active && s.status === 'idle' && !s.outcome) s.status = 'running';
          if (desktop && !active && prev?.revision === s.revision) observeDesktop(key, s, desktop);
          else desktopActivity.delete(key);
          if (!s.controls.send) codexWriters.prompts.clearAsync(s.localId);
        } else if (s.agent === 'antigravity') {
          s.controls = antigravityControls(s.localId);
        } else if (s.agent === 'doubao-work') {
          s.controls = { send: !!doubao?.available, stop: false, model: false };
        } else if (s.agent !== 'dsh') s.controls = { send: false, stop: false, model: false };
        const { file, files, revision, historyRevision, segments, generation, ...meta } = s;
        if (!generation) continue;
        const previousGeneration = prev?.generation ?? provisional.get(key);
        const unattributed = adapter === hermes && hermesWriters!.unattributed(s.localId);
        const baseline = full || previousGeneration !== generation ||
          (adapter === doubaoCli && prev?.revision === 'index' && revision !== 'index') ||
          hermesResync.has(key) || hermesBoundaries?.has(key) ||
          unattributed && revision !== prev?.revision;
        try {
          if (baseline || !liveWatches.has(key)) {
            if (adapter instanceof CodexAdapter && baseline) codexWriters.prompts.clearAsync(s.localId);
            adapter.discard(s.localId, file, revision);
            hermesResync.delete(key);
            hermesBoundaries?.delete(key);
          }
          else if (revision !== prev?.revision || (!prev && provisional.has(key))) {
            const messages = adapter.readNew(s.localId, file, revision).map(publicMessage).filter(m => m !== null);
            const results = adapter.takeResults(file);
            if (adapter instanceof CodexAdapter) {
              const inputs = adapter.takeInputs(file);
              if (s.controls?.send) codexWriters.prompts.project(s.localId, inputs,
                async text => { await codexWriters.send(lookup(s.localId, 'codex'), text, undefined, true); });
            }
            if (messages.length || results.length) send(envelope('session.append', {
              sessionId: s.localId, agent: s.agent, messages, generation, replace: false, lastSeq: s.lastSeq,
              ...(results.length ? { results } : {}),
            }));
          }
          // An API read already in flight cannot override a newer file snapshot.
          if (dshApiProxy && s.agent === 'dsh' && (revision !== prev?.revision || generation !== prev?.generation)) {
            dshFileVersions.set(s.localId, ++dshFileVersion);
          }
          let selected = meta;
          if (claudeChecks) selected = claudeMeta(meta, s, claudeChecks);
          else if (s.agent === 'dsh') selected = dshMeta(meta);
          else if (adapter === hermes) selected = hermesMeta(meta, s, hermesAvailable, hermesDirectories);
          updateMeta(selected, generation, baseline);
          syncedFiles.set(key, s);
          provisional.delete(key);
        } catch {
          if (strictSnapshot) available = false;
          console.warn(`[node] ${adapter.name} session snapshot unavailable`);
        }
      }
      if (adapter === claude) {
        for (const owner of claudeWriters!.entries()) {
          if (!present.has(owner.id) && (!only || only.has(`claude-code:${owner.id}`)))
            announceClaude(owner, full && owner.phase === 'pending', claudeChecks);
        }
      }
    }
    saveCheckpoints();
    return available;
  }
  setInterval(() => {
    if (!connected) return;
    if (doubaoCli) void doubaoCli.refresh(id => liveWatches.has('doubao-work:' + id));
    else void doubao?.refresh();
    sync();
    try {
      const current = peerVersion();
      if (current === peerStamp) return;
      const profiles = loadPeers(directory);
      if (!profiles) return;
      inbox.update(profiles);
      send(envelope('peer.bindings', { peers: inbox.bindings() }));
      peerStamp = current;
    } catch { /* An unavailable settings file must not interrupt personal sessions. */ }
  }, POLL_INTERVAL);

  /** DSH HTTP 请求串行队列，避免并发导致 DSH 连接池耗尽 */
  let dshQueue: Promise<unknown> = Promise.resolve();
  function dshSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = dshQueue.then(fn, fn);
    dshQueue = next.catch(() => {});
    return next;
  }

  /** 定期上报 DSH 活跃会话的实时状态（running / pendingInput） */
  const lastStates = new Map<string, string>();
  setInterval(async () => {
    if (!connected || !dshReady || !dshHttp) return;
    const socket = ws;
    const recent = [...knownSessions.values()].filter(s => s.agent === 'dsh' && liveWatches.has(`${s.agent}:${s.localId}`)
      && Date.now() - s.updatedAt < 5 * 60_000);
    for (const s of recent) {
      try {
        const state = await dshSerial(() => dshHttp!.getState(s.localId));
        const watchKey = `${s.agent}:${s.localId}`;
        const key = JSON.stringify(state);
        if (connected && ws === socket && liveWatches.has(watchKey) && lastStates.get(watchKey) !== key) {
          lastStates.set(watchKey, key);
          send(envelope('session.liveState', { sessionId: s.localId, agent: s.agent, state }));
        }
      } catch { /* 会话可能已关闭 */ }
    }
  }, 10_000);

  if (dshBridge && dshHttp) {
    const client = dshHttp;
    let checking = false;
    const checkReadiness = async () => {
      if (checking) return;
      checking = true;
      let ready = false;
      try {
        await client.modelCatalog(true);
        ready = true;
      } catch { /* DSH can be offline independently of AgentHub Node. */ }
      finally { checking = false; }
      if (dshReady === ready) return;
      dshReady = ready;
      cachedCatalog = null;
      if (!ready) lastStates.clear();
      refreshDshMeta();
    };
    void checkReadiness();
    setInterval(checkReadiness, 10_000);
  }
  if (dshApiProxy) {
    const client = dshApiProxy;
    let checking = false;
    let available = client.available;
    const publish = () => {
      if (available !== client.available) cachedCatalog = null;
      available = client.available;
      refreshDshMeta();
    };
    const checkReadiness = async () => {
      if (checking) return;
      checking = true;
      try { await client.refresh(dshFileVersion, publish); }
      finally { checking = false; }
    };
    void checkReadiness();
    setInterval(checkReadiness, 10_000);
  }
  connect();
}

if (import.meta.main) {
  main({ code: process.argv[2] }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
