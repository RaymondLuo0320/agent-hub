import type http from 'node:http';

export function allowedHost(host: string | undefined, token = process.env.AGENTHUB_USER_TOKEN ?? 'dev-token') {
  return token !== 'dev-token' || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host ?? '');
}

export function authOk(req: http.IncomingMessage, expected: string) {
  const url = new URL(req.url ?? '/', 'http://x');
  const token = url.searchParams.get('token') ?? (req.headers.authorization ?? '').replace(/^Bearer /, '');
  return token === expected;
}

export function json(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const c of req) {
    length += c.length;
    if (length > 512 * 1024) throw new Error('请求体过大');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(raw); } catch { return raw; }
}
