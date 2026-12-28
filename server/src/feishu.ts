import { AppType, Client, defaultHttpInstance, Domain, EventDispatcher, type HttpInstance, type HttpRequestOptions, WSClient } from '@larksuiteoapi/node-sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { createReadStream, type ReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { addAbortSignal, Readable } from 'node:stream';
import { exportBasename } from '../../shared/feishu-export.ts';
import type { SessionMeta } from '../../shared/types.ts';
import { agentName, isHistoryOnlyAgent, isReadOnlySession } from './session-capabilities.ts';

export interface FeishuScope {
  appId: string;
  owner: string;
  ownerId?: string;
  tenant?: string;
  bindingId?: string;
  collaborationRoom?: boolean;
  peerGroup?: { chat: string; owners: Map<string, string>; idType: 'user_id' | 'open_id'; firstSeq?: number; project?: string };
}

export interface FeishuConfig extends FeishuScope {
  appSecret: string;
}

export const validId = (value: unknown, prefix: string): value is string =>
  typeof value === 'string' && value.startsWith(prefix) && /^[\w-]{3,160}$/.test(value);

export function configuredFeishu(env = process.env): FeishuConfig | undefined {
  const appId = env.FEISHU_APP_ID?.trim();
  const appSecret = env.FEISHU_APP_SECRET?.trim();
  const owner = env.FEISHU_OWNER_OPEN_ID?.trim();
  if (!validId(appId, 'cli_') || !appSecret || !validId(owner, 'ou_')) return;
  return { appId, appSecret, owner, tenant: env.FEISHU_TENANT_KEY?.trim() || undefined,
    ownerId: env.AGENTHUB_PEER_OWNER_ID?.trim() || undefined };
}

type DMEvent = { eventId: string; chat: string; ownerId?: string };
export type FeishuAttachment = { type: 'image' | 'file'; key: string; name: string };
export type FeishuEvent =
  | (DMEvent & { kind: 'text'; message: string; root?: string; thread?: string; related: boolean; text: string;
    attachments?: FeishuAttachment[]; textWithMentions?: string })
  | (DMEvent & { kind: 'action'; root: string; action: 'stop' | 'replay' | 'select' | 'answer' | 'codexSettings' | 'codexChoice' | 'codexHandoff'; token?: string; input?: string })
  | (DMEvent & { kind: 'recall'; message: string });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function mediaAttachment(content: Record<string, unknown>, fallbackName: string): FeishuAttachment | undefined {
  const { file_key: key, file_name: name } = content;
  if (!validId(key, 'file_')) return;
  return { type: 'file', key, name: exportBasename(name) ? name : fallbackName };
}

function postContent(value: unknown) {
  if (!isRecord(value)) return;
  const post = Array.isArray(value.content) ? value : Object.entries(value).find(([locale, body]) =>
    /^[a-z]{2,3}[-_][a-z]{2}$/i.test(locale) && isRecord(body) && Array.isArray(body.content))?.[1];
  if (!isRecord(post) || !Array.isArray(post.content)) return;

  const lines = typeof post.title === 'string' && post.title ? [post.title] : [];
  const withMentions = [...lines];
  const attachments: FeishuAttachment[] = [];
  for (const paragraph of post.content) {
    if (!Array.isArray(paragraph)) return;
    const fragments: string[] = [];
    const visible: string[] = [];
    for (const element of paragraph) {
      if (!isRecord(element) || typeof element.tag !== 'string') return;
      if (element.tag === 'text' || element.tag === 'a') {
        if (typeof element.text !== 'string') return;
        fragments.push(element.text);
        visible.push(element.text);
      } else if (element.tag === 'at') {
        // Keep a mention from turning the following text into a leading topic command.
        visible.push('@联系人');
      } else if (element.tag === 'img') {
        if (!validId(element.image_key, 'img_')) return;
        attachments.push({ type: 'image', key: element.image_key, name: '' });
      } else if (element.tag === 'media') {
        const attachment = mediaAttachment(element, 'video.mp4');
        if (!attachment) return;
        attachments.push(attachment);
      }
    }
    lines.push(fragments.join(''));
    withMentions.push(visible.join(''));
  }
  const text = lines.join('\n'), rendered = withMentions.join('\n');
  return { text, attachments, textWithMentions: text === rendered ? undefined : rendered };
}

// The SDK flattens schema 2.0 headers and event data before invoking handlers.
export function parseFeishuEvent(cfg: FeishuScope, type: FeishuEvent['kind'], data: any): FeishuEvent | undefined {
  if (data?.app_id !== cfg.appId || (cfg.tenant && data.tenant_key !== cfg.tenant)) return;
  const group = cfg.peerGroup;
  const sender = type === 'action' ? data.operator : data.sender?.sender_id;
  const ownerId = group?.owners.get(sender?.[group.idType]);
  if (group && (!ownerId || group.chat !== (type === 'action' ? data.context?.open_chat_id : data.message?.chat_id))) return;
  if (type === 'recall') {
    const { chat_id: chat, message_id: message, event_id: eventId } = data;
    if (!validId(chat, 'oc_') || chat.length === 3 || !validId(message, 'om_') || message.length === 3
      || !validId(eventId, '')) return;
    // Recall events do not identify a sender. Only owner-verified receive events can be routed to an agent.
    return { kind: 'recall', eventId: `recall:${eventId}`, chat, message };
  }
  if (type === 'text') {
    const m = data.message;
    if (data.sender?.sender_type !== 'user' || (!group && data.sender.sender_id?.open_id !== cfg.owner)
      || (cfg.tenant && data.sender.tenant_key && data.sender.tenant_key !== cfg.tenant)
      || m?.chat_type !== (group ? 'group' : 'p2p') || !validId(m.chat_id, 'oc_')
      || !validId(m.message_id, 'om_') || (m.root_id && !validId(m.root_id, 'om_'))
      || (m.thread_id && !validId(m.thread_id, 'omt_') && !validId(m.thread_id, 'om_'))) return;
    let text: unknown;
    let textWithMentions: string | undefined;
    let attachments: FeishuAttachment[] | undefined;
    try {
      const content: unknown = JSON.parse(m.content);
      if (!isRecord(content)) return;
      switch (m.message_type) {
        case 'text': text = content.text; break;
        case 'post': {
          const post = postContent(content);
          if (!post) return;
          ({ text, attachments, textWithMentions } = post);
          break;
        }
        case 'file':
          if (!validId(content.file_key, 'file_') || typeof content.file_name !== 'string') return;
          text = '';
          attachments = [{ type: 'file', key: content.file_key, name: content.file_name }];
          break;
        case 'image':
          if (!validId(content.image_key, 'img_')) return;
          text = '';
          attachments = [{ type: 'image', key: content.image_key, name: '' }];
          break;
        case 'media':
        case 'video':
        case 'audio': {
          const attachment = mediaAttachment(content, m.message_type === 'audio' ? 'audio.opus' : 'video.mp4');
          if (!attachment) return;
          text = '';
          attachments = [attachment];
          break;
        }
        default: return;
      }
    } catch { return; }
    if (typeof text !== 'string' || text.length > 16_000 || (!text.trim() && !attachments?.length)) return;
    return {
      kind: 'text', eventId: `message:${m.message_id}`, chat: m.chat_id, message: m.message_id, text,
      ...(ownerId && { ownerId }),
      ...(attachments?.length && { attachments }),
      ...(textWithMentions && { textWithMentions }),
      root: validId(m.root_id, 'om_') ? m.root_id : undefined,
      thread: validId(m.thread_id, 'omt_') || validId(m.thread_id, 'om_') ? m.thread_id : undefined,
      related: Boolean(m.root_id || m.thread_id || m.parent_id),
    };
  }
  const { context, operator, action } = data;
  if ((!group && operator?.open_id !== cfg.owner) || (cfg.tenant && operator?.tenant_key && operator.tenant_key !== cfg.tenant)
    || (context?.chat_type && context.chat_type !== (group ? 'group' : 'p2p'))
    || !validId(context?.open_chat_id, 'oc_') || !validId(context.open_message_id, 'om_')
    || !validId(data.event_id, '')) return;
  const value = action?.value;
  if (group && value?.command === 'codexHandoff') return;
  if (value?.command !== 'stop' && value?.command !== 'replay' && value?.command !== 'codexSettings' && value?.command !== 'codexHandoff'
    && !((value?.command === 'select' || value?.command === 'answer' || value?.command === 'codexChoice') &&
      typeof value.token === 'string' && /^[a-f\d-]{36}$/.test(value.token))) return;
  return {
    kind: 'action', eventId: `action:${data.event_id}`, chat: context.open_chat_id,
    ...(ownerId && { ownerId }),
    root: context.open_message_id, action: value.command,
    token: value.command === 'select' || value.command === 'answer' || value.command === 'codexChoice' ? value.token : undefined,
    ...(value.command === 'answer' && typeof action.input_value === 'string' && { input: action.input_value }),
  };
}

const sdkLogger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };

type SharedReceiver = (data: unknown) => Promise<boolean>;
export type AccountReceiver = (type: FeishuEvent['kind'], data: unknown) => Promise<boolean>;
export function feishuDispatcher(cfg: FeishuConfig, onEvent: (event: FeishuEvent) => void, shared?: SharedReceiver,
  accounts?: AccountReceiver) {
  const dispatcher = new EventDispatcher({ logger: sdkLogger });
  const handle = async (type: FeishuEvent['kind'], data: unknown) => {
    try {
      if (accounts && await accounts(type, data)) return;
      if (type === 'text' && shared && await shared(data)) return;
    } catch { console.error('[feishu] receive failed'); return; }
    const event = parseFeishuEvent(cfg, type, data);
    if (!event) return;
    // Rich posts must never turn a sharing command into a private Codex prompt.
    if (shared && event.kind === 'text' && event.text.trimStart().startsWith('/共享')) return;
    try { onEvent(event); } catch { console.error('[feishu] failed to queue event'); }
  };
  return dispatcher.register({
    'im.message.receive_v1': data => handle('text', data),
    'im.message.recalled_v1': data => handle('recall', data),
    'card.action.trigger': (data: unknown) => handle('action', data),
  });
}

export function startFeishu(cfg: FeishuConfig, onEvent: (event: FeishuEvent) => void, onReady?: () => void, shared?: SharedReceiver,
  accounts?: AccountReceiver) {
  const ws = new WSClient({
    appId: cfg.appId, appSecret: cfg.appSecret, domain: Domain.Feishu, logger: sdkLogger, autoReconnect: true,
    onReady: () => { console.log('[feishu] long connection ready'); onReady?.(); },
    onError: () => console.error('[feishu] long connection unavailable; check app settings and credentials'),
    onReconnecting: () => console.log('[feishu] long connection reconnecting'),
    onReconnected: () => console.log('[feishu] long connection reconnected'),
  });
  void ws.start({ eventDispatcher: feishuDispatcher(cfg, onEvent, shared, accounts) }).catch(() => console.error('[feishu] long connection failed to start'));
  return () => ws.close();
}

export type FeishuRoot = { root: string; chat: string; thread?: string };
export interface FeishuTransport {
  createRoot(card: unknown, idempotencyKey: string): Promise<FeishuRoot>;
  updateRoot(root: string, card: unknown): Promise<void>;
  reply(root: string, text: string, idempotencyKey: string): Promise<{ thread?: string } | void>;
  replyCard?(root: string, card: unknown, idempotencyKey: string): Promise<{ thread?: string; message?: string } | void>;
  uploadFile?(name: string, bytes: Buffer): Promise<string>;
  uploadFilePath?(name: string, path: string): Promise<string>;
  replyFile?(root: string, key: string, idempotencyKey: string): Promise<{ thread?: string } | void>;
  downloadResource?(message: string, attachment: FeishuAttachment, signal?: AbortSignal): Promise<Buffer>;
  streamResource?(message: string, attachment: FeishuAttachment, signal?: AbortSignal): AsyncIterable<Buffer>;
  /** Best-effort lookup; true only for a positively confirmed recall. */
  isRecalled?(chat: string, message: string): Promise<boolean>;
  addReaction?(message: string, emoji: string): Promise<string>;
  /** Resolves if the given bot reaction was removed or was already absent. */
  removeReaction?(message: string, reactionId: string): Promise<void>;
}

type ImAPI = Client['im']['v1'];
type MessageAPI = Pick<ImAPI['message'], 'create' | 'patch' | 'reply'> & Partial<Pick<ImAPI['message'], 'get'>>;
type MessageGet = ImAPI['message']['get'];
type FileAPI = Pick<Client['im']['v1']['file'], 'create'>;
type ResourceGet = Client['im']['v1']['messageResource']['get'];
type ResourceAPI = { get(request: Parameters<ResourceGet>[0], signal: AbortSignal): ReturnType<ResourceGet> };
type ReactionAPI = Pick<Client['im']['v1']['messageReaction'], 'create' | 'delete'>;
const resourceTimeoutMs = 30_000;
const fileIdleTimeoutMs = 30_000;
const recallLookupTimeoutMs = 5_000;

function abortableFeishuIM(cfg: FeishuConfig, domain: Domain | string = Domain.Feishu) {
  // The SDK does not expose cancellation for individual operations. Apply it only
  // to the matching HTTP and app token requests, without affecting other requests.
  const scope = new AsyncLocalStorage<AbortSignal>();
  const httpInstance: HttpInstance = Object.create(defaultHttpInstance);
  httpInstance.request = <T, R = T, D = unknown>(options: HttpRequestOptions<D>) => {
    const signal = scope.getStore();
    return defaultHttpInstance.request(signal ? { ...options, signal } : options) as Promise<R>;
  };
  httpInstance.post = <T, R = T, D = unknown>(url: string, body?: D, options?: HttpRequestOptions<D>) => {
    const signal = scope.getStore();
    return defaultHttpInstance.post(url, body, signal ? { ...options, signal } : options) as Promise<R>;
  };
  const im = new Client({ appId: cfg.appId, appSecret: cfg.appSecret, appType: AppType.SelfBuild,
    domain, logger: sdkLogger, httpInstance }).im.v1;
  return { im, scope };
}

export function feishuResourceAPI(cfg: FeishuConfig, domain: Domain | string = Domain.Feishu): ResourceAPI {
  const { im, scope } = abortableFeishuIM(cfg, domain);
  return { get: (request, signal) => scope.run(signal, () => im.messageResource.get(request)) };
}

export function feishuFileAPI(cfg: FeishuConfig, domain: Domain | string = Domain.Feishu, idleMs = fileIdleTimeoutMs): FileAPI {
  const httpInstance: HttpInstance = Object.create(defaultHttpInstance);
  type IdleRequestOptions = {
    signal: AbortSignal;
    timeout: 0;
    transport: { request(options: RequestOptions, receive: (response: IncomingMessage) => void): ClientRequest };
  };
  const withIdleTimeout = async <R>(send: (options: IdleRequestOptions) => Promise<R>) => {
    const controller = new AbortController();
    const { signal } = controller;
    const expire = () => controller.abort(new Error('Feishu upload timed out waiting for network activity'));
    // The socket inactivity timer starts after connection. Separately cover
    // DNS, initial TCP connection and waiting for an agent's socket.
    const connecting = setTimeout(expire, idleMs);
    const transport = {
      request(options: RequestOptions, receive: (response: IncomingMessage) => void) {
        const request = (options.protocol === 'https:' ? httpsRequest : httpRequest)(options, receive);
        request.once('socket', socket => {
          const connected = () => {
            clearTimeout(connecting);
            // Install after Axios resets the native request timeout to zero.
            queueMicrotask(() => { if (!request.destroyed) request.setTimeout(idleMs, expire); });
          };
          if (!socket.connecting) connected();
          else {
            socket.once('connect', connected);
            request.once('close', () => socket.off('connect', connected));
          }
        });
        return request;
      },
    };
    try {
      return await send({ signal, timeout: 0, transport });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(connecting);
    }
  };
  // Native HTTP avoids Axios retaining multipart data for redirection replay.
  // Both endpoint and SDK token requests use inactivity, not a wall-clock upload limit.
  httpInstance.request = <T, R = T, D = unknown>(options: HttpRequestOptions<D>) =>
    withIdleTimeout(idle => defaultHttpInstance.request({ ...options, ...idle }) as Promise<R>);
  httpInstance.post = <T, R = T, D = unknown>(url: string, body?: D, options?: HttpRequestOptions<D>) =>
    withIdleTimeout(idle => defaultHttpInstance.post(url, body, { ...options, ...idle }) as Promise<R>);
  return new Client({ appId: cfg.appId, appSecret: cfg.appSecret, appType: AppType.SelfBuild,
    domain, logger: sdkLogger, httpInstance }).im.v1.file;
}

function check(response: { code?: number }) {
  if (response.code !== 0) throw new Error(`Feishu request failed (code ${Number(response.code)})`);
}

export function reactionAlreadyAbsent(code: unknown) {
  // A previously issued reaction ID or its message can disappear before retry.
  return code === 231011 || code === 231003;
}

export class FeishuConnector implements FeishuTransport {
  private owner: string;
  private groups?: Pick<ImAPI, 'chat' | 'chatMembers'>;
  private api: MessageAPI;
  private files?: FileAPI;
  private reactions?: ReactionAPI;
  private resources?: ResourceAPI;
  private getMessage?: MessageGet;
  private downloadTimeoutMs: number;
  constructor(cfg: FeishuConfig, api?: MessageAPI, files?: FileAPI, reactions?: ReactionAPI,
    resources?: ResourceAPI, downloadTimeoutMs = resourceTimeoutMs) {
    this.owner = cfg.owner;
    const sdk = api ? undefined : abortableFeishuIM(cfg);
    this.groups = sdk?.im;
    this.api = api ?? sdk!.im.message;
    this.files = files ?? (api ? undefined : feishuFileAPI(cfg));
    this.reactions = reactions ?? sdk?.im.messageReaction;
    this.resources = resources ?? (api ? undefined : feishuResourceAPI(cfg));
    this.getMessage = sdk
      ? request => sdk.scope.run(AbortSignal.timeout(recallLookupTimeoutMs), () => sdk.im.message.get(request))
      : api?.get?.bind(api);
    this.downloadTimeoutMs = downloadTimeoutMs;
  }

  async isRecalled(chat: string, message: string) {
    if (!this.getMessage) return false;
    try {
      const result = await this.getMessage({ path: { message_id: message } });
      const items = result?.data?.items;
      return result?.code === 0 && Array.isArray(items) && items.some(item =>
        item?.message_id === message && item.chat_id === chat && item.deleted === true);
    } catch {
      return false;
    }
  }

  async createPeerGroup(name: string, userIds: string[], bots: string[], idType: 'user_id' | 'open_id', uuid: string) {
    const result = await this.groups!.chat.create({
      params: { user_id_type: idType, uuid },
      data: { name, chat_type: 'private', chat_mode: 'group', user_id_list: userIds, bot_id_list: bots },
    });
    check(result);
    if (!validId(result.data?.chat_id, 'oc_')) throw new Error('Feishu did not confirm group creation');
    return result.data.chat_id;
  }

  async peerGroupUsers(chat: string, idType: 'user_id' | 'open_id') {
    const ids = new Set<string>();
    let token: string | undefined;
    do {
      const page = await this.groups!.chatMembers.get({
        path: { chat_id: chat }, params: { member_id_type: idType, page_token: token, page_size: 100 },
      });
      check(page);
      for (const item of page.data?.items ?? []) if (item.member_id) ids.add(item.member_id);
      token = page.data?.has_more ? page.data.page_token : undefined;
    } while (token);
    return ids;
  }

  async inPeerGroup(chat: string) {
    const result = await this.groups!.chatMembers.isInChat({ path: { chat_id: chat } });
    check(result);
    return result.data?.is_in_chat === true;
  }

  async dedicatedPartner(chat: string, owner: string): Promise<string | undefined> {
    const result = await this.groups!.chat.get({ path: { chat_id: chat }, params: { user_id_type: 'open_id' } });
    check(result);
    const info = result.data;
    if (info?.chat_type !== 'private' || Number(info.user_count) !== 2 || Number(info.bot_count) !== 1) return;
    // In a two-person chat, the owner and one human admin identify the full roster.
    const officers = new Set([info.owner_id, ...(info.user_manager_id_list ?? [])]);
    const members = info.owner_id_type === 'open_id' && officers.size === 2 && officers.has(owner) &&
      [...officers].every(id => validId(id, 'ou_')) ? officers : await this.peerGroupUsers(chat, 'open_id');
    if (members.size !== 2 || !members.has(owner)) return;
    const partner = [...members].find(id => id !== owner);
    if (validId(partner, 'ou_') && partner.length > 3) return partner;
  }

  async dedicatedGroup(chat: string, owner: string, second: string) {
    return await this.dedicatedPartner(chat, owner) === second;
  }

  async createRoot(card: unknown, idempotencyKey: string, chat?: string): Promise<FeishuRoot> {
    const result = await this.api.create({
      params: { receive_id_type: chat ? 'chat_id' : 'open_id' },
      data: { receive_id: chat ?? this.owner, msg_type: 'interactive', content: JSON.stringify(card), uuid: idempotencyKey },
    });
    check(result);
    const data = result.data;
    if (!validId(data?.message_id, 'om_') || !validId(data.chat_id, 'oc_')) throw new Error('Feishu did not confirm root and chat');
    return { root: data.message_id, chat: data.chat_id,
      thread: validId(data.thread_id, 'omt_') || validId(data.thread_id, 'om_') ? data.thread_id : undefined };
  }

  async updateRoot(root: string, card: unknown) {
    check(await this.api.patch({ path: { message_id: root }, data: { content: JSON.stringify(card) } }));
  }

  reply(root: string, text: string, idempotencyKey: string) {
    return this.replyMessage(root, 'text', { text }, idempotencyKey);
  }

  replyCard(root: string, card: unknown, idempotencyKey: string) {
    return this.replyMessage(root, 'interactive', card, idempotencyKey);
  }

  replyFile(root: string, key: string, idempotencyKey: string) {
    return this.replyMessage(root, 'file', { file_key: key }, idempotencyKey);
  }

  async addReaction(message: string, emoji: string) {
    if (!this.reactions) throw new Error('Feishu reactions unavailable');
    const result = await this.reactions.create({
      path: { message_id: message }, data: { reaction_type: { emoji_type: emoji } },
    });
    check(result);
    if (!result.data?.reaction_id) throw new Error('Feishu did not confirm reaction');
    return result.data.reaction_id;
  }

  async removeReaction(message: string, reactionId: string) {
    if (!this.reactions) throw new Error('Feishu reactions unavailable');
    try {
      const result = await this.reactions.delete({ path: { message_id: message, reaction_id: reactionId } });
      if (!reactionAlreadyAbsent(result.code)) check(result);
    } catch (error) {
      if (!reactionAlreadyAbsent((error as { response?: { data?: { code?: unknown } } })?.response?.data?.code)) throw error;
    }
  }

  async uploadFile(name: string, bytes: Buffer) {
    if (!this.files || !bytes.length) throw new Error('Feishu upload unavailable or invalid file size');
    // A sized ReadStream gives the SDK multipart a filename and Content-Length without writing to disk.
    return this.uploadReadStream(this.files, name, createReadStream('payload', { start: 0, end: bytes.length - 1, fs: {
      open(_path, _flags, _mode, done) { done(null, 0); },
      read(_fd, target, offset, length, position, done) {
        const copied = bytes.copy(target, offset, position ?? 0, (position ?? 0) + length);
        done(null, copied, target);
      },
      close(_fd, done) { done(null); },
    } }));
  }

  async uploadFilePath(name: string, path: string) {
    if (!this.files) throw new Error('Feishu upload unavailable');
    const { size } = await stat(path);
    if (!size) throw new Error('Invalid Feishu upload size');
    return this.uploadReadStream(this.files, name, createReadStream(path, { start: 0, end: size - 1 }));
  }

  private async uploadReadStream(files: FileAPI, name: string, stream: ReadStream) {
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    const readFailed = new Promise<never>((_resolve, reject) => stream.once('error', reject));
    try {
      // Observe file errors even while the SDK is still waiting on its token request.
      const upload = Promise.resolve().then(() => files.create({ data: { file_type: 'stream', file_name: name, file: stream } }));
      const result = await Promise.race([upload, readFailed]);
      if (!validId(result?.file_key, 'file_')) throw new Error('Feishu did not confirm file upload');
      return result.file_key;
    } finally {
      stream.destroy();
      await closed;
    }
  }

  async downloadResource(message: string, attachment: FeishuAttachment, signal?: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const bytes of this.streamResource(message, attachment, signal)) chunks.push(bytes);
    return Buffer.concat(chunks);
  }

  async *streamResource(message: string, { type, key }: FeishuAttachment, callerSignal?: AbortSignal): AsyncGenerator<Buffer> {
    callerSignal?.throwIfAborted();
    const resources = this.resources;
    if (!resources) throw new Error('Feishu resource downloads unavailable');
    const controller = new AbortController();
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    // Backpressure from the consumer does not count as provider inactivity.
    const wait = async <T>(operation: Promise<T>) => {
      let listener: ReturnType<typeof addAbortListener> | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      const timer = setTimeout(() => controller.abort(new Error('Feishu resource download timed out')), this.downloadTimeoutMs);
      try {
        const value = await Promise.race([operation, aborted]);
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        listener?.[Symbol.dispose]();
        clearTimeout(timer);
      }
    };
    let stream: Readable | undefined;
    let iterator: ReturnType<Readable[typeof Symbol.asyncIterator]> | undefined;
    try {
      const request = resources.get({ path: { message_id: message, file_key: key }, params: { type } }, signal)
        .then(response => {
          stream = response.getReadableStream();
          // Also dispose of a response delivered after cancellation.
          if (signal.aborted) {
            stream.destroy();
            signal.throwIfAborted();
          }
          return stream;
        }).catch(error => {
          // Axios exposes a readable HTTP error body when responseType is "stream".
          const errorStream = (error as { response?: { data?: unknown } })?.response?.data;
          if (errorStream instanceof Readable) errorStream.destroy();
          throw error;
        });
      const body = addAbortSignal(signal, await wait(request));
      iterator = body[Symbol.asyncIterator]();
      let nonempty = false;
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await wait(iterator.next());
        if (done) break;
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (!bytes.length) continue;
        nonempty = true;
        yield bytes;
      }
      if (!nonempty) throw new Error('Feishu resource is empty');
    } finally {
      stream?.destroy();
      await iterator?.return?.().catch(() => {});
    }
  }

  private async replyMessage(root: string, msgType: 'text' | 'interactive' | 'file', content: unknown, idempotencyKey: string) {
    const result = await this.api.reply({ path: { message_id: root },
      data: { msg_type: msgType, content: JSON.stringify(content), reply_in_thread: true, uuid: idempotencyKey } });
    check(result);
    const thread = result.data?.thread_id;
    const message = result.data?.message_id;
    if (msgType === 'interactive' && validId(message, 'om_')) {
      return { message, ...((validId(thread, 'omt_') || validId(thread, 'om_')) && { thread }) };
    }
    if (validId(thread, 'omt_') || validId(thread, 'om_')) return { thread };
  }
}

export function plain(value: string, max: number) {
  return value.trim().slice(0, max).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

const text = (content: string) => ({ tag: 'plain_text', content });
export const field = (content: string) => ({ tag: 'div', text: text(content) });
export const button = (label: string, command: string, token?: string) => ({
  tag: 'button', type: command === 'stop' ? 'danger' : 'default', text: text(label),
  behaviors: [{ type: 'callback', value: { command, ...(token && { token }) } }],
});
export const card = (title: string, elements: unknown[]) => ({
  schema: '2.0', config: { update_multi: true },
  header: { title: text(plain(title, 100)), template: 'blue' },
  body: { elements },
});

export function sessionTopicCard(session: SessionMeta, device: string, status: string, preview: string, receipt: string,
  canStop: boolean, room = false) {
  const readOnly = isReadOnlySession(session);
  return card(session.title || session.localId, [
    field(`${plain(device, 100)} | ${agentName(session.agent, true)} | ${status}`),
    field(`项目：${plain(session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || session.cwd || '未命名', 120)}`),
    field(room ? (readOnly ? '只读会话，可查看最近对话。' : '在本卡片话题内直接发消息即可续聊。发送 /群状态 检查连接，未开通群消息权限时请先 @机器人。')
      : !readOnly && session.agent === 'doubao-work' ? '请在话题中发送文字。续聊会切换到这台电脑的豆包工作窗口。'
      : !readOnly ? '请在本卡片的话题中回复。'
      : session.agent === 'codex' && session.controls?.codexHandoff ? '释放桌面端的会话后，点击接续原会话。'
        : session.agent === 'codex' && session.controls?.model ? '请先在话题中选择模型与推理强度，再发送消息。'
        : '只读会话，可查看最近对话。'),
    ...(preview ? [field(plain(preview, 1200))] : []),
    ...(receipt && (!isHistoryOnlyAgent(session.agent) || !readOnly) ? [field(plain(receipt, 180))] : []),
    button('查看最近对话', 'replay'),
    ...(!room && session.agent === 'codex' && (session.originator === 'Codex Desktop' || session.originator === 'codex_work_desktop')
      && session.controls?.codexHandoff ? [button('接续原会话', 'codexHandoff')] : []),
    ...(session.agent === 'codex' && session.controls?.model ? [button('模型与推理强度', 'codexSettings')] : []),
    ...(canStop && !isHistoryOnlyAgent(session.agent) ? [button('停止当前任务', 'stop')] : []),
  ]);
}

export function sessionResultCard(title: string, outcome: string, preview: string) {
  return card(`会话结果：${title}`, [
    field(outcome),
    ...(preview ? [field(plain(preview, 1200))] : []),
  ]);
}
