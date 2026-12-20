import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAppServerProvider } from '../../src/providers/codex-app-server/index.js';
import type { ProviderEvent, ProviderRunRequest } from '../../src/providers/types.js';
import { appServerUsageSource } from '../../src/providers/usage.js';

const FIXTURE = resolve('tests/fixtures/fake-app-server.mjs');
let dir: string;
let providers: CodexAppServerProvider[] = [];

function make(mode = 'ok'): CodexAppServerProvider {
  process.env['FAKE_AS_MODE'] = mode;
  process.env['FAKE_AS_LOG'] = join(dir, 'proto.log');
  const p = new CodexAppServerProvider(
    { command: process.execPath, prefixArgs: [FIXTURE], source: 'config' },
    { defaultTimeoutMs: 5000 },
  );
  providers.push(p);
  return p;
}
const log = (): string[] => {
  try {
    return readFileSync(join(dir, 'proto.log'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
};
const req = (over: Partial<ProviderRunRequest> = {}): ProviderRunRequest & { events: ProviderEvent[] } => {
  const events: ProviderEvent[] = [];
  return {
    cwd: dir,
    prompt: 'hello',
    sandbox: 'workspace-write',
    approval: 'never',
    networkAccess: false,
    signal: new AbortController().signal,
    onEvent: (e) => events.push(e),
    events,
    ...over,
  };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chm-as-'));
});
afterEach(async () => {
  await Promise.all(providers.map((p) => p.dispose()));
  providers = [];
  delete process.env['FAKE_AS_MODE'];
  delete process.env['FAKE_AS_LOG'];
  rmSync(dir, { recursive: true, force: true });
});

describe('CodexAppServerProvider', () => {
  it('is marked experimental and declares what it cannot do', () => {
    const p = make();
    expect(p.experimental).toBe(true);
    expect(p.capabilities().additionalDirs).toBe(false);
    expect(() => p.validate({ approval: 'never', networkAccess: false, additionalDirs: ['/x'] })).toThrow(
      /additionalDirs/,
    );
  });

  it('runs a turn: thread/start, turn/start with sandbox policy, streams items, reports usage', async () => {
    const p = make();
    const r = req();
    const res = await p.run({
      ...r,
      model: 'gpt-x',
      reasoningEffort: 'high',
      outputSchema: { type: 'object' },
    });
    expect(res.threadId).toBe('thread-1');
    expect(res.finalResponse).toBe('echo:hello');
    expect(res.commands).toEqual([{ command: 'npm test', exitCode: 0, status: 'completed' }]);
    expect(res.reportedChanges).toEqual([{ path: 'src/a.ts', kind: 'update' }]);
    expect(res.usage).toEqual({
      input_tokens: 10,
      cached_input_tokens: 4,
      output_tokens: 5,
      reasoning_output_tokens: 2,
    });
    expect(r.events.map((e) => e.type)).toEqual([
      'thread.started',
      'turn.started',
      'reasoning',
      'command',
      'file_change',
      'message',
    ]);
    const start = JSON.parse(
      log()
        .find((l) => l.startsWith('thread/start:'))!
        .slice(13),
    );
    expect(start).toMatchObject({
      cwd: dir,
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      model: 'gpt-x',
    });
    const turn = JSON.parse(
      log()
        .find((l) => l.startsWith('turn/start:'))!
        .slice(11),
    );
    expect(turn.sandboxPolicy).toEqual({
      type: 'workspaceWrite',
      networkAccess: false,
      writableRoots: [dir],
    });
    expect(turn.effort).toBe('high');
    expect(turn.outputSchema).toEqual({ type: 'object' });
  });

  it('maps read-only to a readOnly policy and resumes an existing thread', async () => {
    const p = make();
    await p.run(req({ sandbox: 'read-only', threadId: 'thread-9' }));
    expect(log().some((l) => l.startsWith('thread/resume:') && l.includes('"threadId":"thread-9"'))).toBe(
      true,
    );
    const turn = JSON.parse(
      log()
        .find((l) => l.startsWith('turn/start:'))!
        .slice(11),
    );
    expect(turn.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
  });

  it('declines approval requests instead of granting them', async () => {
    const p = make('approval');
    const r = req({ approval: 'on-request' });
    const res = await p.run(r);
    expect(res.finalResponse).toBe('approval was declined');
    expect(log().some((l) => l.includes('"decision":"decline"'))).toBe(true);
    expect(r.events.some((e) => e.type === 'warning' && /declined/.test(e.message))).toBe(true);
  });

  it('interrupts the turn on abort and reports CANCELLED', async () => {
    const p = make('hang');
    const ac = new AbortController();
    const run = p.run(req({ signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    await expect(run).rejects.toMatchObject({ code: 'CANCELLED', started: true });
  });

  it('classifies rate limits as retryable', async () => {
    const p = make('rate-limit');
    const err = await p.run(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', opts: { started: true, retryable: true } });
  });

  it('reports a failure before the model started as not started (safe to fail over)', async () => {
    const p = make('start-fails');
    await expect(p.run(req())).rejects.toMatchObject({ code: 'AUTH_REQUIRED', started: false });
  });

  it('reports PROVIDER_UNAVAILABLE when the binary cannot start', async () => {
    const p = new CodexAppServerProvider(
      { command: join(dir, 'does-not-exist'), prefixArgs: [], source: 'config' },
      { defaultTimeoutMs: 1000 },
    );
    providers.push(p);
    await expect(p.run(req())).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', started: false });
  });

  it('fails the running turn when the server process crashes, then starts a fresh process', async () => {
    const p = make('crash-hang');
    const err = await p.run(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_FAILED', opts: { started: true } });
    process.env['FAKE_AS_MODE'] = 'ok';
    await expect(p.run(req())).resolves.toMatchObject({ finalResponse: 'echo:hello' });
  });

  it('lists models and builds official usage, reporting each unavailable endpoint separately', async () => {
    const p = make();
    expect((await p.listModels()).map((m) => m.id)).toEqual(['gpt-x']);
    const usage = await appServerUsageSource(p)();
    expect(usage.available).toBe(true);
    expect(usage.data).toMatchObject({
      rateLimits: { rateLimits: { primary: { usedPercent: 12 } } },
      tokenUsage: { unavailable: expect.stringContaining('authentication required') },
    });
  });
});

describe('registry wiring', () => {
  it('registers the app-server provider only when explicitly enabled', async () => {
    const { ProviderRegistry } = await import('../../src/providers/registry.js');
    const { loadConfig } = await import('../../src/config/index.js');
    const { silentLogger } = await import('../../src/logger/index.js');
    const off = new ProviderRegistry(loadConfig({}, { dataDir: dir }), silentLogger);
    expect(off.appServer()).toBeUndefined();
    expect(() => off.get('codex-app-server')).toThrow(/not enabled/);
    const on = new ProviderRegistry(
      loadConfig({ CODEX_HELPER_ENABLE_APP_SERVER: 'true' }, { dataDir: dir }),
      silentLogger,
    );
    expect(on.appServer()?.experimental).toBe(true);
    expect(on.fallbackFor('codex-sdk')?.id).toBe('codex-cli');
    await on.disposeAll();
  });
});
