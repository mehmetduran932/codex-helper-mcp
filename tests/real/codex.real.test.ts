/**
 * Opt-in tests against the real Codex installation (no mock provider).
 *   CODEX_HELPER_REAL_TESTS=1                      -> offline checks: version, login status, model catalog, app-server handshake
 *   CODEX_HELPER_REAL_TESTS=1 CODEX_HELPER_REAL_LOGIN=1 -> also runs small read-only model calls (uses your Codex quota)
 * They are never part of `npm run check`, and a skipped test is never a passed test.
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { silentLogger } from '../../src/logger/index.js';
import { CodexAppServerProvider } from '../../src/providers/codex-app-server/index.js';
import { resolveCodexBinary } from '../../src/providers/codex-binary.js';
import type { ToolResponse } from '../../src/orchestration/response.js';
import { createApp, type App } from '../../src/server/app.js';
import { createMcpServer } from '../../src/server/index.js';
import { makeRepo } from '../helpers/env.js';

const enabled = process.env['CODEX_HELPER_REAL_TESTS'] === '1';
const loggedIn = enabled && process.env['CODEX_HELPER_REAL_LOGIN'] === '1';

let app: App;
let client: Client;
let repo: string;

const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResponse> =>
  (await client.callTool({ name, arguments: args })).structuredContent as unknown as ToolResponse;

describe.skipIf(!enabled)('real Codex (offline checks)', () => {
  beforeAll(async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'chm-real-')));
    app = createApp(loadConfig({}, { dataDir, logLevel: 'silent' }), { logger: silentLogger });
    const server = createMcpServer(app.ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'real', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    repo = makeRepo();
  });
  afterAll(async () => {
    await client?.close();
    await app?.close();
  });

  it('reports the real Codex CLI version and a login status without leaking credentials', async () => {
    const v = await call('codex_version');
    expect(JSON.stringify(v.data)).toMatch(/codex/i);
    const a = await call('codex_auth_status');
    expect(typeof (a.data as { loggedIn: boolean }).loggedIn).toBe('boolean');
    expect(JSON.stringify(a)).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{16,}/);
  });

  it('reads the live model catalog and discovers capabilities', async () => {
    const m = await call('codex_list_models');
    expect((m.data as { models: unknown[] }).models.length).toBeGreaterThan(0);
    const c = await call('codex_capabilities', { discover: true });
    const d = (c.data as { discovery: { providers: Array<{ id: string; available: boolean }> } }).discovery;
    expect(d.providers.find((p) => p.id === 'codex-sdk')?.available).toBe(true);
  });

  it('completes the real app-server handshake and lists models', async () => {
    const p = new CodexAppServerProvider(resolveCodexBinary(), { defaultTimeoutMs: 10_000 });
    try {
      expect((await p.listModels()).length).toBeGreaterThan(0);
    } finally {
      await p.dispose();
    }
  });
});

describe.skipIf(!loggedIn)('real Codex (model calls, uses quota)', () => {
  beforeAll(async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'chm-real2-')));
    app = createApp(loadConfig({}, { dataDir, logLevel: 'silent' }), { logger: silentLogger });
    const server = createMcpServer(app.ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'real', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    repo = makeRepo();
  });
  afterAll(async () => {
    await client?.close();
    await app?.close();
  });

  it('answers a read-only question through the SDK provider', async () => {
    const r = await call('codex_ask', {
      projectPath: repo,
      prompt: 'Reply with exactly the word OK and do not run any commands.',
      reasoningEffort: 'low',
      timeout: 120_000,
    });
    expect(r.success).toBe(true);
    expect(r.output ?? '').toMatch(/OK/);
    expect(r.changedFiles).toEqual([]);
  }, 180_000);

  it('answers through the CLI provider and resumes the session', async () => {
    const first = await call('codex_ask', {
      projectPath: repo,
      prompt: 'Remember the word PINEAPPLE. Reply "stored".',
      provider: 'codex-cli',
      reasoningEffort: 'low',
      timeout: 120_000,
    });
    expect(first.success).toBe(true);
    const second = await call('codex_ask', {
      projectPath: repo,
      prompt: 'What word did I ask you to remember?',
      sessionId: first.sessionId,
      provider: 'codex-cli',
      reasoningEffort: 'low',
      timeout: 120_000,
    });
    expect(second.output ?? '').toMatch(/pineapple/i);
  }, 300_000);
});
