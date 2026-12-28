// Hub 核心：维护 node/client 连接，路由消息
import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { HubDB, publicMessage } from './db.ts';
import { allowedHost } from './http.ts';
import { cachedHistory, recentLimit, recentTurns, validHistoryOptions, type HubHistoryPage } from './history.ts';
import { envelope, CodexHandoffRejected, CodexSettingsRejected, codexSettingValue, type CodexModel, type CodexTurnSettings, DoubaoDeliveryError, OrcaWriterBusyError, type Envelope, type HistoryPage, type HistoryReadOptions, type LiveState, type SessionAppendPayload,
  type NodeClaudeFinishedPayload, type NodeHermesFinishedPayload, type SessionMessage, type SessionMeta, type SessionStatus,
  type SessionTurnResult, type PeerBinding, type SessionInput } from '../../shared/types.ts';
import { exportBasename, FEISHU_CHUNK_BYTES } from '../../shared/feishu-export.ts';
import { isFeishuTextSession, isHistoryOnlyAgent, isKnownAgent, isReadOnlySession,
  isSendableHermesSession, isWritableAgent } from './session-capabilities.ts';

export type SessionChange = { id: string; cause: 'update' | 'replacement'; state?: LiveState;
  inputs?: SessionInput[];
  prompts?: SessionMessage[]; progress?: SessionMessage[]; results?: SessionTurnResult[]; rewritten?: boolean;
  generationChanged?: boolean; syntheticResult?: SessionTurnResult & { agent: 'claude-code' | 'hermes' } };

export class FeishuLegacyFrameError extends Error {
  constructor() {
    super('附件无法通过旧版设备连接传输，未向会话发送消息。请升级设备的 AgentHub Node 后重试。');
  }
}

// The command failed before reaching the socket. A lost or negative ACK is not equivalent.
export class NodeCommandNotDispatchedError extends Error {}

interface LiveCursor {
  generation: string;
  throughSeq: number;
  inputs?: SessionInput[];
  lastClaudeFinish?: string;
  hermesFinishes?: Set<string>;
  hermesExportId?: string;
}
interface HermesCreateReceipt { cwd: string; generation?: string; }
type Mailbox = (request: any, signal?: AbortSignal) => any;
interface PeerRoute {
  binding: PeerBinding;
  mailbox: Mailbox;
  ip?: string;
  attached?: boolean;
  unavailable?: boolean;
}
interface NodeConn {
  ws: WebSocket;
  remoteAddress?: string;
  peerIp?: string;
  peers?: Map<string, PeerRoute>;
  history: boolean;
  feishuChunks?: true;
  watchRequest?: { key: string };
  live: Map<string, LiveCursor>;
  claudeProjects: Map<string, string>;
  hermesProjects: Map<string, string>;
  hermesCreate?: true;
  hermesCreates: Map<string, HermesCreateReceipt>;
}
interface ClientConn { ws: WebSocket; subscriptions: Set<string>; }

const absoluteDevicePath = (value: unknown): value is string => typeof value === 'string' &&
  !/[\u0000-\u001f\u007f]/.test(value) && (posix.isAbsolute(value) || win32.isAbsolute(value));
// A legacy Node uses ws's default maxPayload for a complete incoming JSON message.
const legacyNodeMaxMessage = 100 * 1024 * 1024;
const feishuImportFlushMs = 30_000;

export class Hub {
  nodes = new Map<string, NodeConn>();
  clients = new Set<ClientConn>();
  wssNodes: WebSocketServer;
  wssClients: WebSocketServer;

  db: HubDB;
  private mailbox?: Mailbox;
  private pages?: Mailbox;
  private topicWatches = new Map<string, Set<string>>();
  private sessionObservers = new Set<(change: SessionChange) => void>();

  observeSessions(observer: (change: SessionChange) => void) {
    this.sessionObservers.add(observer);
    return () => this.sessionObservers.delete(observer);
  }

  private notify(change: SessionChange) {
    for (const observer of this.sessionObservers) {
      try { observer(change); } catch { console.error('[hub] session observer failed'); }
    }
  }

  constructor(db: HubDB, server: Server, mailbox?: Mailbox, pages?: Mailbox) {
    this.db = db;
    this.mailbox = mailbox;
    this.pages = pages;
    this.wssNodes = new WebSocketServer({ noServer: true });
    this.wssClients = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (!allowedHost(req.headers.host) || (req.headers.origin && !sameOrigin(req.headers.origin, req.headers.host))) { socket.destroy(); return; }
      if (url.pathname === '/ws/node') {
        const deviceId = url.searchParams.get('deviceId') ?? '';
        if (!this.db.verifyDeviceToken(deviceId, url.searchParams.get('token') ?? '')) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        this.wssNodes.handleUpgrade(req, socket, head, ws => this.onNode(ws, deviceId, req.socket.remoteAddress));
      } else if (url.pathname === '/ws/client') {
        this.wssClients.handleUpgrade(req, socket, head, ws => this.onClient(ws, url));
      } else {
        socket.destroy();
      }
    });
  }

  private onNode(ws: WebSocket, deviceId: string, remoteAddress?: string) {
    const previous = this.nodes.get(deviceId);
    if (previous) {
      this.clearInputs(previous);
      previous.ws.close(4002, 'replaced');
    }
    this.nodes.set(deviceId, { ws, remoteAddress, history: false, live: new Map(), claudeProjects: new Map(), hermesProjects: new Map(),
      hermesCreates: new Map() });
    this.db.touchDevice(deviceId);
    console.log(`[hub] node connected: ${deviceId}`);
    this.broadcastDevices();

    ws.on('message', raw => {
      let msg: Envelope;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (this.nodes.get(deviceId)?.ws !== ws) return;
      try { this.handleNodeMessage(deviceId, msg); } catch { ws.close(1008, 'invalid message'); }
    });
    ws.on('close', () => {
      for (const request of this.pendingRpc.values()) {
        if (request.ws === ws) request.reject(new Error('设备已断开，操作结果未知'));
      }
      if (this.nodes.get(deviceId)?.ws !== ws) return;
      this.clearInputs(this.nodes.get(deviceId)!);
      this.nodes.delete(deviceId);
      console.log(`[hub] node disconnected: ${deviceId}`);
      this.broadcastDevices();
    });
  }

  private async syncPeer(deviceId: string, connection: NodeConn, route: PeerRoute, p: any) {
    const { binding, mailbox, ip } = route;
    const { peerId: from, agent, session: nativeSessionId, pages, perCase } = binding;
    const endpoint = { deviceId, agent, nativeSessionId, ...(perCase && { perCase }) };
    const identity = { from, endpoint, session: `${deviceId}:${agent}:${nativeSessionId}` };
    const call = (request: any) => mailbox(request, pages ? AbortSignal.timeout(15000) : undefined);
    let result;
    try {
      if (!route.attached) {
        const { peerId, ownerId, alias, project, service, addresses, role, environment, description } = binding;
        const fields = { peerId, ownerId, alias, project, service, addresses, role, environment, description };
        const profile = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
        const response = await call({ op: 'attach', peer: { ...profile, endpoint: { ...endpoint, ip } },
          ...(pages && { defaultsOnly: true }) });
        if (response.status === 'moved') result = response;
        else route.attached = true;
      }
      if (this.nodes.get(deviceId) !== connection || connection.peers?.get(from) !== route) return;
      if (!result) {
        result = await call(p.finish
          ? { ...identity, op: 'finish', turn: p.finish.turn, caseId: p.finish.caseId,
              ref: p.finish.ref, answer: p.finish.answer, todo: p.finish.todo }
          : { ...identity, op: 'take', claim: p.requestId });
      }
      if (result.status === 'reserved' && !['share', 'invite', 'join'].includes(result.message.kind)) {
        const { objective, conclusion, discussion } = result.minutes;
        result.minutes = { objective, conclusion, notes: discussion.filter((item: { kind: string }) => item.kind === 'note') };
      }
      if (route.unavailable) console.log(`[hub] ${from}: mailbox reconnected`);
      route.unavailable = false;
    } catch {
      if (!route.unavailable) console.warn(`[hub] ${from}: mailbox unavailable, retrying`);
      route.unavailable = true;
      route.attached = false;
      result = { status: 'unavailable' };
    }
    if (this.nodes.get(deviceId) === connection && connection.peers?.get(from) === route && connection.ws.readyState === WebSocket.OPEN) {
      connection.ws.send(JSON.stringify(envelope('peer.result', { peerId: from, requestId: p.requestId, result })));
    }
  }

  private handleNodeMessage(deviceId: string, msg: Envelope) {
    const p = msg.payload as any;
    const connection = this.nodes.get(deviceId)!;
    switch (msg.name) {
      case 'hello':
        this.db.upsertDevice({ ...p.device, id: deviceId });
        if (p.feishuChunks === true) connection.feishuChunks = true;
        connection.hermesCreate = p.hermesCreate === true && p.history === true ? true : undefined;
        if (!connection.history && p.history === true) {
          connection.history = true;
          this.refreshWatches(deviceId);
        }
        this.broadcastDevices();
        connection.peerIp = typeof p.peerIp === 'string' && p.peerIp || connection.remoteAddress;
        if (!p.peers?.length) break;
        // Fall through: initial registration and live edits use the same routes.
      case 'peer.bindings': {
        connection.peers = new Map();
        const ip = connection.peerIp?.replace(/^::ffff:(?=\d+\.)/i, '');
        for (const binding of p.peers as PeerBinding[]) {
          const mailbox = binding.pages ? this.pages : this.mailbox;
          if (mailbox) connection.peers.set(binding.peerId, { mailbox, binding, ip });
          else if (binding.pages) console.warn(`[hub] ${binding.peerId}: configure AGENTPAGES_URL on the Hub`);
        }
        if (connection.peers.size) connection.ws.send(JSON.stringify(envelope('peer.ready', { peers: [...connection.peers.keys()] })));
        break;
      }
      case 'peer.sync': {
        const route = connection.peers?.get(p.peerId);
        if (route) void this.syncPeer(deviceId, connection, route, p);
        break;
      }
      case 'device.heartbeat':
        this.db.touchDevice(deviceId);
        if (!connection.watchRequest) this.refreshWatches(deviceId);
        break;
      case 'session.upsert': {
        const { agent, localId } = p.session;
        if (!isKnownAgent(agent) || typeof localId !== 'string' || !localId || localId.length > 200) break;
        const s: SessionMeta = { ...p.session, deviceId, id: this.db.allocateNodeSession(deviceId, localId, agent) };
        const previous = this.db.getSession(s.id);
        const generation = typeof p.generation === 'string' && connection.history ? p.generation : undefined;
        if (agent === 'hermes' && s.controls) s.controls = {
          send: !!generation && isSendableHermesSession(s), stop: false, model: false,
        };
        const knownGeneration = generation === undefined ? undefined : this.db.historyGeneration(s.id);
        const converting = generation !== undefined && previous !== null && knownGeneration === undefined;
        const rewound = p.baseline === true && previous !== null && previous.lastSeq > s.lastSeq;
        const generationChanged = generation !== undefined && knownGeneration !== undefined && knownGeneration !== generation;
        const rewritten = generation !== undefined && (rewound || generationChanged);
        const baseline = generation !== undefined && (p.baseline === true || converting || rewritten);
        const live = connection.live.get(s.id);
        const reconnect = baseline && !live;
        this.db.db.transaction(() => {
          this.db.upsertSession(s, generation === undefined ? undefined : { generation, baseline });
          if (rewritten) {
            this.db.clearHistory(s.id);
            this.notify({ id: s.id, cause: 'replacement', rewritten: true, generationChanged });
          } else if (converting) {
            this.db.retainLegacySources(s.id);
          }
        })();
        if (generation !== undefined && (rewritten || !live)) {
          connection.live.set(s.id, { generation, throughSeq: s.lastSeq });
        } else if (baseline && live) {
          live.throughSeq = Math.max(live.throughSeq, s.lastSeq);
        }
        if (agent === 'hermes' && live && previous && previous.cwd !== s.cwd) {
          delete live.hermesExportId;
        }
        if (agent === 'claude-code') {
          if (generation !== undefined && s.cwd && s.controls?.create === true) connection.claudeProjects.set(s.id, s.cwd);
          else connection.claudeProjects.delete(s.id);
        } else if (agent === 'hermes') {
          if (s.cwd && isSendableHermesSession(s)) connection.hermesProjects.set(s.id, s.cwd);
          else connection.hermesProjects.delete(s.id);
          const create = connection.hermesCreates.get(localId);
          if (create?.cwd === s.cwd && p.baseline === true && generation && s.lastSeq === 0 && isSendableHermesSession(s)) {
            create.generation = generation;
          }
        }
        this.broadcast({ name: 'session.upsert', payload: { session: this.db.getSession(s.id) } });
        if (previous && (rewritten || reconnect)) {
          this.broadcastAppend(s.id, [], true);
        }
        if (!rewritten && previous && (previous.status !== s.status || previous.outcome !== s.outcome || previous.title !== s.title
          || previous.cwd !== s.cwd || JSON.stringify(previous.controls) !== JSON.stringify(s.controls))) {
          this.notify({ id: s.id, cause: 'update' });
        }
        break;
      }
      case 'session.append': {
        if (connection.history) {
          this.appendLive(deviceId, connection, p);
          break;
        }
        if (!Array.isArray(p.messages)) break;
        const local = typeof p.sessionId === 'string' ? p.sessionId : undefined;
        const agent = typeof p.agent === 'string' ? p.agent : undefined;
        const msgs: SessionMessage[] = [];
        for (const m of p.messages as SessionMessage[]) {
          if (typeof m.sessionId !== 'string' || (local && local !== m.sessionId)) continue;
          const sessionId = this.db.resolveNodeSession(deviceId, m.sessionId, agent);
          if (sessionId) msgs.push({ ...m, sessionId });
        }
        const replacementId = p.replace === true ? (local ? this.db.resolveNodeSession(deviceId, local, agent) : msgs[0]?.sessionId) : undefined;
        if (p.replace === true && (!replacementId || msgs.some(m => m.sessionId !== replacementId))) break;
        const resultId = p.replace !== true && local && agent && isWritableAgent(agent)
          ? this.db.resolveNodeSession(deviceId, local, agent) : undefined;
        const results = resultId && Array.isArray(p.results) && Number.isSafeInteger(p.lastSeq)
          ? (p.results as (SessionTurnResult | null)[]).filter((r): r is SessionTurnResult => !!r
            && Number.isSafeInteger(r.seq) && Number.isSafeInteger(r.startSeq) && r.startSeq > 0
            && r.startSeq <= r.seq && r.seq <= p.lastSeq
            && ['success', 'failure', 'cancellation', 'unverifiable'].includes(r.outcome)).sort((a, b) => a.seq - b.seq)
          : [];
        const batches = this.db.db.transaction(() => {
          const { insertedMessages } = replacementId
            ? this.db.replaceMessages(replacementId, msgs, Number.isSafeInteger(p.lastSeq) && p.lastSeq >= 0 ? p.lastSeq : 0)
            : this.db.appendMessages(msgs);
          const result = new Map<string, SessionMessage[]>();
          for (const row of insertedMessages) {
            const list = result.get(row.sessionId) ?? [];
            list.push(row);
            result.set(row.sessionId, list);
          }
          if (replacementId && !result.has(replacementId)) result.set(replacementId, []);
          if (resultId && results.length && !result.has(resultId)) result.set(resultId, []);
          for (const [sessionId, messages] of result) {
            const prompts = messages.filter(row => row.kind === 'user');
            const progress = messages.filter(row => row.kind === 'assistant').sort((a, b) => a.seq - b.seq);
            const turnResults = sessionId === resultId ? results : [];
            if (replacementId || prompts.length || progress.length || turnResults.length) this.notify({
              id: sessionId, cause: replacementId ? 'replacement' : 'update',
              prompts: replacementId ? undefined : prompts, progress: replacementId ? undefined : progress, results: turnResults,
            });
          }
          return result;
        })();
        for (const [sessionId, messages] of batches) {
          if (!replacementId && !messages.length) continue;
          this.broadcastAppend(sessionId, messages, Boolean(replacementId));
        }
        break;
      }
      case 'session.status': {
        const sid = this.db.resolveNodeSession(deviceId, p.sessionId, p.agent);
        if (!sid) break;
        const previous = this.db.getSession(sid)?.status;
        this.db.setSessionStatus(sid, p.status as SessionStatus);
        this.broadcast({ name: 'session.status', payload: { sessionId: sid, status: p.status } });
        if (previous !== p.status) this.notify({ id: sid, cause: 'update' });
        break;
      }
      case 'session.claudeFinished':
        this.finishSynthetic(deviceId, connection, msg.id, 'claude-code', p);
        break;
      case 'session.hermesFinished':
        this.finishSynthetic(deviceId, connection, msg.id, 'hermes', p);
        break;
      case 'session.prune': {
        if (!Array.isArray(p.keepLocalIds) || !p.keepLocalIds.every((v: unknown) => typeof v === 'string')) break;
        const keep = new Set<string>(p.keepLocalIds);
        const removed = this.db.pruneSessions(deviceId, p.agent, keep);
        if (removed > 0) {
          for (const id of connection.live.keys()) if (!this.db.getSession(id)) {
            connection.live.delete(id);
            connection.claudeProjects.delete(id);
            connection.hermesProjects.delete(id);
          }
          for (const conn of this.clients) {
            for (const id of conn.subscriptions) if (!this.db.getSession(id)) conn.subscriptions.delete(id);
          }
          for (const id of this.topicWatches.keys()) if (!this.db.getSession(id)) this.topicWatches.delete(id);
          this.refreshWatches(deviceId);
          console.log(`[hub] pruned ${removed} ${p.agent} sessions from ${deviceId}`);
          this.broadcast({ name: 'session.pruned', payload: { agent: p.agent, deviceId } });
        }
        break;
      }
      case 'session.inputs': {
        const id = this.db.resolveNodeSession(deviceId, p.sessionId, p.agent);
        const cursor = id && connection.live.get(id);
        if (!id || !cursor || !this.isWatched(id)) break;
        cursor.inputs = p.inputs;
        if (this.topicWatches.has(id)) this.notify({ id, cause: 'update', inputs: p.inputs });
        break;
      }
      case 'session.liveState': {
        const sid = this.db.resolveNodeSession(deviceId, p.sessionId, p.agent);
        if (!sid) break;
        this.broadcast({ name: 'session.liveState', payload: { sessionId: sid, state: p.state } });
        this.notify({ id: sid, cause: 'update', state: p.state });
        break;
      }
      case 'ack':
        // 转发给等待响应的 client（forwardToNode 挂起的监听）
        this.forwardAck(deviceId, msg);
        break;
      case 'error':
        this.forwardAck(deviceId, msg);
        break;
      default:
        console.warn(`[hub] unknown node message: ${msg.name}`);
    }
  }

  private appendLive(deviceId: string, connection: NodeConn, p: any) {
    if (p.replace === true || typeof p.sessionId !== 'string' || !isKnownAgent(p.agent)
      || !Array.isArray(p.messages) || !Number.isSafeInteger(p.lastSeq)) return;
    const sessionId = this.db.resolveNodeSession(deviceId, p.sessionId, p.agent);
    if (!sessionId || !this.isWatched(sessionId)) return;
    const live = connection.live.get(sessionId);
    if (!live || live.generation !== p.generation || p.lastSeq <= live.throughSeq) return;
    const isNew = (seq: number) => Number.isSafeInteger(seq) && live.throughSeq < seq && seq <= p.lastSeq;
    const accepted = new Map<number, SessionMessage>();
    for (const message of p.messages as SessionMessage[]) {
      if (message?.sessionId !== p.sessionId || !isNew(message.seq) || accepted.has(message.seq)) continue;
      const sanitized = publicMessage({ ...message, sessionId });
      if (sanitized) accepted.set(message.seq, sanitized);
    }
    const messages = [...accepted.values()].sort((a, b) => a.seq - b.seq);
    const results = new Map<number, SessionTurnResult>();
    if (isWritableAgent(p.agent) && Array.isArray(p.results)) {
      for (const result of p.results as (SessionTurnResult | null)[]) {
        if (!result || !isNew(result.seq) || results.has(result.seq)
          || !Number.isSafeInteger(result.startSeq) || result.startSeq < 1 || result.startSeq > result.seq
          || !['success', 'failure', 'cancellation', 'unverifiable'].includes(result.outcome)) continue;
        results.set(result.seq, result);
      }
    }
    const prompts = messages.filter(row => row.kind === 'user');
    const progress = messages.filter(row => row.kind === 'assistant');
    this.db.db.transaction(() => {
      this.db.advanceSessionCursor(sessionId, p.lastSeq, messages.reduce((latest, row) => Math.max(latest, row.time), 0));
      this.db.cacheDialogue(messages);
      if (prompts.length || progress.length || results.size) this.notify({ id: sessionId, cause: 'update',
        prompts, progress, results: [...results.values()].sort((a, b) => a.seq - b.seq) });
      if (prompts.length || progress.length) this.trimHistory(sessionId);
    })();
    live.throughSeq = p.lastSeq;
    this.broadcastAppend(sessionId, messages, false, p.lastSeq);
  }

  private finishSynthetic(deviceId: string, connection: NodeConn, eventId: string, agent: 'claude-code' | 'hermes',
    p: NodeClaudeFinishedPayload | NodeHermesFinishedPayload) {
    if (!connection.history || p?.agent !== agent || typeof eventId !== 'string' || !eventId || typeof p.sessionId !== 'string'
      || !['success', 'failure', 'unverifiable'].includes(p.outcome)
      || !Number.isSafeInteger(p.startSeq) || !Number.isSafeInteger(p.seq) || p.startSeq < 1 || p.seq < p.startSeq) return;
    const id = this.db.resolveNodeSession(deviceId, p.sessionId, p.agent);
    if (!id || !this.isWatched(id)) return;
    const session = this.db.getSession(id);
    const live = connection.live.get(id);
    if (!session || !isFeishuTextSession(session) || !live || live.generation !== p.generation) return;
    if (agent === 'claude-code') {
      if (live.lastClaudeFinish === eventId) return;
      live.lastClaudeFinish = eventId;
    } else {
      const finishes = live.hermesFinishes ??= new Set();
      if (finishes.has(eventId)) return;
      finishes.add(eventId);
      const { exportId } = p as NodeHermesFinishedPayload;
      live.hermesExportId = p.outcome === 'success' && p.seq <= live.throughSeq && exportBasename(exportId)
        ? exportId : undefined;
    }
    const status = p.outcome === 'success' ? 'idle' : 'error';
    this.db.setSessionOutcome(id, status, p.outcome);
    this.notify({ id, cause: 'update', state: { active: false, running: false, pendingInput: [] },
      syntheticResult: { agent, outcome: p.outcome, startSeq: p.startSeq, seq: p.seq } });
    this.broadcast({ name: 'session.upsert', payload: { session: this.db.getSession(id) } });
  }

  private isWatched(sessionId: string): boolean {
    if (this.topicWatches.has(sessionId)) return true;
    for (const conn of this.clients) if (conn.subscriptions.has(sessionId)) return true;
    return false;
  }

  private clearInputs(connection: NodeConn) {
    for (const [id, cursor] of connection.live) {
      if (cursor.inputs?.length) this.notify({ id, cause: 'update', inputs: [] });
    }
  }

  private refreshWatches(deviceId: string) {
    const connection = this.nodes.get(deviceId);
    if (!connection?.history || connection.ws.readyState !== WebSocket.OPEN) return;
    const ids = new Set(this.topicWatches.keys());
    for (const conn of this.clients) for (const id of conn.subscriptions) ids.add(id);
    const sessions = [...ids].sort().flatMap(id => {
      const s = this.db.getSession(id);
      return s?.deviceId === deviceId ? [{ agent: s.agent, sessionId: s.localId }] : [];
    });
    const key = JSON.stringify(sessions);
    if (connection.watchRequest?.key === key) return;
    const watchRequest = { key };
    connection.watchRequest = watchRequest;
    void this.callNode(deviceId, 'session.watch', { sessions }).catch(() => {
      if (connection.watchRequest === watchRequest) connection.watchRequest = undefined;
    });
  }

  watchTopic(sessionId: string, active: boolean, scope = 'default'): void {
    const deviceId = this.db.getSession(sessionId)?.deviceId;
    if (active && deviceId) {
      const scopes = this.topicWatches.get(sessionId) ?? new Set<string>();
      scopes.add(scope);
      this.topicWatches.set(sessionId, scopes);
      const inputs = this.nodes.get(deviceId)?.live.get(sessionId)?.inputs;
      if (inputs?.length) this.notify({ id: sessionId, cause: 'update', inputs });
    } else {
      const scopes = this.topicWatches.get(sessionId);
      scopes?.delete(scope);
      if (scopes?.size) return;
      this.topicWatches.delete(sessionId);
      this.releaseHistory(sessionId);
    }
    if (deviceId) this.refreshWatches(deviceId);
  }

  trimHistory(sessionId: string): void {
    if (this.db.historyGeneration(sessionId) !== undefined) this.db.trimHistory(sessionId, this.isWatched(sessionId));
  }

  private releaseHistory(sessionId: string): void {
    if (!this.isWatched(sessionId) && this.db.historyGeneration(sessionId) !== undefined) {
      const session = this.db.getSession(sessionId);
      const cursor = session && this.nodes.get(session.deviceId)?.live.get(sessionId);
      if (cursor) delete cursor.inputs;
      this.db.trimHistory(sessionId, false);
    }
  }

  sweepInactiveHistory(): void {
    this.db.db.transaction(() => {
      for (const id of this.db.convertedSessionsWithCache()) this.releaseHistory(id);
    })();
  }

  async readHistory(sessionId: string, options: HistoryReadOptions = {}): Promise<HubHistoryPage> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('找不到会话');
    if (!validHistoryOptions(options)) throw new Error('无效的消息分页参数');
    const readCache = (offline: boolean) => {
      const current = this.db.getSession(sessionId);
      if (!current) throw new Error('找不到会话');
      const recent = this.db.recentDialogue(sessionId, recentTurns, recentLimit);
      return cachedHistory(recent, this.db.historyGeneration(sessionId) ?? '',
        Math.max(current.lastSeq, recent.at(-1)?.seq ?? 0), offline, options);
    };
    const connection = this.nodes.get(session.deviceId);
    if (!connection || connection.ws.readyState !== WebSocket.OPEN) return readCache(true);
    if (!connection.history) return readCache(false);
    const timeline = connection.live.get(sessionId);
    let page: HistoryPage;
    try {
      page = await this.callNode(session.deviceId, 'session.history', {
        agent: session.agent, sessionId: session.localId, ...options,
      });
    } catch (error) {
      const current = this.nodes.get(session.deviceId);
      if (!current || current.ws.readyState !== WebSocket.OPEN) return readCache(true);
      throw error;
    }
    if (this.nodes.get(session.deviceId) !== connection || (timeline && connection.live.get(sessionId) !== timeline)
      || !page || page.generation !== this.db.historyGeneration(sessionId)) {
      throw new Error('会话历史已刷新，请重试');
    }
    const messages = page.messages.flatMap(message => {
      if (message.sessionId !== session.localId || (message.kind !== 'user' && message.kind !== 'assistant')) return [];
      const row = publicMessage({ ...message, sessionId });
      return row ? [row] : [];
    });
    if (options.beforeSeq === undefined && options.fromSeq === undefined && this.isWatched(sessionId)) {
      this.db.db.transaction(() => {
        this.db.cacheDialogue(messages);
        this.trimHistory(sessionId);
      })();
    }
    return { messages, generation: page.generation, throughSeq: page.throughSeq,
      hasMore: page.hasMore, nextBeforeSeq: page.nextBeforeSeq, offline: false };
  }

  private onClient(ws: WebSocket, url: URL) {
    const token = url.searchParams.get('token') ?? '';
    if (token !== (process.env.AGENTHUB_USER_TOKEN ?? 'dev-token')) {
      ws.close(4001, 'unauthorized');
      return;
    }
    const conn: ClientConn = { ws, subscriptions: new Set() };
    this.clients.add(conn);
    ws.on('message', raw => {
      let msg: Envelope;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.id !== 'string' || !msg.payload || typeof msg.payload !== 'object') { ws.close(1008); return; }
      this.handleClientMessage(conn, msg).catch(err => this.reply(conn, msg.id, undefined, err));
    });
    ws.on('close', () => {
      this.clients.delete(conn);
      const devices = new Set<string>();
      for (const id of conn.subscriptions) {
        const deviceId = this.db.getSession(id)?.deviceId;
        if (deviceId) devices.add(deviceId);
        this.releaseHistory(id);
      }
      for (const deviceId of devices) if (deviceId) this.refreshWatches(deviceId);
    });
  }

  private reply(conn: ClientConn, id: string, result?: unknown, error?: Error) {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    const response = error ? envelope('error', { for: id, error: error.message }, 'error')
      : envelope('ack', { for: id, ok: true, result }, 'ack');
    conn.ws.send(JSON.stringify(response));
  }

  private async handleClientMessage(conn: ClientConn, msg: Envelope) {
    const p = msg.payload as any;
    let result: unknown;
    switch (msg.name) {
      case 'session.subscribe': case 'session.unsubscribe': {
        if (typeof p.sessionId !== 'string') throw new Error('找不到会话');
        const s = this.db.getSession(p.sessionId);
        if (msg.name === 'session.subscribe') {
          if (!s) throw new Error('找不到会话');
          conn.subscriptions.add(p.sessionId);
        } else if (conn.subscriptions.delete(p.sessionId)) {
          this.releaseHistory(p.sessionId);
        }
        if (s) this.refreshWatches(s.deviceId);
        break;
      }
      case 'session.read': {
        if (typeof p.sessionId !== 'string') throw new Error('找不到会话');
        result = await this.readHistory(p.sessionId, { beforeSeq: p.beforeSeq, fromSeq: p.fromSeq, limit: p.limit });
        break;
      }
      case 'session.send': result = { delivery: await this.sendToSession(p.sessionId, p.text, 'web') }; break;
      case 'session.create':
        if (isHistoryOnlyAgent(p.agent)) throw new Error('该项目只读');
        result = await this.createSession(p);
        break;
      case 'session.modelCatalog': {
        if (!['dsh','codex'].includes(p.agent) || typeof p.deviceId !== 'string') throw new Error('请选择设备和 Agent');
        result = await this.callNode(p.deviceId, msg.name, p);
        break;
      }
      case 'session.cancel': case 'session.selectModel': case 'session.stateQuery': {
        const s = this.db.getSession(p.sessionId);
        if (!s) throw new Error('找不到会话');
        if (isHistoryOnlyAgent(s.agent)) throw new Error('该会话只读');
        result = await this.callNode(s.deviceId, msg.name, { ...p, sessionId: s.localId, agent: s.agent });
        break;
      }
      default: throw new Error('未知操作');
    }
    this.reply(conn, msg.id, result);
  }

  private pendingRpc = new Map<string, {ws: WebSocket; resolve: (value: any) => void; reject: (err: Error) => void}>();

  private callNode(deviceId: string, name: string, payload: unknown): Promise<any> {
    return this.callNodeSocket(this.nodes.get(deviceId)?.ws, name, payload);
  }

  private callNodeSocket(ws: WebSocket | undefined, name: string, payload: unknown,
    { id = randomUUID(), ts = Date.now(), onAck }: { id?: string; ts?: number; onAck?: () => void } = {}): Promise<any> {
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new NodeCommandNotDispatchedError('目标设备离线');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRpc.delete(id); reject(new Error('设备回执超时，操作结果未知')); }, 25000);
      const cleanup = () => { this.pendingRpc.delete(id); clearTimeout(timer); };
      const pending = { ws, resolve: (v: any) => { cleanup(); onAck?.(); resolve(v); }, reject: (err: Error) => { cleanup(); reject(err); } };
      this.pendingRpc.set(id, pending);
      try { ws.send(JSON.stringify({ id, type: 'command', name, ts, payload }), err => { if (err) pending.reject(err); }); }
      catch (err) { pending.reject(err as Error); }
    });
  }

  private forwardAck(deviceId: string, msg: Envelope) {
    const payload = msg.payload as any;
    const pending = this.pendingRpc.get(payload?.for);
    if (!pending || pending.ws !== this.nodes.get(deviceId)?.ws) return;
    if (msg.name === 'error' && payload.code === OrcaWriterBusyError.code) pending.reject(new OrcaWriterBusyError());
    else if (msg.name === 'error' && payload.code === DoubaoDeliveryError.code) {
      pending.reject(new DoubaoDeliveryError(String(payload.error ?? '豆包工作投递未确认').slice(0, 180)));
    }
    else if (msg.name === 'error' && payload.code === CodexHandoffRejected.code) {
      pending.reject(new CodexHandoffRejected(String(payload.error ?? '设备拒绝交接').slice(0, 180)));
    }
    else if (msg.name === 'error' && payload.code === CodexSettingsRejected.code) {
      pending.reject(new CodexSettingsRejected(String(payload.error ?? '设备拒绝模型设置').slice(0, 180)));
    }
    else if (msg.name !== 'ack' || payload.ok !== true) pending.reject(new Error(String(payload.error ?? '设备拒绝请求').slice(0, 400)));
    else pending.resolve(payload.result);
  }

  private codexHandoffTarget(sessionId: string, generation: string) {
    const session = this.db.getSession(sessionId);
    if (session?.agent !== 'codex' || !session.controls?.codexHandoff) {
      throw new NodeCommandNotDispatchedError('此 Codex 会话不支持交接。');
    }
    const live = this.nodes.get(session.deviceId)?.live.get(sessionId);
    if (!generation || this.db.historyGeneration(sessionId) !== generation || live?.generation !== generation) {
      throw new NodeCommandNotDispatchedError('设备离线或会话已变化，请重新打开会话。');
    }
    return session;
  }

  async checkCodexHandoff(sessionId: string, generation: string) {
    const session = this.codexHandoffTarget(sessionId, generation);
    const result = await this.callNode(session.deviceId, 'session.codexHandoffReady', { sessionId: session.localId, generation });
    if (result?.ready !== true) throw new NodeCommandNotDispatchedError('设备未确认原会话已释放。');
  }

  async sendViaCodexHandoff(sessionId: string, generation: string, text: string, settings?: CodexTurnSettings): Promise<'accepted'> {
    const session = this.codexHandoffTarget(sessionId, generation);
    const result = await this.callNode(session.deviceId, 'session.sendCodexHandoff', { sessionId: session.localId, generation, text, settings });
    if (result?.delivery !== 'accepted') throw new Error('设备未确认交接消息的投递');
    return result.delivery;
  }

  private codexSettingsTarget(session: SessionMeta, generation?: string) {
    if (session.agent !== 'codex' || !session.controls?.model) {
      throw new NodeCommandNotDispatchedError('此会话不支持飞书模型设置，请在 Codex 桌面端调整。');
    }
    const live = this.nodes.get(session.deviceId)?.live.get(session.id);
    if (!generation || generation !== this.db.historyGeneration(session.id) || live?.generation !== generation) {
      throw new NodeCommandNotDispatchedError('设备离线或会话已变化，请重新打开会话。');
    }
  }

  async codexModels(sessionId: string, generation: string): Promise<CodexModel[]> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new NodeCommandNotDispatchedError('找不到会话');
    this.codexSettingsTarget(session, generation);
    const result = await this.callNode(session.deviceId, 'session.codexModels', { sessionId: session.localId, generation });
    return Array.isArray(result?.models) ? result.models.filter((model: CodexModel) =>
      codexSettingValue(model?.model) && codexSettingValue(model.defaultEffort) && Array.isArray(model.efforts) &&
      model.efforts.every(codexSettingValue) && model.efforts.includes(model.defaultEffort)) : [];
  }

  async sendToSession(sessionId: string, text: string, source: string, generation?: string, exportId?: string,
    settings?: CodexTurnSettings): Promise<'accepted'|'queued'> {
    if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim() || text.length > 100000) {
      throw new NodeCommandNotDispatchedError('无效的会话或消息');
    }
    const session = this.db.getSession(sessionId);
    if (!session) throw new NodeCommandNotDispatchedError('找不到会话');
    if (exportId !== undefined && (session.agent !== 'hermes' || source !== 'feishu' || !exportBasename(exportId))) {
      throw new NodeCommandNotDispatchedError('无效的会话导出目录');
    }
    if (isHistoryOnlyAgent(session.agent) && !(source === 'feishu' && isFeishuTextSession(session))) {
      throw new NodeCommandNotDispatchedError('该会话只读');
    }
    if (settings) {
      if (source !== 'feishu' || !codexSettingValue(settings.model) || !codexSettingValue(settings.effort)) {
        throw new NodeCommandNotDispatchedError('无效的 Codex 模型设置');
      }
      this.codexSettingsTarget(session, generation);
    } else if (session.controls?.send === false) throw new NodeCommandNotDispatchedError('该会话的续聊控制未配置');
    let hermesLive: LiveCursor | undefined;
    if (session.agent === 'hermes') {
      hermesLive = this.nodes.get(session.deviceId)?.live.get(sessionId);
      if (!generation || this.db.historyGeneration(sessionId) !== generation || hermesLive?.generation !== generation) {
        throw new NodeCommandNotDispatchedError('设备尚未确认可续聊的 Hermes 会话，请使用 /recent 重新选择。');
      }
      delete hermesLive.hermesExportId;
    } else if (generation !== undefined && !settings) this.requireFeishuImportSession(session, generation);
    try {
      const result = await this.callNode(session.deviceId, settings ? 'session.sendCodexConfigured' : 'session.send', {
        sessionId: session.localId, agent: session.agent, text, source, ...(generation !== undefined && { generation }),
        ...(exportId !== undefined && { exportId }), ...(settings && { settings }),
      });
      if (session.agent === 'hermes' && result?.delivery !== 'accepted') throw new Error('设备未确认投递状态，结果未知');
      if (result?.delivery !== 'accepted' && result?.delivery !== 'queued') throw new Error('设备未确认投递状态，结果未知');
      return result.delivery;
    } catch (error) {
      if (exportId && hermesLive) {
        if (hermesLive.hermesExportId === exportId) delete hermesLive.hermesExportId;
      }
      throw error;
    }
  }

  canCreateClaude(deviceId: string, cwd?: string): boolean {
    const connection = this.nodes.get(deviceId);
    if (!connection || connection.ws.readyState !== WebSocket.OPEN) return false;
    for (const project of connection.claudeProjects.values()) if (cwd === undefined || project === cwd) return true;
    return false;
  }

  canResumeHermes(deviceId: string, cwd?: string): boolean {
    const connection = this.nodes.get(deviceId);
    if (!connection || connection.ws.readyState !== WebSocket.OPEN) return false;
    if (cwd === undefined) return connection.hermesProjects.size > 0;
    for (const project of connection.hermesProjects.values()) if (project === cwd) return true;
    return false;
  }

  canCreateHermes(deviceId: string, cwd?: string): boolean {
    return this.nodes.get(deviceId)?.hermesCreate === true && this.canResumeHermes(deviceId, cwd);
  }

  hermesFeishuExportId(sessionId: string): string | undefined {
    const session = this.db.getSession(sessionId);
    if (!session || !isSendableHermesSession(session)) return;
    const connection = this.nodes.get(session.deviceId);
    const live = connection?.live.get(sessionId);
    if (live && connection?.ws.readyState === WebSocket.OPEN && this.db.historyGeneration(sessionId) === live.generation) {
      return live.hermesExportId;
    }
  }

  async createSession({ deviceId, agent, cwd, prompt, group, agentPreset }: {
    deviceId: string; agent: string; cwd: string; prompt?: string; group?: string; agentPreset?: string;
  }, feishuCreate?: { source: 'feishu'; localId?: string }) {
    if (!isKnownAgent(agent) || typeof deviceId !== 'string' || typeof cwd !== 'string'
      || !cwd || !this.db.listProjectSessions(deviceId, agent, cwd, 1).length) throw new Error('该项目未在所选设备上登记');
    if (agent === 'hermes') {
      if (feishuCreate?.source !== 'feishu' || !this.canCreateHermes(deviceId, cwd)) throw new Error('该项目只读');
      if (prompt !== undefined) throw new Error('请在新会话话题中发送第一条消息');
      return this.createHermesSession(deviceId, cwd, feishuCreate.localId);
    }
    if (agent === 'claude-code') {
      if (!this.canCreateClaude(deviceId, cwd)) throw new Error('该项目只读');
      if (prompt !== undefined) throw new Error('请在新会话话题中发送第一条消息');
    } else if (!isWritableAgent(agent)) throw new Error('该项目只读');
    const created = await this.callNode(deviceId, 'session.create', { deviceId, agent, cwd, prompt, group, agentPreset,
      ...(agent === 'codex' && feishuCreate && { source: feishuCreate.source }) });
    if (typeof created?.localId !== 'string' || !created.localId) throw new Error('设备未确认新会话');
    return { ...created, sessionId: this.db.resolveNodeSession(deviceId, created.localId, agent) };
  }

  private async createHermesSession(deviceId: string, cwd: string, localId?: string) {
    const agent = 'hermes';
    const connection = this.nodes.get(deviceId)!;
    const { ws, hermesCreates } = connection;
    const unconfirmed = () => new Error('设备未确认新会话');
    if (typeof localId !== 'string' || !/^\d{8}_\d{6}_[0-9a-f]{6}$/.test(localId)
      || hermesCreates.has(localId) || this.db.resolveNodeSession(deviceId, localId, agent)) throw unconfirmed();
    const receipt: HermesCreateReceipt = { cwd };
    hermesCreates.set(localId, receipt);
    try {
      let generation: string | undefined;
      // Snapshot at ACK dispatch: several frames may be parsed before the Promise resumes.
      const created = await this.callNodeSocket(ws, 'session.create', { deviceId, agent, cwd, source: 'feishu', localId },
        { onAck: () => { generation = receipt.generation; } });
      const sessionId = this.db.resolveNodeSession(deviceId, localId, agent);
      const session = sessionId ? this.db.getSession(sessionId) : undefined;
      const live = sessionId ? connection.live.get(sessionId) : undefined;
      if (this.nodes.get(deviceId) !== connection || ws.readyState !== WebSocket.OPEN
        || !generation || created?.localId !== localId || created.agent !== agent || created.cwd !== cwd
        || created.generation !== generation || live?.generation !== generation || live.throughSeq !== 0
        || !session || session.cwd !== cwd || session.lastSeq !== 0 || !isSendableHermesSession(session)
        || this.db.historyGeneration(session.id) !== generation) throw unconfirmed();
      return { agent, cwd, localId, generation, sessionId: session.id };
    } finally {
      hermesCreates.delete(localId);
    }
  }

  async answerInput(sessionId: string, inputId: string, answers: string[]): Promise<void> {
    const s = this.db.getSession(sessionId);
    if (!s) throw new NodeCommandNotDispatchedError('找不到会话');
    await this.callNode(s.deviceId, 'session.answer', { sessionId: s.localId, agent: s.agent, inputId, answers });
  }

  async stopSession(sessionId: string): Promise<void> {
    const s = this.db.getSession(sessionId);
    if (!s || isHistoryOnlyAgent(s.agent) || s.originator === 'Codex Desktop' || s.controls?.stop === false)
      throw new Error('目标会话不支持远程停止');
    await this.callNode(s.deviceId, 'session.cancel', { sessionId: s.localId, agent: s.agent });
  }

  private requireFeishuImportSession(session: SessionMeta, generation: string, connection = this.nodes.get(session.deviceId)) {
    const live = connection?.live.get(session.id);
    if (isReadOnlySession(session) || !generation ||
      this.db.historyGeneration(session.id) !== generation || live?.generation !== generation) {
      throw new NodeCommandNotDispatchedError('设备尚未确认可接收附件的会话');
    }
  }

  async writeFeishuImport(sessionId: string, generation: string, name: string, type: 'image' | 'file', bytes: Buffer):
    Promise<{ path: string; exportDir?: string; exportId?: string }> {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('无效的会话或附件');
    return this.writeFeishuImportStream(sessionId, generation, name, type, (async function* () { yield bytes; })());
  }

  private feishuTransferGuard(session: SessionMeta, connection: NodeConn, check: (s: SessionMeta) => void,
    isCurrent: () => boolean) {
    const generation = this.db.historyGeneration(session.id);
    return () => {
      const live = this.db.getSession(session.id);
      if (!isCurrent() || this.nodes.get(session.deviceId) !== connection || connection.ws.readyState !== WebSocket.OPEN
        || !live || live.deviceId !== session.deviceId || live.localId !== session.localId || live.agent !== session.agent
        || live.cwd !== session.cwd || this.db.historyGeneration(session.id) !== generation) {
        throw new Error('附件传输目标已改变');
      }
      check(live);
    };
  }

  private async abortFeishuTransfer(connection: NodeConn, transferId: string) {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    try { await this.callNodeSocket(connection.ws, 'session.feishuTransfer.abort', { transferId }); }
    catch { /* Node also cleans up on disconnect or transfer expiry. */ }
  }

  async writeFeishuImportStream(sessionId: string, generation: string, name: string, type: 'image' | 'file',
    source: AsyncIterable<Buffer>, isCurrent: () => boolean = () => true):
    Promise<{ path: string; exportDir?: string; exportId?: string }> {
    const session = this.db.getSession(sessionId);
    if (!session || (type !== 'image' && type !== 'file') || !(type === 'image' && name === '') && !exportBasename(name)) {
      throw new Error('无效的会话或附件');
    }
    const connection = this.nodes.get(session.deviceId);
    this.requireFeishuImportSession(session, generation, connection);
    if (!connection) throw new Error('目标设备离线');
    const check = this.feishuTransferGuard(session, connection, s => this.requireFeishuImportSession(s, generation, connection), isCurrent);
    const target = { sessionId: session.localId, agent: session.agent, generation, name, type };
    const send = async (name: string, payload: unknown) => {
      check();
      return this.callNodeSocket(connection.ws, name, payload);
    };
    check();
    let result;
    if (!connection.feishuChunks) {
      const name = 'session.feishuImport';
      const frame = { id: randomUUID(), ts: Date.now() };
      const emptyFrame = JSON.stringify({ id: frame.id, type: 'command', name, ts: frame.ts, payload: { ...target, content: '' } });
      const room = legacyNodeMaxMessage - Buffer.byteLength(emptyFrame);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of source) {
        check();
        if (!Buffer.isBuffer(chunk)) throw new Error('无效的附件数据');
        size += chunk.length;
        if (Math.ceil(size / 3) * 4 > room) throw new FeishuLegacyFrameError();
        if (chunk.length) chunks.push(chunk);
      }
      if (!chunks.length) throw new Error('无效的会话或附件');
      const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      check();
      result = await this.callNodeSocket(connection.ws, name, { ...target, content: bytes.toString('base64') }, frame);
      check();
    } else {
      const open = await send('session.feishuImport.open', target);
      const transferId = open?.transferId;
      if (typeof transferId !== 'string' || !transferId) throw new Error('设备未确认附件传输');
      let finished = false;
      try {
        const pending = Buffer.allocUnsafe(FEISHU_CHUNK_BYTES);
        let used = 0;
        let sent = false;
        let lastWrite = Date.now();
        const write = async (chunk: Buffer) => {
          await send('session.feishuImport.write', { transferId, content: chunk.toString('base64') });
          check();
          sent = true;
          lastWrite = Date.now();
        };
        check();
        for await (const chunk of source) {
          check();
          if (!Buffer.isBuffer(chunk)) throw new Error('无效的附件数据');
          for (let offset = 0; offset < chunk.length;) {
            const size = Math.min(chunk.length - offset, FEISHU_CHUNK_BYTES - used);
            if (used === 0 && size === FEISHU_CHUNK_BYTES) {
              await write(chunk.subarray(offset, offset + size));
            } else {
              chunk.copy(pending, used, offset, offset + size);
              used += size;
              if (used === FEISHU_CHUNK_BYTES) {
                await write(pending);
                used = 0;
              }
            }
            offset += size;
          }
          // Slow but active downloads should refresh the Node transfer before its idle expiry.
          if (used && Date.now() - lastWrite >= feishuImportFlushMs) {
            await write(pending.subarray(0, used));
            used = 0;
          }
        }
        if (used) await write(pending.subarray(0, used));
        if (!sent) throw new Error('无效的会话或附件');
        result = await send('session.feishuImport.finish', { transferId });
        check();
        finished = true;
      } finally {
        if (!finished) await this.abortFeishuTransfer(connection, transferId);
      }
    }
    if (!absoluteDevicePath(result?.path) || (result.exportDir !== undefined && !absoluteDevicePath(result.exportDir))) {
      throw new Error('设备未确认附件保存位置');
    }
    if (session.agent === 'hermes' && (result.exportDir !== undefined || result.exportId !== undefined)) {
      if (!result.exportDir || !exportBasename(result.exportId)) throw new Error('设备未确认会话导出目录');
      return { path: result.path, exportDir: result.exportDir, exportId: result.exportId };
    }
    return { path: result.path, exportDir: result.exportDir };
  }

  async readFeishuExport(sessionId: string, name: string, isCurrent?: () => boolean): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.streamFeishuExport(sessionId, name, isCurrent)) chunks.push(chunk);
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  }

  async *streamFeishuExport(sessionId: string, name: string, isCurrent: () => boolean = () => true): AsyncGenerator<Buffer> {
    const session = this.db.getSession(sessionId);
    if (!session || !exportBasename(name)) throw new Error('无效的会话或导出文件名');
    const exportId = session.agent === 'hermes' ? this.hermesFeishuExportId(sessionId) : undefined;
    const requireExportable = (s: SessionMeta) => {
      if (isHistoryOnlyAgent(s.agent) && !isFeishuTextSession(s)) throw new Error('该会话不支持文件导出');
      if (s.agent === 'hermes' && (!exportId || this.hermesFeishuExportId(s.id) !== exportId)) {
        throw new Error('会话没有已确认的导出文件');
      }
    };
    requireExportable(session);
    const connection = this.nodes.get(session.deviceId);
    if (!connection) throw new Error('目标设备离线');
    const check = this.feishuTransferGuard(session, connection, requireExportable, isCurrent);
    const target = { sessionId: session.localId, agent: session.agent, name,
      ...(exportId && { exportId, generation: this.db.historyGeneration(session.id) }) };
    const readContent = (content: unknown, limit?: number) => {
      if (typeof content !== 'string' || (limit !== undefined && content.length > Math.ceil(limit / 3) * 4)) {
        throw new Error('设备未返回有效的导出文件');
      }
      const bytes = Buffer.from(content, 'base64');
      if (!bytes.length || (limit !== undefined && bytes.length > limit) || bytes.toString('base64') !== content) {
        throw new Error('设备未返回有效的导出文件');
      }
      return bytes;
    };
    check();
    if (!connection.feishuChunks) {
      const result = await this.callNodeSocket(connection.ws, 'session.feishuExport', target);
      check();
      yield readContent(result?.content);
      check();
      return;
    }
    const opened = await this.callNodeSocket(connection.ws, 'session.feishuExport.open', target);
    const transferId = opened?.transferId;
    if (typeof transferId !== 'string' || !transferId) throw new Error('设备未确认文件传输');
    let finished = false;
    try {
      check();
      const { size } = opened;
      if (!Number.isSafeInteger(size) || size < 1) throw new Error('设备未返回有效的导出文件');
      let read = 0;
      while (!finished) {
        const result = await this.callNodeSocket(connection.ws, 'session.feishuExport.read', { transferId });
        check();
        const bytes = readContent(result?.content, FEISHU_CHUNK_BYTES);
        read += bytes.length;
        if (read > size || result?.done !== (read === size)) throw new Error('设备未返回完整的导出文件');
        finished = result.done;
        yield bytes;
        check();
      }
    } finally {
      if (!finished) await this.abortFeishuTransfer(connection, transferId);
    }
  }

  private broadcastAppend(sessionId: string, messages: SessionMessage[], replace = false, throughSeq?: number) {
    const payload: SessionAppendPayload = { sessionId, messages, replace };
    if (throughSeq !== undefined) payload.throughSeq = throughSeq;
    this.broadcast({ name: 'session.append', payload }, sessionId);
  }

  /** Metadata is global; append and history invalidation are scoped to subscribers. */
  private broadcast(msg: { name: string; payload: any }, sessionId?: string) {
    const data = JSON.stringify(envelope(msg.name, msg.payload));
    for (const c of this.clients) {
      if (c.ws.readyState === WebSocket.OPEN && (sessionId === undefined || c.subscriptions.has(sessionId))) c.ws.send(data);
    }
  }

  broadcastDevices() {
    const devices = this.db.listDevices().map(d => ({ ...d, online: this.nodes.has(d.id) }));
    this.broadcast({ name: 'device.list', payload: { devices } });
  }
}

export { allowedHost };

function sameOrigin(origin: string, host: string | undefined) {
  try { const url = new URL(origin); return ['http:', 'https:'].includes(url.protocol) && url.host === host; } catch { return false; }
}
