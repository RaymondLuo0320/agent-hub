import http from 'node:http';
export const inject = ['connection', 'webServer'];

async function authorize(ctx, origin) {
  const connectUrl = new URL('/connect', origin);
  let launchUrl;
  if (typeof ctx.connection?.authenticatedUrl === 'function') {
    launchUrl = new URL(ctx.connection.authenticatedUrl(connectUrl.href));
  } else {
    const entries = [];
    ctx.emit(ctx.webServer, 'webserver/entry-url', connectUrl.href, entries);
    for (const entry of entries) {
      if (!entry.open) continue;
      const url = new URL(entry.url);
      if (url.origin === origin && url.pathname === connectUrl.pathname && url.searchParams.get('token')) {
        launchUrl = url;
        break;
      }
    }
  }
  if (!launchUrl) throw new Error('DSH API authorization entry unavailable');
  launchUrl.searchParams.set('interactions', 'none');
  const response = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const apiCookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  await response.body?.cancel();
  if (response.status !== 302 || !apiCookie) throw new Error('DSH API authorization exchange failed');
  return apiCookie;
}

export async function apply(ctx, config) {
  let current;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/connect' || req.headers.host !== `127.0.0.1:${config.port}` || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        res.writeHead(403).end(); return;
      }
      const origin = new URL(ctx.webServer.getOrigin()).origin;
      if (!current || current.origin !== origin || (url.searchParams.get('refresh') === '1' && current.settled)) {
        const next = { origin, settled: false };
        next.auth = authorize(ctx, origin).then(token => {
          next.settled = true;
          return token;
        }).catch(error => {
          if (current === next) current = undefined;
          throw error;
        });
        current = next;
      }
      const token = await current.auth;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ token, origin }));
    } catch {
      console.error('[agenthub] local authorization failed');
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'DSH API authorization failed' }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', resolve);
  });
  ctx.effect(() => () => new Promise(resolve => server.close(resolve)));
}
