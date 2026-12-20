#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config/index.js';
import { createApp } from './server/app.js';
import { startHttp, type HttpHandle } from './server/http.js';
import { createMcpServer } from './server/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = createApp(config);
  const useStdio = config.transport !== 'http';
  const server = createMcpServer(app.ctx);
  let http: HttpHandle | undefined;

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.ctx.log.info('shutting down', { signal });
    await server.close().catch(() => undefined);
    await http?.close().catch(() => undefined);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  if (useStdio) process.stdin.on('close', () => void shutdown('stdin-closed'));

  if (config.http && config.transport !== 'stdio') {
    http = await startHttp({
      port: config.http.port,
      token: config.http.token,
      log: app.ctx.log,
      createServer: () => createMcpServer(app.ctx),
    });
  }
  if (useStdio) await server.connect(new StdioServerTransport());
  app.ctx.log.info('codex-helper-mcp ready', {
    transport: config.transport,
    provider: config.provider,
    httpPort: http?.port,
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
