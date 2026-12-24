// 企业微信 Connector 骨架（回调模式）
// 需要配置：WECHAT_CORP_ID / WECHAT_AGENT_ID / WECHAT_SECRET / WECHAT_TOKEN / WECHAT_AES_KEY
// 个人微信公众号无法主动推送，推荐企业微信应用或微信客服。
import type { Connector, InboundMessage } from './connector.ts';

export interface WechatConfig {
  corpId: string;
  agentId: string;
  secret: string;
  token: string;
  aesKey: string;
}

export class WechatConnector implements Connector {
  source = 'wechat' as const;
  private tokenCache: { token: string; expiresAt: number } | null = null;

  private cfg: WechatConfig;

  constructor(cfg: WechatConfig) {
    this.cfg = cfg;
  }

  async parseInbound(body: any): Promise<InboundMessage | null> {
    // 企业微信回调为 XML，需在 index.ts 用 xml 解析后传入结构化对象：
    // { ToUserName, FromUserName, MsgType: 'text', Content, ... }
    if (body?.MsgType !== 'text') return null;
    return {
      source: 'wechat',
      externalId: body.FromUserName,
      userId: body.FromUserName,
      text: String(body.Content ?? ''),
      kind: 'text',
    };
  }

  async sendText(externalId: string, text: string): Promise<void> {
    const token = await this.accessToken();
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: externalId,
        msgtype: 'text',
        agentid: Number(this.cfg.agentId),
        text: { content: text },
      }),
    });
    const data = await res.json();
    if (data.errcode !== 0) throw new Error(`wechat send: ${data.errmsg}`);
  }

  private async accessToken(): Promise<string> {
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 60_000) return this.tokenCache.token;
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${this.cfg.corpId}&corpsecret=${this.cfg.secret}`);
    const data = await res.json();
    if (data.errcode !== 0) throw new Error(`wechat auth: ${data.errmsg}`);
    this.tokenCache = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return data.access_token;
  }
}
