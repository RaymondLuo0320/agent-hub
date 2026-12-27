import { sharedReceiver } from './feishu-shared.ts';
import { feishuAccounts } from './feishu-accounts.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubDB } from './db.ts';
import { Hub } from './hub.ts';
import { allowedHost, authOk, json, readBody } from './http.ts';
import { validHistoryOptions } from './history.ts';
import { configuredFeishu, FeishuConnector, startFeishu, type FeishuEvent, type FeishuScope, type FeishuTransport } from './feishu.ts';
import { FeishuCliTransport, feishuCliIdle, localFeishuCli, resolveFeishuCli, startFeishuCli } from './feishu-cli.ts';
import { FeishuDM } from './feishu-dm.ts';
import { hubAddresses } from './pairing.ts';
import { FeishuTopics } from './feishu-topics.ts';
import { peerClient } from './peer-client.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.AGENTHUB_PORT ?? 8700);
const DATA_DIR = process.env.AGENTHUB_DATA ?? path.join(__dirname, '..', 'data');
const USER_TOKEN = process.env.AGENTHUB_USER_TOKEN ?? 'dev-token';

const db = new HubDB(path.join(DATA_DIR, 'agenthub.db'));
const peers = (process.env.AGENTHUB_PEER_ENABLED === '1' || process.env.AGENTHUB_PEER_PILOT === '1')
  ? (await import('./peer-mailbox.mjs')).openMailbox(db.db) : undefined;
const server = http.createServer();
const pagesUrl = process.env.AGENTPAGES_URL?.trim();
let pages;
if (pagesUrl) {
  try {
    pages = peerClient(pagesUrl, process.env.AGENTPAGES_TOKEN || undefined);
  } catch {
    console.warn('[hub] Invalid AGENTPAGES_URL; personal sessions remain available');
  }
}
const hub = new Hub(db, server, peers, pages);
let topics: FeishuTopics | undefined;
function connectFeishu(cfg: FeishuScope, transport: FeishuTransport,
  listen: (receive: (event: FeishuEvent) => void, topics: FeishuTopics,
    accounts?: ReturnType<typeof feishuAccounts>) => () => void | Promise<void>) {
  if (!server.listening) return;
  const sessionTopics = new FeishuTopics(db, hub, transport, cfg);
  const port = (server.address() as import('node:net').AddressInfo).port;
  const pairUrl = hubAddresses(process.env, port).remote;
  const dm = new FeishuDM(db, hub, sessionTopics, transport, cfg, peers, pairUrl);
  const accounts = process.env.AGENTHUB_FEISHU_DUAL === '1' && process.env.AGENTHUB_SHARE_ENABLED !== '1' &&
    transport instanceof FeishuConnector && 'appSecret' in cfg && cfg.tenant
    ? feishuAccounts(db, hub, cfg as import('./feishu.ts').FeishuConfig, transport, sessionTopics, pairUrl) : undefined;
  const stopFeishu = listen(event => { void dm.dispatch(event); }, sessionTopics, accounts);
  topics = sessionTopics;
  const unobserve = hub.observeSessions(change => { sessionTopics.observe(change); accounts?.observe(change); });
  const worker = setInterval(() => {
    void Promise.all([sessionTopics.flush(), accounts?.flush()]).catch(() => console.error('[feishu] topic worker failed'));
  }, 1000);
  worker.unref();
  const cleanup = async () => {
    topics = undefined;
    clearInterval(worker);
    unobserve();
    process.off('SIGINT', onInterrupt).off('SIGTERM', onTerminate);
    await stopFeishu();
  };
  const onInterrupt = () => { void cleanup().finally(() => process.exit(130)); };
  const onTerminate = () => { void cleanup().finally(() => process.exit(143)); };
  server.once('close', () => { void cleanup(); });
  process.once('SIGINT', onInterrupt).once('SIGTERM', onTerminate);
}

async function initFeishu() {
  const sdkConfig = configuredFeishu();
  if (sdkConfig) {
    const transport = new FeishuConnector(sdkConfig);
    connectFeishu(sdkConfig, transport, (receive, topics, accounts) => startFeishu(sdkConfig, receive, undefined,
      sharedReceiver(sdkConfig, topics, hub, transport), accounts?.receive));
    return;
  }
  const cli = localFeishuCli();
  if (!cli) return;
  const scope = await resolveFeishuCli(cli);
  if (!scope) {
    console.warn('[feishu] CLI disabled: no verified owner for the configured Feishu app');
    return;
  }
  if (!await feishuCliIdle(cli)) {
    console.warn('[feishu] CLI disabled: event bus is already running or unavailable for this app');
    return;
  }
  connectFeishu(scope, new FeishuCliTransport(cli, scope), receive => startFeishuCli(cli, scope, receive));
}

server.on('request', async (req, res) => {
  if (!allowedHost(req.headers.host)) return json(res, { error: 'untrusted host' }, 403);
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) return json(res, {error: 'origin denied'}, 403);
  try {
    // ---- 配对 ----
    if (p === '/api/pair/code' && req.method === 'POST') {
      if (!authOk(req, USER_TOKEN)) return json(res, { error: 'unauthorized' }, 401);
      const code = db.createPairCode();
      return json(res, { code, expiresIn: 600 });
    }
    if (p === '/api/pair/exchange' && req.method === 'POST') {
      const body = await readBody(req);
      if (!/^[a-f0-9]{8}$/.test(typeof body?.code === 'string' ? body.code : '')
        || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 128
        || typeof body.platform !== 'string' || body.platform.length > 24 || !Array.isArray(body.adapters)
        || body.adapters.length > 8 || !body.adapters.every((agent: unknown) => typeof agent === 'string' && agent.length <= 24)) {
        return json(res, { error: 'invalid pairing request' }, 400);
      }
      const result = db.exchangePairCode(body.code, {
        name: body.name ?? 'unknown', platform: body.platform ?? 'unknown', adapters: body.adapters ?? [],
      });
      if (!result) return json(res, { error: 'invalid or expired code' }, 400);
      return json(res, result);
    }

    if (p.startsWith('/connector/')) {
      return json(res, { error: 'connector is disabled' }, 503);
    }

    // ---- 静态托管 Web 构建产物（无需 token；API 才有鉴权）----
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      const webDist = path.join(__dirname, '..', '..', 'web', 'dist');
      let file = path.join(webDist, p === '/' ? 'index.html' : p);
      if (!file.startsWith(webDist)) { res.writeHead(403); return res.end(); }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDist, 'index.html');
      if (fs.existsSync(file)) {
        const ext = path.extname(file);
        const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
        res.writeHead(200, { 'Content-Type': mime[ext] ?? 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
    }

    // ---- Client REST ----
    if (!authOk(req, USER_TOKEN)) return json(res, { error: 'unauthorized' }, 401);

    if (peers && p === '/api/peers' && req.method === 'POST') {
      const request = await readBody(req);
      const result = peers(request);
      return json(res, result, result.error ? 409 : 200);
    }

    if (p === '/api/session/feishu-topic' && (req.method === 'GET' || req.method === 'POST')) {
      if (!topics) return req.method === 'GET' ? json(res, { state: 'disabled' }) : json(res, { error: 'connector is disabled' }, 503);
      const id = url.searchParams.get('id') ?? '';
      if (!db.getSession(id)) return json(res, { error: 'unknown session' }, 404);
      if (req.method === 'GET') return json(res, topics.info(id));
      const body = await readBody(req);
      const mode = body?.mode;
      if (mode !== 'active' && mode !== 'paused' && mode !== 'unbound') return json(res, { error: 'invalid topic mode' }, 400);
      return json(res, topics.setMode(id, mode));
    }

    if (p === '/api/devices') {
      const counts = db.deviceSessionCounts();
      const devices = db.listDevices().map(d => ({ ...d, online: hub.nodes.has(d.id), sessionCount: counts.get(d.id) ?? 0 }));
      return json(res, { devices });
    }
    if (p === '/api/sessions') {
      const limit = Number(url.searchParams.get('limit') ?? 200);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(offset) || offset < 0) return json(res, { error: '无效的分页参数' }, 400);
      return json(res, { sessions: db.listSessions(limit, offset) });
    }
    if (p === '/api/session/messages') {
      const id = url.searchParams.get('id') ?? '';
      const param = (name: string) => url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined;
      const options = { beforeSeq: param('before'), fromSeq: param('from'), limit: param('limit') };
      if (!validHistoryOptions(options)) return json(res, { error: '无效的分页参数' }, 400);
      if (!db.getSession(id)) return json(res, { error: '找不到会话' }, 404);
      return json(res, await hub.readHistory(id, options));
    }
    if (p === '/api/session/send' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const delivery = await hub.sendToSession(body.sessionId, body.text, 'web');
        return json(res, { ok: true, delivery });
      } catch (error) {
        return json(res, { ok: false, error: (error as Error).message }, 409);
      }
    }

    json(res, { error: 'not found' }, 404);
  } catch (err) {
    console.error('[server]', err);
    json(res, { error: (err as Error).message }, 500);
  }
});

const HOST = process.env.AGENTHUB_HOST ?? '127.0.0.1';
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && USER_TOKEN.length < 32) throw new Error('远程监听需要至少 32 字符的 AGENTHUB_USER_TOKEN');
server.listen(PORT, HOST, () => {
  console.log(`[server] AgentHub listening on http://${HOST}:${(server.address() as import("node:net").AddressInfo).port}`);
  void initFeishu().catch(() => console.error('[feishu] integration could not start')).then(() => {
    // Restored Feishu bindings count as watchers before discarding stranded Web caches.
    hub.sweepInactiveHistory();
  }).catch(() => console.error('[hub] history cache cleanup failed'));
});
