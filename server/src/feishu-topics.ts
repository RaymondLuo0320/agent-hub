import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { exportBasename } from '../../shared/feishu-export.ts';
import { CodexHandoffRejected, CodexSettingsRejected, codexSettingValue, type CodexTurnSettings, DoubaoDeliveryError, OrcaWriterBusyError, publicMessage, type SessionMessage, type SessionMeta } from '../../shared/types.ts';
import type { HubDB } from './db.ts';
import { FeishuLegacyFrameError, NodeCommandNotDispatchedError, type Hub, type SessionChange } from './hub.ts';
import { button, card, field, sessionResultCard, sessionTopicCard, type FeishuScope, type FeishuEvent, type FeishuTransport } from './feishu.ts';
import { FeishuFeedback, promptKey, unwrapDesktopInput } from './feishu-feedback.ts';
import { FeishuRecall, feishuEventRetention } from './feishu-recall.ts';
import { FeishuInputs } from './feishu-inputs.ts';
import { recentLimit } from './history.ts';
import { isFeishuTextSession, isHistoryOnlyAgent, isReadOnlySession } from './session-capabilities.ts';

type Mode = 'active' | 'paused' | 'unbound';
type Topic = {
  id: string; session_id: string; chat: string; dm_chat: string | null; root: string | null; thread: string | null;
  mode: Mode; revision: number; sent_revision: number; created_attempt: number | null; epoch: number;
  root_card: string | null; root_revision: number | null;
  retry_at: number; failures: number; uncertain: number; preview: string; receipt: string; live_status: string | null;
  preview_seq: number | null; preview_digest: string | null; last_result_seq: number;
};
type TopicPost = {
  id: number; topic_id: string; seq: number | null; content: string; attempt_at: number | null;
  retry_at: number; failures: number; uuid: string; kind: 'text' | 'replay' | 'result' | 'file';
  file_key: string | null; file_digest: string | null; file_export_id: string | null; result_preview_digest: string | null;
  queue_after: number | null;
};
type Replay = {
  text: string;
  sources: { seq: number; role: 'user' | 'assistant'; digest: string }[];
};
type ReplaySource = Replay['sources'][number];
type ReplayRequest = {
  queueAfter: number; task: Promise<void>;
  interests?: Set<number>;
};
type CodexChoice = {
  chat: string; menu: string; root: string; epoch: number; generation: string; expires: number;
  command: string; pickEffort: boolean;
};
type QueuedText = Pick<TopicPost, 'id' | 'seq' | 'content'>;

const rootDedupe = 50 * 60_000;
const replayBodyBudget = 90 * 1024;
const replayBurst = 4;
const postOrder = 'COALESCE(queue_after,id),id';
const statusNames = { running: '运行中', idle: '空闲', waiting_input: '等待输入', done: '完成', error: '失败' } as const;
const outcomeNames = { success: '已完成', failure: '执行失败', cancellation: '已停止', unverifiable: '结果未确认' } as const;
const codexQueueGuidance = '请先检查 Codex 原会话和排队消息，避免重复发送。';
const hermesGuidance = '请先使用 /recent 确认正确的 Hermes 会话和对话记录，再决定是否重发。';
const isHermesGuidanceCard = (elements: unknown) =>
  Array.isArray(elements) && elements.length === 2 && elements[0]?.text?.content === outcomeNames.unverifiable &&
  elements[1]?.text?.content === hermesGuidance;
const textDigest = (text: string) => createHash('sha256').update(text).digest('hex');
const safeReplyText = (text: string) => text.replace(/</g, '\uff1c').replace(/>/g, '\uff1e');
const dialoguePrefix = (text: string) => text.slice(0, 12_000).replace(/[\ud800-\udbff]$/, '');
const publicPromptText = (message: SessionMessage, text = unwrapDesktopInput(message.text) ?? message.text) =>
  message.kind === 'user' && message.role === 'user' && text.trim() && publicMessage(message) &&
    publicMessage({ ...message, text }) ? text : undefined;
const livePromptText = (text: string) => `[用户]\n${safeReplyText(dialoguePrefix(text))}`;
const replaySection = (message: SessionMessage) => {
  const text = message.role === 'user' ? publicPromptText(message)
    : message.role === 'assistant' && message.kind === 'assistant' ? publicMessage(message)?.text : undefined;
  if (text !== undefined) return `[最近对话 · ${message.role === 'user' ? '用户' : '助手'}]\n${safeReplyText(dialoguePrefix(text))}`;
};
// The reply API embeds serialized text in a JSON string, so count both layers of escaping.
const replayBodyBytes = (text: string) => Buffer.byteLength(JSON.stringify({ content: JSON.stringify({ text }) }));
const fileCommand = (text: string) => /^\/file(?:\s|$)/i.test(text.trim());
type DeliverableEvent = Exclude<FeishuEvent, { kind: 'recall' }>;
type TextEvent = Extract<FeishuEvent, { kind: 'text' }>;
const isFileRequest = (event: FeishuEvent) =>
  event.kind === 'text' && !event.attachments?.length && fileCommand(event.text);
type SessionTarget = { session: SessionMeta; generation?: string; exportId?: string };
const legacyReceipts = ['设备已将消息排队。', '设备已接受消息。'] as const;

export class FeishuTopics {
  private db: HubDB;
  private hub: Pick<Hub, 'sendToSession' | 'stopSession'> &
    Partial<Pick<Hub, 'readFeishuExport' | 'streamFeishuExport' | 'writeFeishuImport' | 'writeFeishuImportStream' |
      'hermesFeishuExportId' | 'codexModels' | 'checkCodexHandoff' | 'sendViaCodexHandoff' | 'watchTopic' | 'trimHistory' | 'readHistory' | 'answerInput'>>;
  private inputs: FeishuInputs;
  private transport: FeishuTransport;
  private feedback: FeishuFeedback;
  private recall: FeishuRecall;
  private scope: string;
  private readonly collaborationRoom: boolean;
  readonly chat: string;
  private flushing = false;
  private commands = new Map<string, { task: Promise<void>; count: number }>();
  private hermesExports = new Map<string, { epoch: number; id: string }>();
  private replays = new Map<string, ReplayRequest>();
  private replayWaiters = new Map<number, () => void>();
  private replayedDialogue = new Map<string, Map<number, ReplaySource>>();
  private cleanAt = 0;
  private codexChoices = new Map<string, CodexChoice>();
  private authorized: () => boolean;

  constructor(db: HubDB, hub: FeishuTopics['hub'], transport: FeishuTransport, cfg: FeishuScope, authorized = () => true) {
    this.authorized = authorized;
    this.db = db;
    this.hub = hub;
    this.transport = transport;
    this.chat = cfg.owner;
    this.collaborationRoom = !!cfg.collaborationRoom;
    this.scope = `dm:${cfg.appId}:${cfg.tenant ?? ''}:${cfg.owner}` + (cfg.bindingId ? ':' + cfg.bindingId : '');
    this.inputs = new FeishuInputs(transport, id => {
      const row = this.find(id);
      if (row?.mode === 'active' && row.root && row.dm_chat) return { root: row.root, chat: row.dm_chat };
    }, (id, input, answers) => hub.answerInput!(id, input, answers));
    this.feedback = new FeishuFeedback(transport, this.db.db, this.scope);
    this.recall = new FeishuRecall(this.db.db, this.scope);
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_topics (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        chat TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        root TEXT, thread TEXT, dm_chat TEXT,
        mode TEXT NOT NULL DEFAULT 'active',
        epoch INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        sent_revision INTEGER NOT NULL DEFAULT 0,
        created_attempt INTEGER, root_card TEXT, root_revision INTEGER, retry_at INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        uncertain INTEGER NOT NULL DEFAULT 0,
        preview TEXT NOT NULL DEFAULT '', receipt TEXT NOT NULL DEFAULT '', live_status TEXT,
        preview_seq INTEGER, preview_digest TEXT, last_result_seq INTEGER NOT NULL DEFAULT 0,
        UNIQUE(scope, chat, session_id), UNIQUE(scope, chat, root), UNIQUE(scope, chat, thread)
      );
      CREATE TABLE IF NOT EXISTS feishu_codex_handoffs (
        topic_id TEXT PRIMARY KEY REFERENCES feishu_topics(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL, generation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_codex_settings (
        topic_id TEXT PRIMARY KEY REFERENCES feishu_topics(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL, generation TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_events (
        scope TEXT NOT NULL, event_id TEXT NOT NULL, seen_at INTEGER NOT NULL,
        PRIMARY KEY (scope, event_id)
      );
      CREATE INDEX IF NOT EXISTS feishu_events_age ON feishu_events(seen_at);
      CREATE TABLE IF NOT EXISTS feishu_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL REFERENCES feishu_topics(id) ON DELETE CASCADE,
        seq INTEGER, content TEXT NOT NULL, uuid TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', file_key TEXT, file_digest TEXT, file_export_id TEXT,
        result_preview_digest TEXT, queue_after INTEGER,
        attempt_at INTEGER, retry_at INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS feishu_posts_by_topic ON feishu_posts(topic_id,id);
      CREATE TABLE IF NOT EXISTS feishu_replay_interests (
        post_id INTEGER NOT NULL REFERENCES feishu_posts(id) ON DELETE CASCADE, inbound_id INTEGER NOT NULL,
        PRIMARY KEY(post_id,inbound_id)
      );
      CREATE INDEX IF NOT EXISTS feishu_replay_interest_owner ON feishu_replay_interests(inbound_id);
    `);
    const columns = this.db.db.pragma('table_info(feishu_topics)') as { name: string }[];
    if (!columns.some(column => column.name === 'dm_chat')) {
      this.db.db.exec('ALTER TABLE feishu_topics ADD COLUMN dm_chat TEXT');
    }
    if (!columns.some(column => column.name === 'preview_seq')) this.db.db.exec('ALTER TABLE feishu_topics ADD COLUMN preview_seq INTEGER');
    if (!columns.some(column => column.name === 'preview_digest')) this.db.db.exec('ALTER TABLE feishu_topics ADD COLUMN preview_digest TEXT');
    if (!columns.some(column => column.name === 'last_result_seq')) {
      this.db.db.exec('ALTER TABLE feishu_topics ADD COLUMN last_result_seq INTEGER NOT NULL DEFAULT 0');
    }
    const posts = this.db.db.pragma('table_info(feishu_posts)') as { name: string }[];
    if (!posts.some(column => column.name === 'kind')) this.db.db.exec("ALTER TABLE feishu_posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
    if (!posts.some(column => column.name === 'file_key')) this.db.db.exec('ALTER TABLE feishu_posts ADD COLUMN file_key TEXT');
    if (!posts.some(column => column.name === 'file_digest')) this.db.db.exec('ALTER TABLE feishu_posts ADD COLUMN file_digest TEXT');
    if (!posts.some(column => column.name === 'file_export_id')) this.db.db.exec('ALTER TABLE feishu_posts ADD COLUMN file_export_id TEXT');
    if (!posts.some(column => column.name === 'result_preview_digest')) {
      this.db.db.exec('ALTER TABLE feishu_posts ADD COLUMN result_preview_digest TEXT');
    }
    if (!posts.some(column => column.name === 'queue_after')) {
      this.db.db.exec('ALTER TABLE feishu_posts ADD COLUMN queue_after INTEGER');
    }
    this.db.db.transaction(() => {
      this.db.db.prepare(`UPDATE feishu_topics SET receipt='',revision=revision+1
        WHERE scope=? AND chat=? AND receipt IN (?,?)`).run(this.scope, this.chat, ...legacyReceipts);
      const remove = this.db.db.prepare(`DELETE FROM feishu_posts WHERE
        topic_id IN (SELECT id FROM feishu_topics WHERE scope=? AND chat=?) AND (
          (kind='text' AND seq IS NULL AND content IN (?,?)) OR
          (kind='result' AND seq IS NOT NULL AND json_valid(content) AND json_extract(content,'$.body.elements[0].text.content')=?)
        )`);
      remove.run(this.scope, this.chat, ...legacyReceipts, outcomeNames.success);
    })();
    if (this.hub.watchTopic) {
      const active = this.db.db.prepare("SELECT session_id FROM feishu_topics WHERE scope=? AND chat=? AND mode='active'")
        .all(this.scope, this.chat) as Pick<Topic, 'session_id'>[];
      for (const { session_id } of active) this.hub.watchTopic(session_id, true, this.scope);
    }
  }

  private find(sessionId: string): Topic | undefined {
    return this.db.db.prepare('SELECT * FROM feishu_topics WHERE scope=? AND chat=? AND session_id=?')
      .get(this.scope, this.chat, sessionId) as Topic | undefined;
  }

  matchesRoomThread(chat: string, root: string | undefined, thread: string | undefined) {
    if (!this.collaborationRoom || !this.authorized() || !thread || typeof thread !== 'string' ||
        (root != null && typeof root !== 'string')) return false;
    return !!this.db.db.prepare("SELECT 1 FROM feishu_topics WHERE scope=? AND chat=? AND dm_chat=? AND mode='active' AND root IS NOT NULL AND thread=? AND (? IS NULL OR root=?)")
      .get(this.scope, this.chat, chat, thread, root ?? null, root ?? null);
  }

  codexBinding(chat: string, root: string, thread: string) {
    const row = this.db.db.prepare(`SELECT * FROM feishu_topics WHERE scope=? AND chat=? AND dm_chat=?
      AND mode='active' AND root=? AND thread=?`).get(this.scope, this.chat, chat, root, thread) as Topic | undefined;
    const session = row && this.db.getSession(row.session_id);
    if (!row || !session || session.agent !== 'codex' || isReadOnlySession(session)) return;
    return { session: session.id, identity: JSON.stringify([row.id, row.epoch, root, thread,
      session.id, session.deviceId, session.localId, session.cwd, this.db.historyGeneration(session.id)]) };
  }

  refreshDeviceCards(deviceId: string) {
    this.db.db.prepare(`UPDATE feishu_topics SET revision=revision+1
      WHERE scope=? AND chat=? AND mode='active'
        AND session_id IN (SELECT id FROM sessions WHERE device_id=?)`).run(this.scope, this.chat, deviceId);
  }

  threadLink(sessionId: string): string | undefined {
    const row = this.find(sessionId);
    if (row?.mode !== 'active' || !row.root || !row.dm_chat || !row.thread) return;
    // Match the root message_app_link returned by Feishu CLI, including both client spellings.
    const params = new URLSearchParams({
      open_chat_id: row.dm_chat, open_thread_id: row.thread,
      openchatid: row.dm_chat, openthreadid: row.thread, thread_position: '-1',
    });
    return `https://applink.feishu.cn/client/thread/open?${params}`;
  }

  info(sessionId: string) {
    const row = this.find(sessionId);
    const pending = row && this.db.db.prepare(`SELECT failures FROM feishu_posts WHERE topic_id=? ORDER BY ${postOrder} LIMIT 1`)
      .get(row.id) as Pick<TopicPost, 'failures'> | undefined;
    const state = !row || row.mode === 'unbound' ? 'unbound' : row.mode === 'paused' ? 'paused'
      : row.uncertain ? 'needs_attention' : row.failures || pending?.failures ? 'retrying' : !row.root ? 'pending'
        : pending || row.sent_revision < row.revision ? 'syncing' : 'active';
    return { state, chatId: row?.dm_chat ?? undefined, rootMessageId: row?.root ?? undefined };
  }

  setMode(sessionId: string, mode: Mode) {
    if (mode === 'active' && !this.authorized()) return null;
    if (!this.db.getSession(sessionId)) return null;
    if (mode === 'active') {
      this.db.db.prepare(`INSERT INTO feishu_topics(id,scope,chat,session_id) VALUES (?,?,?,?)
        ON CONFLICT(scope,chat,session_id) DO UPDATE SET mode='active', epoch=epoch+1, revision=revision+1, retry_at=0
        WHERE mode <> 'active'`).run(randomUUID(), this.scope, this.chat, sessionId);
    } else {
      const released = this.db.db.transaction(() => {
        this.db.db.prepare(`UPDATE feishu_topics SET mode=?, epoch=epoch+1, preview='', preview_seq=NULL, preview_digest=NULL,
          receipt='', live_status=NULL, revision=revision+1
          WHERE scope=? AND chat=? AND session_id=? AND mode<>?`).run(mode, this.scope, this.chat, sessionId, mode);
        const row = this.find(sessionId);
        if (row) {
          this.db.db.prepare('DELETE FROM feishu_codex_settings WHERE topic_id=?').run(row.id);
          this.db.db.prepare('DELETE FROM feishu_codex_handoffs WHERE topic_id=?').run(row.id);
        }
        return row && this.db.db.prepare('DELETE FROM feishu_posts WHERE topic_id=?').run(row.id).changes;
      })();
      const row = this.find(sessionId);
      if (row) {
        this.replays.delete(row.id);
        this.hermesExports.delete(row.id);
        this.feedback.clearTopic(row.id);
      }
      this.replayedDialogue.delete(sessionId);
      this.inputs.sync(sessionId, []);
      if (released) this.hub.trimHistory?.(sessionId);
    }
    this.hub.watchTopic?.(sessionId, mode === 'active', this.scope);
    return this.info(sessionId);
  }

  unbindAll() {
    const rows = this.db.db.prepare("SELECT session_id FROM feishu_topics WHERE scope=? AND mode='active'")
      .all(this.scope) as Pick<Topic, 'session_id'>[];
    for (const row of rows) this.setMode(row.session_id, 'unbound');
  }

  async open(sessionId: string, replay = true, inbound?: number) {
    const existing = this.find(sessionId);
    const session = this.db.getSession(sessionId);
    if (!session || (inbound !== undefined && !this.recall.active(inbound))) return null;
    if (!this.setMode(sessionId, 'active')) return null;
    const row = this.find(sessionId);
    if (row && (replay || isReadOnlySession(session))) {
      const task = this.requestReplay(row, inbound);
      if (task && inbound !== undefined) {
        // Cancel the command's wait independently of the shared device read.
        const withdrawn = Promise.withResolvers<void>();
        this.replayWaiters.set(inbound, withdrawn.resolve);
        try { await Promise.race([task, withdrawn.promise]); }
        finally { this.replayWaiters.delete(inbound); }
      } else await task;
    }
    else if (row && !existing) this.enqueue(row.id, this.collaborationRoom
      ? '已连接原会话。请在此话题内发送 /群状态 检查连接。若未开通群消息权限，请先 @机器人。'
      : '会话已就绪。请在这个话题内发送第一条消息。', randomUUID());
    return this.info(sessionId);
  }

  private requestReplay(row: Topic, inbound?: number) {
    const interests = inbound === undefined ? undefined : new Set([inbound]);
    if (!this.hub.readHistory) {
      this.db.db.transaction(() =>
        this.enqueueReplay(row.id, this.db.recentDialogue(row.session_id, 4, 24), undefined, interests))();
      return;
    }
    const existing = this.replays.get(row.id);
    if (existing) {
      if (inbound === undefined) existing.interests = undefined;
      else existing.interests?.add(inbound);
      return existing.task;
    }
    // Anchor replay ahead of posts received during the read, without moving existing jobs or their UUIDs.
    const queued = this.db.db.prepare(`SELECT id,seq,content FROM feishu_posts
      WHERE topic_id=? AND kind='text' AND seq IS NOT NULL ORDER BY id`).all(row.id) as (QueuedText & { seq: number })[];
    const { tail } = this.db.db.prepare('SELECT MAX(id) AS tail FROM feishu_posts WHERE topic_id=?')
      .get(row.id) as { tail: number | null };
    const queueAfter = tail ?? 0;
    const overlaps = new Map<number, { id: number; role?: string; digest?: string }[]>();
    const recordSource = (post: QueuedText & { seq: number }) => {
      const source = this.queuedTextSource(row.session_id, post);
      const candidates = overlaps.get(post.seq) ?? [];
      candidates.push({ id: post.id, role: source?.role, digest: source ? textDigest(source.text) : undefined });
      overlaps.set(post.seq, candidates);
    };
    // Keep the source as it was before the device read can replace legacy-only evidence.
    for (const post of queued) recordSource(post);
    const generation = this.db.historyGeneration(row.session_id);
    const isCurrent = () => {
      const current = this.find(row.session_id);
      return this.replays.get(row.id) === request && current?.id === row.id &&
        current.mode === 'active' && current.epoch === row.epoch;
    };
    const request: ReplayRequest = { queueAfter, interests, task: Promise.resolve().then(async () => {
      if (!isCurrent()) return;
      const page = await this.hub.readHistory!(row.session_id);
      if (!isCurrent()) return;
      const currentGeneration = this.db.historyGeneration(row.session_id);
      if ((currentGeneration !== undefined && page.generation !== currentGeneration) ||
          (generation !== undefined && generation !== currentGeneration)) {
        throw new Error('The history generation changed during replay');
      }
      const messages = page.messages.filter(message => message.sessionId === row.session_id && replaySection(message) !== undefined);
      this.db.db.transaction(() => {
        // Fresh live replies cannot be sent while the read is pending. Insert replay sections between them.
        const late = this.db.db.prepare(`SELECT id,seq,content FROM feishu_posts
          WHERE topic_id=? AND id>? AND kind='text' AND seq IS NOT NULL ORDER BY seq,id`)
          .all(row.id, queueAfter) as (QueuedText & { seq: number })[];
        for (const post of late) recordSource(post);
        // A live append and the device read may disagree. The cache replaces only legacy-only evidence.
        this.db.cacheDialogue(messages);
        const remove = this.db.db.prepare('DELETE FROM feishu_posts WHERE id=?');
        const sections = new Map<number, SessionMessage[]>();
        let anchor = queueAfter;
        let next = 0;
        for (const message of messages) {
          while (next < late.length && late[next].seq < message.seq) {
            anchor = Math.max(anchor, late[next++].id);
          }
          const digest = textDigest(message.text);
          const stored = this.db.readMessages(row.session_id, message.seq - 1, 1)[0];
          const current = stored?.seq === message.seq && stored.kind === stored.role ? stored : undefined;
          const currentDigest = current ? textDigest(current.text) : undefined;
          const currentMatches = message.role === current?.role && digest === currentDigest;
          let covered = false;
          for (const prior of overlaps.get(message.seq) ?? []) {
            if (current && prior.role === current.role && prior.digest === currentDigest) covered = true;
            else if (!page.offline && !page.cached) remove.run(prior.id);
          }
          if (!currentMatches || covered) continue;
          const section = sections.get(anchor) ?? [];
          section.push(message);
          sections.set(anchor, section);
        }
        if (page.offline) {
          const notice = messages.length ? '设备离线，以下为已缓存的最近对话。' : '设备离线，暂无已缓存的公开对话。';
          this.enqueue(row.id, notice, randomUUID(), { queueAfter, interests: request.interests });
        }
        if (!messages.length && !page.offline) this.enqueueReplay(row.id, [], queueAfter, request.interests);
        for (const [after, section] of sections) this.enqueueReplay(row.id, section, after, request.interests);
        this.hub.trimHistory?.(row.session_id);
      })();
      if (this.replays.get(row.id) === request) this.replays.delete(row.id);
    }).catch(() => {
      if (isCurrent()) this.db.db.transaction(() =>
        this.enqueue(row.id, '暂时无法读取最近对话，请重试。', randomUUID(), { queueAfter, interests: request.interests }))();
      if (this.replays.get(row.id) === request) this.replays.delete(row.id);
    }).finally(() => {
      if (this.replays.get(row.id) === request) this.replays.delete(row.id);
    }) };
    this.replays.set(row.id, request);
    return request.task;
  }

  private rememberReplayedDialogue(sessionId: string, sources: Replay['sources']) {
    // A history read can reach beyond the live poll. Remember only sources that poll can still deliver.
    const throughSeq = this.db.getSession(sessionId)?.lastSeq ?? 0;
    const dialogue = this.replayedDialogue.get(sessionId) ?? new Map<number, ReplaySource>();
    for (const source of sources) {
      if (source.seq > throughSeq) dialogue.set(source.seq, source);
    }
    const retained = [...dialogue].filter(([seq]) => seq > throughSeq).sort(([a], [b]) => a - b).slice(-recentLimit);
    if (retained.length) this.replayedDialogue.set(sessionId, new Map(retained));
    else this.replayedDialogue.delete(sessionId);
  }

  private forgetReplayedThrough(sessionId: string, throughSeq: number) {
    const dialogue = this.replayedDialogue.get(sessionId);
    if (dialogue) {
      for (const seq of dialogue.keys()) if (seq <= throughSeq) dialogue.delete(seq);
      if (!dialogue.size) this.replayedDialogue.delete(sessionId);
    }
  }

  private enqueueReplay(topicId: string, messages: SessionMessage[], queueAfter?: number, interests?: Set<number>) {
    let chunk: Replay = { text: '', sources: [] };
    let hasSections = false;
    const enqueueChunk = () => this.enqueue(topicId, JSON.stringify(chunk), randomUUID(), { kind: 'replay', queueAfter, interests });
    for (const message of messages) {
      const role = message.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const section = replaySection(message);
      if (section === undefined) continue;
      hasSections = true;
      const combined = chunk.text ? `${chunk.text}\n\n${section}` : section;
      if (chunk.sources.length && replayBodyBytes(combined) > replayBodyBudget) {
        enqueueChunk();
        chunk = { text: section, sources: [] };
      } else {
        chunk.text = combined;
      }
      chunk.sources.push({ seq: message.seq, role, digest: textDigest(message.text) });
    }
    if (chunk.sources.length) enqueueChunk();
    if (!hasSections) this.enqueue(topicId, '暂无可加入话题的公开对话。', randomUUID(), { queueAfter, interests });
  }

  observe(change: SessionChange) {
    const row = this.find(change.id);
    if (!row) return;
    if (change.rewritten) this.inputs.sync(change.id, []);
    if (row.mode === 'active' && change.inputs) this.inputs.sync(change.id, change.inputs);
    const replacementSeq = change.cause === 'replacement' ? this.db.getSession(row.session_id)?.lastSeq ?? 0 : undefined;
    if (replacementSeq !== undefined) {
      this.replays.delete(row.id);
      this.replayedDialogue.delete(change.id);
      if (change.rewritten) {
        this.hermesExports.delete(row.id);
        this.recall.invalidateTarget(row.id);
      }
    }
    if (row.mode !== 'active') {
      if (replacementSeq !== undefined && replacementSeq < row.last_result_seq) {
        this.db.db.prepare('UPDATE feishu_topics SET last_result_seq=? WHERE id=?').run(replacementSeq, row.id);
      }
      return;
    }
    const live = change.state;
    const liveStatus = live?.pendingInput?.length ? 'waiting_input' : live?.running ? 'running' : null;
    const progress = change.cause === 'update' ? (change.progress ?? [])
      .filter(message => message.role === 'assistant' && message.kind === 'assistant' && message.text.trim())
      .sort((a, b) => a.seq - b.seq) : [];
    const prompts = change.cause === 'update' ? (change.prompts ?? [])
      .filter(message => message.role === 'user' && message.kind === 'user') : [];
    const promptSession = prompts.length ? this.db.getSession(row.session_id) : undefined;
    const target = promptSession ? this.recallTarget(promptSession) : undefined;
    const now = Date.now();
    const replayed = this.replayedDialogue.get(change.id);
    const results = change.cause === 'update' ? [...(change.results ?? [])].sort((a, b) => a.seq - b.seq) : [];
    const syntheticResult = change.cause === 'update' ? change.syntheticResult : undefined;
    this.db.db.transaction(() => {
      if (replacementSeq !== undefined) {
        // A replacement can reconnect unchanged or rewind the provider cursor.
        // Keep existing live evidence only if the exact public source is still present.
        const rewound = replacementSeq < row.last_result_seq;
        const keepPreview = row.preview_seq !== null && this.assistantMatches(row.session_id, row.preview_seq, row.preview_digest);
        this.db.db.prepare(`UPDATE feishu_topics SET revision=revision+1,
          preview=?, preview_seq=?, preview_digest=?, live_status=?, last_result_seq=MIN(last_result_seq,?) WHERE id=?`)
          .run(keepPreview ? row.preview : '', keepPreview ? row.preview_seq : null, keepPreview ? row.preview_digest : null,
            liveStatus, replacementSeq, row.id);
        const pending = this.db.db.prepare("SELECT * FROM feishu_posts WHERE topic_id=? AND kind='result'").all(row.id) as TopicPost[];
        const remove = this.db.db.prepare('DELETE FROM feishu_posts WHERE id=?');
        for (const post of pending) {
          if (!this.isHermesGuidance(post) && (change.rewritten || rewound || !this.resultPreviewMatches(row.session_id, post))) {
            remove.run(post.id);
          }
        }
        if (change.rewritten) {
          this.db.db.prepare("DELETE FROM feishu_posts WHERE topic_id=? AND (kind='replay' OR (kind='text' AND seq IS NOT NULL))")
            .run(row.id);
        }
        if (change.generationChanged || (change.rewritten && isHistoryOnlyAgent(this.db.getSession(row.session_id)?.agent ?? ''))) {
          this.db.db.prepare("DELETE FROM feishu_posts WHERE topic_id=? AND kind='file'").run(row.id);
        }
        return;
      }
      const last = progress.at(-1);
      if (progress.length || results.length || syntheticResult || live !== undefined || !change.prompts?.length) {
        this.db.db.prepare(`UPDATE feishu_topics SET revision=revision+1,
          preview=COALESCE(?,preview), preview_seq=COALESCE(?,preview_seq), preview_digest=COALESCE(?,preview_digest),
          live_status=CASE WHEN ? THEN ? ELSE live_status END WHERE id=?`)
          .run(last?.text.slice(0, 1200) ?? null, last?.seq ?? null, last ? textDigest(last.text) : null,
            live !== undefined ? 1 : 0, liveStatus, row.id);
      }
      const events = [
        ...[...prompts, ...progress].map(message => ({ seq: message.seq, message })),
        ...results.map(result => ({ seq: result.seq, result, synthetic: false })),
        ...(syntheticResult ? [{ seq: syntheticResult.seq, result: syntheticResult, synthetic: true }] : []),
      ].sort((a, b) => a.seq - b.seq);
      let latest = row.preview_seq === null ? undefined : { seq: row.preview_seq, digest: row.preview_digest };
      let sentSeq = row.last_result_seq;
      for (const event of events) {
        if ('message' in event) {
          const { message, seq } = event;
          const covered = replayed?.get(seq);
          if (message.role === 'user') {
            const delegated = unwrapDesktopInput(message.text);
            if (target && this.recall.consumePrompt(row.id, row.epoch, target, seq, promptKey(message.text),
              delegated === undefined ? null : promptKey(delegated), now)) continue;
            const text = publicPromptText(message, delegated ?? message.text);
            if (text !== undefined && (covered?.role !== 'user' || covered.digest !== textDigest(message.text))) {
              this.enqueue(row.id, livePromptText(text), randomUUID(), { seq });
            }
          } else {
            latest = { seq, digest: textDigest(message.text) };
            if (covered?.role !== 'assistant' || covered.digest !== latest.digest) {
              this.enqueue(row.id, message.text.slice(0, 12_000), randomUUID(), { seq });
            }
          }
        } else if (event.synthetic || event.seq > sentSeq) {
          // A turn without a JSONL write can share its boundary with the next turn.
          if (!event.synthetic) sentSeq = event.seq;
          const { startSeq, seq, outcome } = event.result;
          if (outcome === 'success' && latest && latest.seq >= startSeq && latest.seq <= seq &&
            this.assistantMatches(row.session_id, latest.seq, latest.digest)) continue;
          const session = this.db.getSession(row.session_id);
          if (!session) continue;
          const guidance = event.synthetic && syntheticResult?.agent === 'hermes' && outcome === 'unverifiable' ? hermesGuidance : '';
          // Seq can be reused after rewind. Only retries of the same queued card share a UUID.
          const uuid = randomUUID();
          if (this.transport.replyCard) {
            const result = sessionResultCard(session.title || session.localId, outcomeNames[outcome], guidance);
            this.enqueue(row.id, JSON.stringify(result), uuid, { kind: 'result' });
          } else {
            this.enqueue(row.id, `${outcomeNames[outcome]}${guidance ? `。${guidance}` : ''}`, uuid);
          }
        }
      }
      if (sentSeq > row.last_result_seq) this.db.db.prepare('UPDATE feishu_topics SET last_result_seq=? WHERE id=?').run(sentSeq, row.id);
    })();
    if (change.cause === 'replacement') {
      this.hub.trimHistory?.(row.session_id);
      this.feedback.clearTopic(row.id);
      return;
    }
    if (replayed) {
      const throughSeq = (change.prompts ?? []).reduce((seq, prompt) => Math.max(seq, prompt.seq),
        Math.max(this.db.getSession(change.id)?.lastSeq ?? 0, progress.at(-1)?.seq ?? 0, results.at(-1)?.seq ?? 0));
      this.forgetReplayedThrough(change.id, throughSeq);
    }
    const feedbackEvents = [
      ...(change.prompts ?? []).map(prompt => ({ kind: 'prompt' as const, seq: prompt.seq, text: prompt.text })),
      ...progress.map(message => ({ kind: 'progress' as const, seq: message.seq })),
      ...results.filter(result => result.seq > row.last_result_seq)
        .map(result => ({ kind: 'result' as const, seq: result.seq, startSeq: result.startSeq })),
    ].sort((a, b) => a.seq - b.seq);
    for (const event of feedbackEvents) {
      if (event.kind === 'prompt') this.feedback.user(row.id, row.epoch, event.seq, event.text);
      else if (event.kind === 'result') this.feedback.finishTurn(row.id, row.epoch, event.startSeq, event.seq);
      else this.feedback.responding(row.id, row.epoch, event.seq);
    }
    if (syntheticResult) this.feedback.finishTurn(row.id, row.epoch, syntheticResult.startSeq, syntheticResult.seq, true);
  }

  async flush(now = Date.now()) {
    if (!this.authorized()) return;
    this.feedback.sweep(now);
    this.recall.sweep(now, this.transport, event => { void this.recallInbound(event, now); });
    for (const id of this.recall.pendingNotices(now)) void this.notifyRecall(id);
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const sessionId of this.replayedDialogue.keys()) {
        this.forgetReplayedThrough(sessionId, this.db.getSession(sessionId)?.lastSeq ?? Infinity);
      }
      const due = this.db.db.prepare(`SELECT * FROM feishu_topics WHERE scope=? AND chat=? AND mode='active'
        AND uncertain=0 AND sent_revision<revision AND retry_at<=? ORDER BY retry_at,id LIMIT 8`).all(this.scope, this.chat, now) as Topic[];
      await Promise.all(due.map(row => this.publish(row, now)));
      const pending = this.db.db.prepare(`SELECT t.* FROM feishu_topics t WHERE t.scope=? AND t.chat=? AND t.mode='active'
        AND t.root IS NOT NULL AND EXISTS (SELECT 1 FROM feishu_posts p WHERE p.topic_id=t.id AND p.retry_at<=?
          AND p.id=(SELECT id FROM feishu_posts WHERE topic_id=t.id ORDER BY ${postOrder} LIMIT 1))
        ORDER BY t.id LIMIT 8`).all(this.scope, this.chat, now) as Topic[];
      await Promise.all(pending.map(row => this.publishPosts(row, now)));
      await this.inputs.flush(now);
    } finally { this.flushing = false; }
  }

  private async publish(candidate: Topic, now: number) {
    const row = this.find(candidate.session_id);
    if (!row || row.mode !== 'active') return;
    const session = this.db.getSession(row.session_id);
    if (!session) return;
    if (!row.root && row.created_attempt !== null && now - row.created_attempt >= rootDedupe) {
      this.db.db.prepare('UPDATE feishu_topics SET uncertain=1 WHERE id=?').run(row.id);
      return;
    }
    const device = this.db.listDevices().find(d => d.id === session.deviceId)?.name ?? session.deviceId;
    const status = this.inputs.waiting(row.session_id) ? 'waiting_input' : row.live_status ?? session.status;
    const label = status === 'idle' && session.outcome ? outcomeNames[session.outcome] : statusNames[status as keyof typeof statusNames] ?? '未知';
    const canStop = !isHistoryOnlyAgent(session.agent) && session.originator !== 'Codex Desktop' && session.controls?.stop !== false
      && (status === 'running' || status === 'waiting_input');
    const rootCard = sessionTopicCard(session, device, label, row.preview, row.receipt, canStop, this.collaborationRoom);
    try {
      let root = row.root, thread = row.thread, dmChat = row.dm_chat;
      let sentRevision = row.revision;
      if (root) {
        await this.transport.updateRoot(root, rootCard);
      } else {
        // Retries reuse the same body. Keep replaceable transcript text out of it.
        const initial = sessionTopicCard(session, device, label, '', '', false, this.collaborationRoom);
        const initialRevision = row.preview || row.receipt || canStop ? row.revision - 1 : row.revision;
        this.db.db.prepare(`UPDATE feishu_topics SET created_attempt=?,root_card=?,root_revision=?
          WHERE id=? AND created_attempt IS NULL`).run(now, JSON.stringify(initial), initialRevision, row.id);
        const created = await this.transport.createRoot(row.root_card ? JSON.parse(row.root_card) : initial, row.id);
        root = created.root; thread = created.thread ?? null; dmChat = created.chat;
        sentRevision = row.root_revision ?? initialRevision;
      }
      this.db.db.prepare(`UPDATE feishu_topics SET root=?,thread=?,dm_chat=?,sent_revision=?,retry_at=0,failures=0,root_card=NULL,root_revision=NULL WHERE id=?`)
        .run(root, thread, dmChat, sentRevision, row.id);
    } catch {
      const retry = Math.min(300_000, 1000 * 2 ** Math.min(9, row.failures));
      this.db.db.prepare('UPDATE feishu_topics SET failures=failures+1,retry_at=? WHERE id=?').run(now + retry, row.id);
    }
  }

  private postKey(row: Topic, id: string) {
    return createHash('sha256').update(row.id).update('\0').update(id).digest('hex').slice(0, 36);
  }

  private enqueue(topicId: string, text: string, uuid: string,
    { seq, kind = 'text', queueAfter, exportId, interests }:
      { seq?: number; kind?: TopicPost['kind']; queueAfter?: number; exportId?: string; interests?: Set<number> } = {}) {
    const post = this.db.db.prepare('INSERT INTO feishu_posts(topic_id,seq,content,uuid,kind,queue_after,file_export_id) VALUES (?,?,?,?,?,?,?)')
      .run(topicId, seq ?? null, text, uuid, kind, queueAfter ?? null, exportId ?? null);
    if (interests) {
      const add = this.db.db.prepare('INSERT INTO feishu_replay_interests(post_id,inbound_id) VALUES (?,?)');
      for (const id of interests) add.run(post.lastInsertRowid, id);
    }
  }

  private hermesExportId(row: Topic) {
    const requested = this.hermesExports.get(row.id);
    const verified = this.hub.hermesFeishuExportId?.(row.session_id);
    return requested?.epoch === row.epoch && requested.id === verified ? verified : undefined;
  }

  private assistantMessage(sessionId: string, seq: number) {
    const message = this.db.readMessages(sessionId, seq - 1, 1)[0];
    if (message?.seq === seq && message.kind === 'assistant' && message.role === 'assistant') return message;
  }

  private assistantMatches(sessionId: string, seq: number, digest: string | null) {
    const source = digest && this.assistantMessage(sessionId, seq);
    return !!source && textDigest(source.text) === digest;
  }

  private queuedTextSource(sessionId: string, post: QueuedText) {
    if (post.seq === null) return;
    const message = this.db.readMessages(sessionId, post.seq - 1, 1)[0];
    if (message?.seq !== post.seq) return;
    const prefix = message.text.slice(0, 12_000);
    if (message.kind === 'assistant' && message.role === 'assistant' &&
        (post.content === prefix || post.content === `[最近对话 · 助手]\n${prefix}`)) return message;
    const prompt = publicPromptText(message);
    if (prompt !== undefined && (post.content === livePromptText(prompt) ||
      (prompt === message.text && (post.content === prefix || post.content === `[最近对话 · 用户]\n${prefix}`)))) return message;
  }

  private resultPreviewMatches(sessionId: string, post: TopicPost) {
    if (post.seq === null) {
      // Without a history source, keep only an outcome and optional fixed guidance.
      try {
        const elements = JSON.parse(post.content)?.body?.elements;
        return Array.isArray(elements) && (elements.length === 1 || isHermesGuidanceCard(elements));
      } catch { return false; }
    }
    return this.assistantMatches(sessionId, post.seq, post.result_preview_digest);
  }

  private isHermesGuidance(post: TopicPost) {
    if (post.seq !== null || !post.content.includes(hermesGuidance)) return false;
    try { return isHermesGuidanceCard(JSON.parse(post.content)?.body?.elements); }
    catch { return false; }
  }

  private checkedReplay(sessionId: string, post: TopicPost): Replay | undefined {
    let replay: Replay;
    try { replay = JSON.parse(post.content); }
    catch { return; }
    if (!replay?.sources?.length || typeof replay.text !== 'string') return;
    const sections: string[] = [];
    for (const source of replay.sources) {
      const message = this.db.readMessages(sessionId, source.seq - 1, 1)[0];
      if (message?.seq !== source.seq || message.role !== source.role || message.kind !== source.role ||
        textDigest(message.text) !== source.digest) return;
      const section = replaySection(message);
      if (section === undefined) return;
      sections.push(section);
    }
    // Do not publish old queued bodies that still contain a raw Desktop envelope.
    if (replay.text === sections.join('\n\n')) return replay;
  }

  private async publishPosts(row: Topic, now: number) {
    const first = this.db.db.prepare(`SELECT * FROM feishu_posts WHERE topic_id=? ORDER BY ${postOrder} LIMIT 1`);
    for (let i = 0; i < replayBurst; i++) {
      const next = first.get(row.id) as TopicPost | undefined;
      if (!next || next.retry_at > now || (i > 0 && next.kind !== 'replay')) return;
      const replay = this.replays.get(row.id);
      if (replay && (next.queue_after ?? next.id) > replay.queueAfter) return;
      if (!await this.publishPost(row, next, now)) return;
    }
  }

  private async publishPost(row: Topic, next: TopicPost, now: number) {
    const current = () => {
      const topic = this.find(row.session_id);
      return topic?.id === row.id && topic.epoch === row.epoch && topic.mode === 'active' && topic.root === row.root
        && (next.kind !== 'file' || !!this.db.db.prepare('SELECT 1 FROM feishu_posts WHERE id=? AND uuid=?').get(next.id, next.uuid));
    };
    if (!current()) return;
    const remove = () => {
      if (this.db.db.prepare('DELETE FROM feishu_posts WHERE id=?').run(next.id).changes) {
        this.hub.trimHistory?.(row.session_id);
      }
    };
    // Never re-post after the provider's deduplication window or publish displaced history.
    if (next.attempt_at !== null && now - next.attempt_at >= rootDedupe) { remove(); return next.kind === 'replay'; }
    const replay = next.kind === 'replay' ? this.checkedReplay(row.session_id, next) : undefined;
    if (next.kind === 'replay') {
      if (!replay) { remove(); return true; }
    } else if (next.kind === 'result') {
      if (!this.resultPreviewMatches(row.session_id, next)) { remove(); return; }
    } else if (next.seq !== null && !this.queuedTextSource(row.session_id, next)) { remove(); return; }
    this.db.db.prepare('UPDATE feishu_posts SET attempt_at=COALESCE(attempt_at,?) WHERE id=?').run(now, next.id);
    try {
      let result: Awaited<ReturnType<FeishuTransport['reply']>>;
      if (next.kind === 'result') {
        if (!this.transport.replyCard) return void remove();
        result = await this.transport.replyCard(row.root!, JSON.parse(next.content), next.uuid);
      } else if (next.kind === 'file') {
        if (!this.canTransferFile() || !this.transport.replyFile) return void remove();
        const session = this.db.getSession(row.session_id);
        const generation = this.db.historyGeneration(row.session_id);
        let retired = false;
        const canExport = () => {
          if (retired || !current()) return false;
          const live = this.db.getSession(row.session_id);
          if (!session || !live || this.db.historyGeneration(row.session_id) !== generation || live.deviceId !== session.deviceId
            || live.agent !== session.agent || live.localId !== session.localId || live.cwd !== session.cwd) {
            retired = true;
            remove();
            return false;
          }
          if (live.agent === 'hermes' && (!next.file_export_id || next.file_export_id !== this.hermesExportId(row))) {
            retired = true;
            remove();
            return false;
          }
          if (!isHistoryOnlyAgent(live.agent) || isFeishuTextSession(live)) return true;
          retired = true;
          this.replaceFileWithError(next, '此会话不再支持文件导出。');
          return false;
        };
        if (!canExport()) return;
        const key = next.file_key ?? await this.uploadExport(row.session_id, next, canExport);
        if (!key || !canExport()) return;
        if (!next.file_key) {
          this.db.db.prepare('UPDATE feishu_posts SET file_key=? WHERE id=?').run(key, next.id);
        }
        result = await this.transport.replyFile(row.root!, key, next.uuid);
      } else {
        result = await this.transport.reply(row.root!, replay?.text ?? safeReplyText(next.content), next.uuid);
      }
      if (current() && result && result.thread) this.db.db.prepare('UPDATE OR IGNORE feishu_topics SET thread=? WHERE id=? AND thread IS NULL')
        .run(result.thread, row.id);
      // A cancelled or replaced replay no longer owns coverage, even if its in-flight reply succeeded.
      if (current() && replay &&
        this.db.db.prepare('SELECT 1 FROM feishu_posts WHERE id=? AND uuid=?').get(next.id, next.uuid)) {
        this.rememberReplayedDialogue(row.session_id, replay.sources);
        const queued = this.db.db.prepare(`SELECT id,seq,content FROM feishu_posts
          WHERE topic_id=? AND kind='text' AND seq=? AND attempt_at IS NULL`);
        const removeLive = this.db.db.prepare('DELETE FROM feishu_posts WHERE id=?');
        // A successful replay now covers exactly matching live posts that arrived while it waited.
        for (const source of replay.sources) {
          for (const post of queued.all(row.id, source.seq) as QueuedText[]) {
            const matched = this.queuedTextSource(row.session_id, post);
            if (matched?.role === source.role && textDigest(matched.text) === source.digest) removeLive.run(post.id);
          }
        }
      }
      remove();
      return next.kind === 'replay';
    } catch {
      if (next.kind === 'file' && next.failures >= 2) {
        if (current()) this.replaceFileWithError(next, '文件投递未确认。请先检查话题和应用的文件资源权限，再决定是否重试。');
        return;
      }
      const retry = Math.min(300_000, 1000 * 2 ** Math.min(9, next.failures));
      this.db.db.prepare('UPDATE feishu_posts SET failures=failures+1,retry_at=? WHERE id=?').run(now + retry, next.id);
    }
  }

  private canTransferFile() {
    return !!this.transport.replyFile && (
      (!!this.transport.uploadFilePath && (!!this.hub.streamFeishuExport || !!this.hub.readFeishuExport)) ||
      (!!this.transport.uploadFile && !!this.hub.readFeishuExport));
  }

  private async uploadExport(sessionId: string, next: TopicPost, canExport: () => boolean): Promise<string | undefined> {
    const { content: name } = next;
    const hub = this.hub;
    let tempDir: string | undefined;
    try {
      let digest: string;
      let upload: () => Promise<string>;
      try {
        if (this.transport.uploadFilePath) {
          tempDir = await mkdtemp(join(tmpdir(), 'agenthub-feishu-'));
          if (!canExport()) return;
          const payload = join(tempDir, 'payload');
          const hash = createHash('sha256');
          const source = hub.streamFeishuExport?.(sessionId, name, canExport)
            ?? (async function* () { yield await hub.readFeishuExport!(sessionId, name, canExport); })();
          const hashed = async function* () {
            for await (const chunk of source) {
              if (!canExport()) throw new Error('Attachment target changed');
              hash.update(chunk);
              yield chunk;
            }
          };
          await pipeline(Readable.from(hashed(), { objectMode: false }), createWriteStream(payload, { flags: 'wx', mode: 0o600 }));
          digest = hash.digest('hex');
          upload = () => this.transport.uploadFilePath!(name, payload);
        } else {
          const bytes = await hub.readFeishuExport!(sessionId, name, canExport);
          digest = createHash('sha256').update(bytes).digest('hex');
          upload = () => this.transport.uploadFile!(name, bytes);
        }
      } catch {
        if (canExport()) this.replaceFileWithError(next, '未能读取导出文件。请检查设备是否在线、是否启用导出，以及文件名。');
        return;
      }
      if (!canExport()) return;
      if (next.file_digest && next.file_digest !== digest) {
        this.replaceFileWithError(next, '导出文件已改变。请确认文件后重新发送请求。');
        return;
      }
      this.db.db.prepare('UPDATE feishu_posts SET file_digest=? WHERE id=?').run(digest, next.id);
      return await upload();
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private replaceFileWithError(next: TopicPost, message: string) {
    this.db.db.transaction(() => {
      const uuid = randomUUID();
      if (this.db.db.prepare(`UPDATE feishu_posts SET kind='text',content=?,uuid=?,attempt_at=NULL,retry_at=0,failures=0,file_digest=NULL,file_key=NULL,file_export_id=NULL
        WHERE id=? AND uuid=?`).run(message, uuid, next.id, next.uuid).changes) {
        this.recall.replacePost(next.topic_id, next.uuid, uuid);
      }
    })();
  }

  claim(eventId: string, now = Date.now()) {
    if (now >= this.cleanAt) {
      this.cleanAt = now + 60_000;
      this.db.db.prepare('DELETE FROM feishu_events WHERE seen_at<?').run(now - feishuEventRetention);
    }
    // Remember ignored events too: redelivery after a bind or resume cannot authorize them retroactively.
    return this.db.db.prepare('INSERT OR IGNORE INTO feishu_events(scope,event_id,seen_at) VALUES(?,?,?)')
      .run(this.scope, eventId, now).changes > 0;
  }

  trackDm(event: TextEvent) {
    return this.recall.register(event, Date.now());
  }

  isInboundCurrent(id: number) {
    return this.recall.active(id);
  }

  private cancelQueuedReplay(inbound: number) {
    const retired = this.db.db.prepare(`DELETE FROM feishu_posts WHERE id IN (
      SELECT post_id FROM feishu_replay_interests own WHERE own.inbound_id=? AND NOT EXISTS (
        SELECT 1 FROM feishu_replay_interests other WHERE other.post_id=own.post_id AND other.inbound_id<>?
      )
    ) RETURNING topic_id`).all(inbound, inbound) as { topic_id: string }[];
    this.db.db.prepare('DELETE FROM feishu_replay_interests WHERE inbound_id=?').run(inbound);
    return retired;
  }

  private recallInbound(event: { chat: string; message: string }, now: number) {
    const { item, retired } = this.db.db.transaction(() => {
      const item = this.recall.mark(event, now);
      if (item?.topic && item.uuid !== null) {
        this.db.db.prepare('DELETE FROM feishu_posts WHERE topic_id=? AND uuid=?').run(item.topic, item.uuid);
        if (item.owns_receipt) {
          this.db.db.prepare("UPDATE feishu_topics SET receipt='',revision=revision+1 WHERE id=? AND epoch=? AND receipt<>''")
            .run(item.topic, item.epoch);
        }
      }
      return { item, retired: item && this.cancelQueuedReplay(item.id) };
    })();
    if (item) {
      this.replayWaiters.get(item.id)?.();
      for (const [topic, request] of this.replays) {
        if (request.interests?.delete(item.id) && !request.interests.size) this.replays.delete(topic);
      }
      if (this.hub.trimHistory && retired?.length) {
        const session = this.db.db.prepare('SELECT session_id FROM feishu_topics WHERE scope=? AND id=?');
        for (const topic of new Set(retired.map(row => row.topic_id))) {
          const row = session.get(this.scope, topic) as Pick<Topic, 'session_id'> | undefined;
          if (row) this.hub.trimHistory(row.session_id);
        }
      }
    }
    if (!item || item.topic === null || item.epoch === null) return;
    this.feedback.recall(item.topic, item.epoch, item.message);
    this.recall.abortImport(item.id);
    if (item.state === 'accepted' || item.state === 'unknown') return this.notifyRecall(item.id);
  }

  private recallTarget(session: SessionMeta, generation = this.db.historyGeneration(session.id)) {
    return textDigest(JSON.stringify([session.id, session.deviceId, session.agent, session.localId,
      session.createdAt, session.cwd, generation]));
  }

  private async notifyRecall(id: number) {
    const item = this.recall.claimNotice(id);
    if (!item) return;
    const originalTopic = () => this.db.db.prepare(`SELECT * FROM feishu_topics WHERE id=? AND scope=? AND chat=?
      AND mode='active' AND dm_chat=? AND root=? AND epoch=?`).get(
      item.topic, this.scope, this.chat, item.chat, item.root, item.epoch) as Topic | undefined;
    const row = originalTopic();
    if (!row) { this.recall.finishNotice(id); return; }
    const unconfirmed = '已收到飞书撤回，但无法确认 Agent 是否收到撤回通知。没有发送停止指令，请在此会话中确认。';
    const finish = (text: string) => {
      this.db.db.transaction(() => {
        if (originalTopic()) this.enqueue(row.id, text, this.postKey(row, `recall:${item.message}`));
        this.recall.finishNotice(id);
      })();
    };
    if (item.notice === 'interrupted') { finish(unconfirmed); return; }
    if (item.state === 'unknown') {
      finish('已收到飞书撤回，但无法确认原消息是否已到达 Agent。没有发送停止指令，请在此会话中确认。');
      return;
    }
    const session = this.db.getSession(row.session_id);
    const generation = this.db.historyGeneration(row.session_id);
    if (session && item.target === 'handoff:' + this.recallTarget(session, generation)) {
      finish('已收到飞书撤回。交接模式不会为撤回自动启动任务，请在原会话确认。');
      return;
    }
    if (!session || isReadOnlySession(session) || item.target !== this.recallTarget(session, generation)) {
      finish('已收到飞书撤回，但原会话已变更或无法续聊，未向 Agent 发送撤回通知。');
      return;
    }
    // Hermes starts a separate run and clears the previous export before checking writer availability.
    if (session.agent === 'hermes' && (session.status === 'running' || session.status === 'waiting_input'
      || this.hub.hermesFeishuExportId?.(session.id))) {
      finish('已收到飞书撤回。为了不影响正在执行的 Hermes 任务或可回传的文件，未自动发送撤回通知。请在此话题中确认。');
      return;
    }
    const time = new Date(item.sending_at ?? item.seen_at).toISOString();
    const newer = this.recall.newerSends(item);
    // The unmodified prompt carries no provider message ID. Give clues, not a guess about its turn.
    const notice = `[飞书撤回通知] 用户撤回了一条飞书消息。AgentHub 尝试转发该消息的时间为 ${time}（UTC）；` +
      `此后 AgentHub 又尝试转发了同一话题中的 ${newer} 条较新的飞书消息。只有能独立确认目标时，才忽略它或停止仅由它触发的未完成操作。` +
      '无法确认时不要中断任何工作。不要影响其他消息、删除记录或文件，也不要回滚已完成的操作。';
    let delivery: 'accepted' | 'queued';
    try {
      delivery = generation
        ? await this.hub.sendToSession(row.session_id, notice, 'feishu', generation)
        : await this.hub.sendToSession(row.session_id, notice, 'feishu');
    } catch {
      finish(unconfirmed);
      return;
    }
    if (delivery !== 'accepted' && delivery !== 'queued') {
      finish(unconfirmed);
      return;
    }
    this.recall.finishNotice(id);
  }

  private codexHandoff(row: Topic) {
    const ticket = this.db.db.prepare('SELECT generation FROM feishu_codex_handoffs WHERE topic_id=? AND epoch=?')
      .get(row.id, row.epoch) as { generation: string } | undefined;
    return ticket?.generation;
  }

  private async prepareCodexHandoff(row: Topic, session: SessionMeta, isCurrent: () => boolean) {
    const generation = this.db.historyGeneration(session.id);
    if (!session.controls?.codexHandoff || !generation || !this.hub.checkCodexHandoff || !this.hub.sendViaCodexHandoff) {
      return '此会话暂不可交接。请确认设备在线并打开原话题。';
    }
    try { await this.hub.checkCodexHandoff(session.id, generation); }
    catch (error) {
      if (session.originator === 'codex_work_desktop' && error instanceof CodexHandoffRejected && !this.codexHandoff(row)) {
        return error.message + ' 也可以直接在话题发送文字或附件，桌面端占用时会按原会话设置排队。';
      }
      return error instanceof CodexHandoffRejected || error instanceof NodeCommandNotDispatchedError
        ? error.message : '设备未确认会话可以交接。请在桌面端确认任务已结束，再点击接续。';
    }
    if (!isCurrent() || this.db.historyGeneration(session.id) !== generation) return;
    this.db.db.prepare(`INSERT INTO feishu_codex_handoffs(topic_id,epoch,generation) VALUES (?,?,?)
      ON CONFLICT(topic_id) DO UPDATE SET epoch=excluded.epoch,generation=excluded.generation`)
      .run(row.id, row.epoch, generation);
    const content = session.originator === 'codex_work_desktop' ? '文字或附件' : '文字';
    return `可以尝试接续。直接在此话题发送${content}，设备会再次检查写入权。任务结束后会释放会话。发送 /返回桌面 可关闭飞书交接。`;
  }

  private selectedCodex(row: Topic) {
    return this.db.db.prepare(`SELECT generation, model, effort FROM feishu_codex_settings WHERE topic_id=? AND epoch=?`)
      .get(row.id, row.epoch) as (CodexTurnSettings & { generation: string }) | undefined;
  }

  private async codexMenu(row: Topic, generation: string, eventId: string, title: string, detail: string,
    choices: { label: string; command: string; pickEffort?: boolean }[], isCurrent: () => boolean) {
    if (!row.root || !row.dm_chat || !this.transport.replyCard) return false;
    const entries = choices.map(choice => ({ ...choice, token: randomUUID() }));
    try {
      const result = await this.transport.replyCard(row.root,
        card(title, [field(detail), ...entries.map(item => button(item.label, 'codexChoice', item.token))]),
        this.postKey(row, eventId + ':codex-menu'));
      if (!result?.message || !isCurrent()) return false;
      const now = Date.now();
      for (const [key, choice] of this.codexChoices) if (choice.expires <= now) this.codexChoices.delete(key);
      for (const item of entries) {
        if (this.codexChoices.size >= 512) this.codexChoices.delete(this.codexChoices.keys().next().value!);
        this.codexChoices.set(item.token, { chat: row.dm_chat, menu: result.message, root: row.root,
          epoch: row.epoch, generation, expires: now + 10 * 60_000,
          command: item.command, pickEffort: !!item.pickEffort });
      }
      return true;
    } catch { return false; }
  }

  private async configureCodex(row: Topic, session: SessionMeta, text: string, isCurrent: () => boolean,
    eventId: string, pickEffort = false) {
    const [operation, value, effort, ...rest] = text.trim().split(/\s+/u);
    const help = '设置模型和强度：/模型 模型ID 强度。只改当前强度：/强度 强度。停止覆盖：/模型 默认。';
    if (operation === '/模型' && value === '默认' && !effort) {
      this.db.db.prepare('DELETE FROM feishu_codex_settings WHERE topic_id=? AND epoch=?').run(row.id, row.epoch);
      return '已取消飞书覆盖。后续消息沿用 Codex 会话当前设置。';
    }
    if (session.agent !== 'codex' || !session.controls?.model || !this.hub.codexModels) {
      return '此会话不支持从飞书设置模型与推理强度。Codex 桌面端管理的会话请在桌面端设置。';
    }
    const generation = this.db.historyGeneration(session.id);
    if (!generation) return '设备还没有确认会话，请稍后再试。';
    const selected = this.selectedCodex(row);
    if (rest.length || (operation === '/强度' && effort)) return help;
    let models;
    try { models = await this.hub.codexModels(session.id, generation); }
    catch (error) {
      return error instanceof NodeCommandNotDispatchedError ? error.message
        : '未能读取设备上的 Codex 模型目录，请检查设备连接后重试。';
    }
    if (!isCurrent() || generation !== this.db.historyGeneration(session.id)) return;
    if (!models.length) return '设备未返回可选模型。';
    const current = selected?.generation === generation ? selected : undefined;
    if (!value) {
      const summary = current ? `飞书当前覆盖：${current.model} · ${current.effort}` : '当前使用 Codex 会话设置。';
      const menu = models.slice(0, 12).map(m => ({ label: m.model, command: `/模型 ${m.model}`, pickEffort: true }));
      if (current) menu.push({ label: '沿用会话设置', command: '/模型 默认', pickEffort: false });
      if (await this.codexMenu(row, generation, eventId, '选择 Codex 模型', summary + '\n' + help, menu, isCurrent)) return;
      const choices = models.slice(0, 25).map(m => `${m.model} · ${m.efforts.join(' / ')}（默认 ${m.defaultEffort}）`);
      return [summary, ...choices, help].join('\n');
    }
    if (operation === '/强度' && !current) return '请先选择模型。' + help;
    const model = models.find(m => m.model === (operation === '/强度' ? current?.model : value));
    if (!model) return '此模型不在设备目录中。发送 /模型 查看可用项。';
    if (pickEffort) {
      const menu = model.efforts.slice(0, 12).map(level => ({ label: level,
        command: `/模型 ${model.model} ${level}` }));
      if (await this.codexMenu(row, generation, eventId, '选择推理强度', model.model, menu, isCurrent)) return;
      return `${model.model} 支持以下强度：${model.efforts.join(' / ')}。发送 /模型 ${model.model} 强度 完成设置。`;
    }
    const level = operation === '/强度' ? value : effort ?? model.defaultEffort;
    if (!codexSettingValue(level) || !model.efforts.includes(level)) {
      return `${model.model} 支持以下强度：${model.efforts.join(' / ')}。`;
    }
    this.db.db.prepare(`INSERT INTO feishu_codex_settings(topic_id,epoch,generation,model,effort) VALUES (?,?,?,?,?)
      ON CONFLICT(topic_id) DO UPDATE SET epoch=excluded.epoch,generation=excluded.generation,
        model=excluded.model,effort=excluded.effort`).run(row.id, row.epoch, generation, model.model, level);
    return `下次从此话题发送消息时使用 ${model.model} · ${level}。`;
  }

  private async sendInbound(row: Topic, id: number, session: SessionMeta, text: string, generation?: string, exportId?: string) {
    const selected = this.selectedCodex(row);
    if (selected && (session.agent !== 'codex' || selected.generation !== this.db.historyGeneration(session.id))) {
      throw new CodexSettingsRejected('会话已变化。请重新选择模型，或发送 /模型 默认。消息未发送。');
    }
    const handoff = this.codexHandoff(row);
    // Recall notifications can start a new turn. For handed-off messages, keep
    // the receipt but require the owner to handle recall without reopening the thread.
    const recallTarget = this.recallTarget(session);
    this.recall.sending(id, handoff ? 'handoff:' + recallTarget : recallTarget, Date.now(), promptKey(text), session.lastSeq);
    try {
      const settings = selected && { model: selected.model, effort: selected.effort };
      const delivery = handoff
        ? await this.hub.sendViaCodexHandoff!(session.id, handoff, text, settings)
        : selected
        ? await this.hub.sendToSession(session.id, text, 'feishu', selected.generation, undefined,
          settings)
        : exportId
        ? await this.hub.sendToSession(session.id, text, 'feishu', generation, exportId)
        : generation ? await this.hub.sendToSession(session.id, text, 'feishu', generation)
          : await this.hub.sendToSession(session.id, text, 'feishu');
      if (delivery !== 'accepted' && delivery !== 'queued') throw new Error('Inbound delivery is unknown');
      this.recall.settle(id, 'accepted');
      return delivery;
    } catch (error) {
      if (error instanceof NodeCommandNotDispatchedError || error instanceof OrcaWriterBusyError ||
          error instanceof CodexSettingsRejected || error instanceof CodexHandoffRejected) this.recall.notDispatched(id);
      else this.recall.settle(id, 'unknown');
      throw error;
    } finally {
      if (!this.recall.active(id)) void this.notifyRecall(id);
    }
  }

  private macDesktop(session: SessionMeta) {
    return session.agent === 'codex' && session.originator === 'Codex Desktop' &&
      this.db.listDevices().some(d => d.id === session.deviceId && d.platform === 'darwin');
  }

  private confirmDelivery(row: Topic, session: SessionMeta, delivery: 'accepted' | 'queued', eventId: string) {
    this.db.db.prepare("UPDATE feishu_topics SET receipt='',revision=revision+1 WHERE id=? AND receipt<>''").run(row.id);
    if (session.agent === 'codex' && (session.originator === 'codex_work_desktop' ||
        (session.originator === 'Codex Desktop' && delivery === 'queued'))) {
      this.enqueue(row.id, delivery === 'queued'
        ? '消息已排入 Codex 原会话，等待桌面端执行。无需重发。'
        : 'Codex 已在原会话开始执行。', this.postKey(row, eventId));
    }
  }

  dispatch(event: FeishuEvent, now = Date.now()): Promise<void> | undefined {
    if (!this.authorized()) return;
    if (event.kind === 'recall') return this.recallInbound(event, now);
    const thread = event.kind === 'text' ? event.thread : undefined;
    if (event.kind === 'text' && !thread) {
      if (event.attachments?.length) this.claim(event.eventId, now);
      return;
    }
    if (event.kind === 'action' && event.action === 'select') return;
    if (!this.claim(event.eventId, now)) return;
    if (event.kind === 'action' && event.action === 'answer') return this.inputs.answer(event);
    let choice: CodexChoice | undefined;
    if (event.kind === 'action' && event.action === 'codexChoice') {
      choice = event.token && this.codexChoices.get(event.token) || undefined;
      if (!choice || choice.expires < now || choice.chat !== event.chat || choice.menu !== event.root) return;
    }
    const root = choice?.root ?? event.root;
    const row = this.db.db.prepare(`SELECT * FROM feishu_topics WHERE scope=? AND chat=? AND dm_chat=? AND mode='active'
      AND root IS NOT NULL AND (root=? OR (? IS NULL AND thread=?)) AND (thread IS NULL OR ? IS NULL OR thread=?)`)
      .get(this.scope, this.chat, event.chat, root ?? null, root ?? null, thread ?? null,
        thread ?? null, thread ?? null) as Topic | undefined;
    const session = row && this.db.getSession(row.session_id);
    if (!row || !session) return;
    if (this.collaborationRoom && event.kind === 'text' && !event.attachments?.length && event.text.trim() === '/群状态') {
      this.enqueue(row.id, '已收到你的群消息，本话题已连接原会话。本次检查未向 Codex 提交任务。', this.postKey(row, event.eventId));
      return;
    }
    if (choice && (choice.epoch !== row.epoch || choice.generation !== this.db.historyGeneration(row.session_id))) return;
    const already = this.commands.get(row.id);
    if (already && already.count >= 32) return;
    const inbound = event.kind === 'text' ? this.recall.register(event, now, {
      topic: row.id, epoch: row.epoch, root: row.root!, uuid: this.postKey(row, event.eventId),
    }) : undefined;
    if (event.kind === 'text' && inbound === undefined) return;
    if (thread && row.thread === null && !this.db.db.prepare('UPDATE OR IGNORE feishu_topics SET thread=? WHERE id=? AND thread IS NULL')
      .run(thread, row.id).changes) return;
    const fileRequest = isFileRequest(event);
    const feedback = event.kind === 'text' && !isReadOnlySession(session) && !fileRequest
      ? this.feedback.receive(row.id, row.epoch, event.message, event.text, now) : undefined;
    const target: SessionTarget | undefined = event.kind === 'text' &&
        (event.attachments?.length || fileRequest || isHistoryOnlyAgent(session.agent))
      ? { session, generation: this.db.historyGeneration(row.session_id),
          ...(fileRequest && session.agent === 'hermes' && { exportId: this.hermesExportId(row) }) } : undefined;
    const queue = already ?? { count: 0, task: Promise.resolve() };
    queue.count++;
    queue.task = queue.task.then(() => this.deliver(row, event, feedback, target, inbound, choice)).catch(() => { this.feedback.finish(feedback); })
      .finally(() => { if (--queue.count === 0) this.commands.delete(row.id); });
    this.commands.set(row.id, queue);
    return queue.task;
  }

  private async deliver(row: Topic, event: DeliverableEvent, feedback: ReturnType<FeishuFeedback['receive']>,
    target: SessionTarget | undefined, inbound: number | undefined, choice?: CodexChoice) {
    const isCurrent = () => {
      const current = this.find(row.session_id);
      return this.authorized() && current?.mode === 'active' && current.id === row.id && current.epoch === row.epoch && current.root === row.root
        && (inbound === undefined || this.recall.active(inbound))
        && (!choice || choice.generation === this.db.historyGeneration(row.session_id));
    };
    if (!isCurrent()) { this.feedback.finish(feedback); return; }
    const fileRequest = event.kind === 'text' && isFileRequest(event);
    if (fileRequest && (!target || this.db.historyGeneration(row.session_id) !== target.generation)) return;
    if (event.kind === 'action' && event.action === 'replay') {
      await this.requestReplay(row);
      return;
    }
    const session = this.db.getSession(row.session_id);
    if (session?.agent === 'codex') {
      const command = event.kind === 'action' && event.action === 'codexHandoff' ? '/接续原会话'
        : event.kind === 'text' && !event.attachments?.length ? event.text.trim() : '';
      if (command === '/接续原会话' || command === '/返回桌面') {
        this.feedback.finish(feedback);
        let reply: string | undefined;
        if (command === '/接续原会话') reply = await this.prepareCodexHandoff(row, session, isCurrent);
        else {
          this.db.db.prepare('DELETE FROM feishu_codex_handoffs WHERE topic_id=? AND epoch=?').run(row.id, row.epoch);
          reply = '已关闭飞书交接。正在执行的任务结束后将释放会话。';
        }
        if (reply && isCurrent()) this.enqueue(row.id, reply, this.postKey(row, event.eventId));
        return;
      }
    }
    const handoff = this.codexHandoff(row);
    if (handoff && session?.originator !== 'codex_work_desktop' && event.kind === 'text' && event.attachments?.length) {
      this.feedback.finish(feedback);
      this.enqueue(row.id, '交接续聊仅支持文字。请尝试发送文字或发送 /返回桌面。', this.postKey(row, event.eventId));
      return;
    }
    const modelCommand = choice?.command ?? (event.kind === 'action' && event.action === 'codexSettings' ? '/模型'
      : session?.agent === 'codex' && event.kind === 'text' && !event.attachments?.length && /^\/(模型|强度)(?:\s|$)/u.test(event.text.trim())
        ? event.text : undefined);
    if (session && modelCommand) {
      this.feedback.finish(feedback);
      const reply = await this.configureCodex(row, session, modelCommand, isCurrent, event.eventId, choice?.pickEffort);
      if (reply && isCurrent()) this.enqueue(row.id, reply, this.postKey(row, event.eventId));
      return;
    }
    const configuredText = session?.agent === 'codex' && session.controls?.model && this.selectedCodex(row) &&
      event.kind === 'text' && !event.attachments?.length;
    if (!session || (isHistoryOnlyAgent(session.agent) && isReadOnlySession(session)) ||
      (event.kind === 'text' && !fileRequest && !handoff && !configuredText && isReadOnlySession(session))) {
      this.feedback.finish(feedback);
      if (session) this.enqueue(row.id, session.agent === 'hermes'
        ? `此会话只读。${hermesGuidance}`
        : '此会话只读。可使用会话卡上的“查看最近对话”。', this.postKey(row, event.eventId));
      return;
    }
    if (isHistoryOnlyAgent(session.agent) && event.kind === 'action') {
      this.enqueue(row.id, '此会话不支持远程停止。', this.postKey(row, event.eventId));
      return;
    }
    if (fileRequest) {
      const name = event.text.trim().slice(5).trim();
      const uuid = this.postKey(row, event.eventId);
      if (exportBasename(name) && this.canTransferFile()) {
        const exportId = target?.exportId;
        if (session.agent === 'hermes' && (!exportId || exportId !== this.hermesExportId(row))) {
          this.enqueue(row.id, '此话题没有已确认的 Hermes 附件轮次可供回传。', uuid);
        } else this.enqueue(row.id, name, uuid, { kind: 'file', exportId });
      } else {
        this.enqueue(row.id, '请输入 /file 文件名。仅可发送设备已导出的单个文件。', uuid);
      }
      return;
    }
    if (event.kind === 'text' && event.attachments?.length && target) {
      await this.deliverAttachments(row, event, feedback, target, isCurrent, inbound!);
      return;
    }
    let receipt: string;
    try {
      if (event.kind === 'action') {
        await this.hub.stopSession(row.session_id);
        receipt = '设备已确认停止请求。';
      } else {
        let generation: string | undefined;
        if (isHistoryOnlyAgent(session.agent)) {
          if (!target?.generation || isReadOnlySession(target.session) || session.cwd !== target.session.cwd ||
              target.generation !== this.db.historyGeneration(row.session_id)) throw new Error('Session target changed');
          generation = target.generation;
        }
        this.feedback.sending(feedback, session.lastSeq);
        const delivery = await this.sendInbound(row, inbound!, session, event.text, generation);
        this.feedback.accepted(feedback);
        if (isCurrent()) this.confirmDelivery(row, session, delivery, event.eventId);
        return;
      }
    } catch (error) {
      this.feedback.finish(feedback);
      receipt = error instanceof CodexHandoffRejected ? error.message + ' 消息未发送。'
        : handoff && error instanceof NodeCommandNotDispatchedError ? error.message
        : error instanceof OrcaWriterBusyError || error instanceof CodexSettingsRejected ? error.message
        : session.originator === 'codex_work_desktop' || this.macDesktop(session) ? '操作未确认。' + codexQueueGuidance
        : session.agent === 'antigravity' ? '投递未确认。请先在 Antigravity 桌面端原会话核对，避免重复发送。'
        : session.agent === 'doubao-work' ? (error instanceof DoubaoDeliveryError ? error.message : '投递未确认，请先在豆包工作原会话核对，避免重复发送。')
        : session.agent === 'hermes' ? `操作未确认。${hermesGuidance}` : '操作未确认；请先检查设备状态再重试。';
    }
    if (!isCurrent()) return;
    const uuid = this.postKey(row, event.eventId);
    this.db.db.transaction(() => {
      this.recall.setReceipt(row.id, inbound);
      this.db.db.prepare('UPDATE feishu_topics SET receipt=?,revision=revision+1 WHERE id=?').run(receipt, row.id);
      this.enqueue(row.id, receipt, uuid);
    })();
  }

  private async deliverAttachments(row: Topic, event: TextEvent,
    feedback: ReturnType<FeishuFeedback['receive']>, target: SessionTarget, isCurrent: () => boolean, inbound: number) {
    const uuid = this.postKey(row, event.eventId);
    const { generation, session: original } = target;
    const currentSession = () => {
      const session = isCurrent() && this.db.getSession(row.session_id);
      if (session && !isReadOnlySession(original) && !isReadOnlySession(session) && session.deviceId === original.deviceId
        && session.localId === original.localId && session.agent === original.agent && session.cwd === original.cwd
        && this.db.historyGeneration(session.id) === generation) return session;
    };
    let sending = false;
    const signal = this.recall.importing(inbound);
    try {
      const hasSource = this.transport.downloadResource || (this.hub.writeFeishuImportStream && this.transport.streamResource);
      if (!generation || !hasSource || !(this.hub.writeFeishuImportStream || this.hub.writeFeishuImport)) {
        throw new Error('Attachment import is unavailable');
      }
      const paths: string[] = [];
      let exportDir: string | undefined;
      let exportId: string | undefined;
      for (const attachment of event.attachments!) {
        if (!currentSession()) throw new Error('Attachment target changed');
        let result;
        if (this.hub.writeFeishuImportStream) {
          const transport = this.transport;
          const source = transport.streamResource?.(event.message, attachment, signal)
            ?? (async function* () { yield await transport.downloadResource!(event.message, attachment, signal); })();
          result = await this.hub.writeFeishuImportStream(row.session_id, generation, attachment.name, attachment.type,
            source, () => !!currentSession());
        } else {
          const bytes = await this.transport.downloadResource!(event.message, attachment, signal);
          if (!currentSession()) throw new Error('Attachment target changed');
          result = await this.hub.writeFeishuImport!(row.session_id, generation, attachment.name, attachment.type, bytes);
        }
        paths.push(result.path);
        if (result.exportDir) ({ exportDir, exportId } = result);
      }
      const session = currentSession();
      if (!session) throw new Error('Attachment target changed');
      const prompt = [
        ...(event.text.trim() ? [event.text, ''] : []),
        '飞书附件（已保存到当前设备）：',
        ...paths.map(path => `- ${path}`),
        ...(exportDir ? ['', `需要通过飞书返回文件时，请将产物保存到：${exportDir}`] : []),
      ].join('\n');
      sending = true;
      this.feedback.sending(feedback, session.lastSeq, prompt);
      const hermesExport = session.agent === 'hermes' ? exportId : undefined;
      const delivery = await this.sendInbound(row, inbound, session, prompt, generation, hermesExport);
      if (hermesExport && isCurrent()) this.hermesExports.set(row.id, { epoch: row.epoch, id: hermesExport });
      this.feedback.accepted(feedback);
      if (isCurrent()) this.confirmDelivery(row, session, delivery, event.eventId);
    } catch (error) {
      this.feedback.finish(feedback);
      if (isCurrent()) this.enqueue(row.id, sending
        ? error instanceof CodexHandoffRejected ? `附件已保存到设备，消息未发送。${error.message}`
          : error instanceof OrcaWriterBusyError || error instanceof CodexSettingsRejected ? `附件已保存到设备。${error.message}`
          : this.macDesktop(original) ? '附件消息投递未确认。' + codexQueueGuidance
          : original.agent === 'hermes' ? `附件消息投递未确认。${hermesGuidance}`
          : '附件消息投递未确认；请先检查设备状态，再决定是否重试。'
        : error instanceof FeishuLegacyFrameError ? error.message
          : '未能导入完整附件，未向会话发送消息。请检查设备、飞书文件资源权限及飞书的附件大小限制。', uuid);
    } finally {
      this.recall.imported(inbound);
    }
  }
}
