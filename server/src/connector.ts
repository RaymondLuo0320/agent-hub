// No built-in IM integration currently has a reviewed authentication and routing policy.
import type { Hub } from './hub.ts';
import type { HubDB } from './db.ts';

export interface InboundMessage {
  source: 'feishu' | 'wechat';
  externalId: string;
  userId: string;
  text: string;
  kind: 'text' | 'card_action';
  action?: { name: string; value?: string };
}

export interface Connector {
  source: InboundMessage['source'];
  parseInbound(body: any, headers: Record<string, string | string[] | undefined>): Promise<InboundMessage | { raw: any } | null>;
  challengeResponse?(body: any): any | null;
  sendText(externalId: string, text: string): Promise<void>;
  sendCard?(externalId: string, card: unknown): Promise<void>;
}

/** Only install after verifying transport signatures, replay protection and the
 * (tenant, chat/thread, sender) ACL. Return the authorized global session ID.
 * Denials and duplicate events have no observable reply. */
type AuthorizeInbound = (msg: InboundMessage) => Promise<string | null>;

export class ConnectorRouter {
  private hub: Pick<Hub, 'sendToSession'>;
  private db: Pick<HubDB, 'getSession'>;
  private routes = new Map<string, { connector: Connector; authorize: AuthorizeInbound }>();

  constructor(hub: Pick<Hub, 'sendToSession'>, db: Pick<HubDB, 'getSession'>) {
    this.hub = hub;
    this.db = db;
    // Sync frames include backfills and reconnects. Never subscribe them to IM.
  }

  register(connector: Connector, authorize?: AuthorizeInbound): boolean {
    this.routes.delete(connector.source);
    if (!authorize) return false;
    this.routes.set(connector.source, { connector, authorize });
    return true;
  }

  get(source: string) {
    return this.routes.get(source)?.connector;
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    const route = this.routes.get(msg.source);
    if (!route || msg.kind !== 'text' || !msg.externalId || !msg.userId || !msg.text.trim()) return;
    const sessionId = await route.authorize(msg);
    if (!sessionId || !this.db.getSession(sessionId)) return;
    let reply: string;
    try {
      const status = await this.hub.sendToSession(sessionId, msg.text, msg.source);
      reply = status === 'accepted' ? '设备已接受消息。' : status === 'queued' ? '设备已将消息排队。' : '未能确认消息状态。';
    } catch {
      reply = '未能确认消息状态。';
    }
    await route.connector.sendText(msg.externalId, reply);
  }
}
