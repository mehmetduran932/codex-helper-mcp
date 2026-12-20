import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig, type Config } from '../../src/config/index.js';
import { silentLogger } from '../../src/logger/index.js';
import { createApp, type App } from '../../src/server/app.js';
import { createMcpServer } from '../../src/server/index.js';
import type { ToolResponse } from '../../src/orchestration/response.js';
import { MockProvider } from './mock-provider.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

export function makeRepo(
  files: Record<string, string> = { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# test\n' },
): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chm-repo-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

export interface TestEnv {
  client: Client;
  app: App;
  mock: MockProvider;
  repo: string;
  dataDir: string;
  config: Config;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResponse>;
  close(): Promise<void>;
}

export async function makeEnv(overrides: Partial<Config> = {}, mock = new MockProvider()): Promise<TestEnv> {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'chm-data-')));
  const repo = makeRepo();
  const config = loadConfig(
    {},
    { dataDir, logLevel: 'silent', retryBaseDelayMs: 20, syncWaitMs: 15_000, ...overrides },
  );
  const app = createApp(config, {
    logger: silentLogger,
    extraProviders: [mock],
    dbFile: join(dataDir, 'helper.db'),
  });
  const server = createMcpServer(app.ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    app,
    mock,
    repo,
    dataDir,
    config,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      if (r.structuredContent) return r.structuredContent as unknown as ToolResponse;
      const text = (r.content as Array<{ text: string }>)[0]?.text ?? '{}';
      try {
        return JSON.parse(text) as ToolResponse;
      } catch {
        // schema validation errors are produced by the MCP SDK itself, as plain text
        return {
          success: false,
          status: 'error',
          summary: text,
          changedFiles: [],
          testResults: [],
          findings: [],
          warnings: [],
          errors: [{ code: 'INVALID_INPUT', message: text }],
        };
      }
    },
    async close() {
      await client.close();
      await server.close();
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    },
  };
}
