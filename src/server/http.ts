import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from '../logger/index.js';

export const HTTP_HOST = '127.0.0.1';
const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 16;

export interface HttpOptions {
  port: number;
  token: string;
  log: Logger;
  /** Creates one MCP server per HTTP session (all share the same application state). */
  createServer: () => McpServer;
}

export interface HttpHandle {
  port: number;
  close(): Promise<void>;
}

const digest = (v: string): Buffer => createHash('sha256').update(v).digest();

/** Constant-time token comparison. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m?.[1]) return false;
  return timingSafeEqual(digest(m[1]), digest(token));
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** DNS-rebinding protection: only loopback Host values and loopback (or absent) Origins are accepted. */
export function hostAllowed(host: string | undefined, origin: string | undefined): boolean {
  if (!host || !LOOPBACK.test(host)) return false;
  if (origin === undefined) return true;
  try {
    return LOOPBACK.test(new URL(origin).host);
  } catch {
    return false;
  }
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({
  jsonrpc: '2.0',
  error: { code, message },
  id: null,
});

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

/** Optional Streamable HTTP transport: loopback only, bearer token required, stateful sessions. */
export async function startHttp(opts: HttpOptions): Promise<HttpHandle> {
  const sessions = new Map<string, Session>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!hostAllowed(req.headers.host, req.headers.origin)) {
      return send(res, 403, { error: 'forbidden host or origin' });
    }
    if (!tokenMatches(req.headers.authorization, opts.token)) {
      return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    }
    const url = new URL(req.url ?? '/', `http://${HTTP_HOST}`);
    if (url.pathname !== MCP_PATH) return send(res, 404, { error: 'not found' });

    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    const existing = sessionId ? sessions.get(sessionId) : undefined;

    if (req.method === 'POST') {
      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        const tooBig = err instanceof Error && err.message === 'body too large';
        return send(res, tooBig ? 413 : 400, { error: tooBig ? 'body too large' : 'invalid JSON' });
      }
      if (existing) return existing.transport.handleRequest(req, res, body);
      if (sessionId || !isInitializeRequest(body)) {
        const e = rpcError(-32000, 'Bad Request: missing or unknown session; send initialize first');
        return send(res, sessionId ? 404 : 400, e);
      }
      if (sessions.size >= MAX_SESSIONS) return send(res, 503, { error: 'too many sessions' });
      const server = opts.createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      return transport.handleRequest(req, res, body);
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!existing) return send(res, 404, { error: 'unknown session' });
      return existing.transport.handleRequest(req, res);
    }
    return send(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST, DELETE' });
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      opts.log.error('http request failed', { err: err instanceof Error ? err.message : String(err) });
      send(res, 500, { error: 'internal error' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, HTTP_HOST, () => resolve());
  });
  const port = (http.address() as AddressInfo).port;
  opts.log.info('http transport listening', { host: HTTP_HOST, port, path: MCP_PATH });

  return {
    port,
    async close() {
      for (const s of sessions.values()) await s.server.close().catch(() => undefined);
      sessions.clear();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
