import { request } from 'node:http';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { silentLogger } from '../../src/logger/index.js';
import { createApp, type App } from '../../src/server/app.js';
import { hostAllowed, startHttp, tokenMatches, type HttpHandle } from '../../src/server/http.js';
import { createMcpServer } from '../../src/server/index.js';
import { MockProvider } from '../helpers/mock-provider.js';

const TOKEN = 'test-token-0123456789abcdef';
let app: App;
let http: HttpHandle;

beforeEach(async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'chm-http-')));
  const config = loadConfig({}, { dataDir, logLevel: 'silent' });
  app = createApp(config, {
    logger: silentLogger,
    extraProviders: [new MockProvider()],
    dbFile: join(dataDir, 'h.db'),
  });
  http = await startHttp({
    port: 0,
    token: TOKEN,
    log: silentLogger,
    createServer: () => createMcpServer(app.ctx),
  });
});
afterEach(async () => {
  await http.close();
  await app.close();
});

function raw(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: http.port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c: Buffer) => (data += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

describe('streamable HTTP transport', () => {
  it('serves MCP to an authenticated client', async () => {
    const client = new Client({ name: 't', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    );
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(60);
    const r = await client.callTool({ name: 'codex_version', arguments: {} });
    expect((r.structuredContent as { success: boolean }).success).toBe(true);
    await client.close();
  });

  it('rejects missing or wrong tokens', async () => {
    expect((await raw('POST', '/mcp', { 'content-type': 'application/json' }, '{}')).status).toBe(401);
    expect((await raw('POST', '/mcp', { authorization: 'Bearer nope' }, '{}')).status).toBe(401);
    expect((await raw('POST', '/mcp', { authorization: `Basic ${TOKEN}` }, '{}')).status).toBe(401);
  });

  it('rejects non-loopback Host and Origin headers (DNS rebinding)', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await raw('POST', '/mcp', { ...auth, host: 'evil.example.com' }, '{}')).status).toBe(403);
    expect((await raw('POST', '/mcp', { ...auth, origin: 'https://evil.example.com' }, '{}')).status).toBe(
      403,
    );
  });

  it('rejects unknown paths, sessions, bad JSON, non-initialize first calls and bad methods', async () => {
    const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    expect((await raw('POST', '/other', auth, '{}')).status).toBe(404);
    expect((await raw('POST', '/mcp', auth, 'not json')).status).toBe(400);
    const notInit = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((await raw('POST', '/mcp', auth, notInit)).status).toBe(400);
    expect((await raw('POST', '/mcp', { ...auth, 'mcp-session-id': 'zzz' }, notInit)).status).toBe(404);
    expect((await raw('GET', '/mcp', auth)).status).toBe(404);
    expect((await raw('PUT', '/mcp', auth, '{}')).status).toBe(405);
  });

  it('only listens on loopback', async () => {
    const { networkInterfaces } = await import('node:os');
    const external = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === 'IPv4');
    if (!external) return; // no non-loopback interface to try
    await expect(
      new Promise((resolve, reject) => {
        const r = request({ host: external.address, port: http.port, timeout: 1500 }, resolve);
        r.on('error', reject);
        r.on('timeout', () => r.destroy(new Error('timeout')));
        r.end();
      }),
    ).rejects.toThrow();
  });
});

describe('helpers', () => {
  it('compares tokens strictly', () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN} `, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches('Bearer ', TOKEN)).toBe(false);
  });
  it('allows only loopback hosts', () => {
    expect(hostAllowed('127.0.0.1:3000', undefined)).toBe(true);
    expect(hostAllowed('localhost:3000', 'http://localhost:5173')).toBe(true);
    expect(hostAllowed('[::1]:3000', undefined)).toBe(true);
    expect(hostAllowed('127.0.0.1.evil.com', undefined)).toBe(false);
    expect(hostAllowed(undefined, undefined)).toBe(false);
    expect(hostAllowed('localhost', 'null')).toBe(false);
  });
});

describe('configuration guards', () => {
  it('requires a strong token, a port for http transport, and an enabled app-server', () => {
    expect(() => loadConfig({ CODEX_HELPER_HTTP_PORT: '3000', CODEX_HELPER_HTTP_TOKEN: 'short' })).toThrow(
      /16 characters/,
    );
    expect(() => loadConfig({ CODEX_HELPER_HTTP_PORT: '3000' })).toThrow(/TOKEN/);
    expect(() => loadConfig({ CODEX_HELPER_TRANSPORT: 'http' })).toThrow(/requires/);
    expect(() => loadConfig({ CODEX_HELPER_PROVIDER: 'codex-app-server' })).toThrow(/ENABLE_APP_SERVER/);
    const ok = loadConfig({
      CODEX_HELPER_PROVIDER: 'codex-app-server',
      CODEX_HELPER_ENABLE_APP_SERVER: 'true',
      CODEX_HELPER_TRANSPORT: 'both',
      CODEX_HELPER_HTTP_PORT: '3001',
      CODEX_HELPER_HTTP_TOKEN: TOKEN,
    });
    expect(ok.transport).toBe('both');
  });
});
