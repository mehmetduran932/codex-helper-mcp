import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/logger/index.js';
import { ProviderError } from '../../src/providers/types.js';
import { createApp } from '../../src/server/app.js';
import { makeEnv, type TestEnv } from '../helpers/env.js';
import { sleep } from '../helpers/mock-provider.js';

let env: TestEnv;
afterEach(async () => {
  await env?.close();
});

async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(20);
  }
}

const ask = (e: TestEnv, prompt: string, extra: Record<string, unknown> = {}) =>
  e.call('codex_ask', { projectPath: e.repo, prompt, async: true, ...extra });

describe('concurrency', () => {
  it('defaults to 2 parallel tasks and never exceeds the limit', async () => {
    env = await makeEnv();
    expect(env.config.maxConcurrency).toBe(2);
    env.mock.script = async () => {
      await sleep(150);
    };
    const ids = (await Promise.all([1, 2, 3, 4].map((i) => ask(env, `q${i}`)))).map(
      (r) => r.taskId as string,
    );
    const done = await env.call('codex_task_wait', { taskIds: ids, timeoutMs: 20_000 });
    expect(done.summary).toBe('4/4 finished');
    expect(env.mock.maxConcurrent).toBe(2);
  });

  it('honours a configured limit of 1', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = async () => {
      await sleep(60);
    };
    const ids = (await Promise.all([1, 2, 3].map((i) => ask(env, `q${i}`)))).map((r) => r.taskId as string);
    await env.call('codex_task_wait', { taskIds: ids, timeoutMs: 20_000 });
    expect(env.mock.maxConcurrent).toBe(1);
  });

  it('serializes writers in the same workspace but lets readers run in parallel', async () => {
    env = await makeEnv({ maxConcurrency: 4 });
    env.mock.script = async () => {
      await sleep(100);
    };
    const w = await Promise.all(
      [1, 2].map((i) => env.call('codex_implement', { projectPath: env.repo, prompt: `w${i}`, async: true })),
    );
    await env.call('codex_task_wait', { taskIds: w.map((x) => x.taskId as string), timeoutMs: 20_000 });
    expect(env.mock.maxConcurrent).toBe(1);
  });

  it('runs higher priority tasks first', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    const order: string[] = [];
    env.mock.script = async (req) => {
      order.push(req.prompt.includes('LOW') ? 'low' : req.prompt.includes('HIGH') ? 'high' : 'first');
      await sleep(80);
    };
    const first = await ask(env, 'FIRST blocker');
    await until(() => env.mock.calls.length === 1);
    const low = await ask(env, 'LOW', { priority: 0 });
    const high = await ask(env, 'HIGH', { priority: 9 });
    await env.call('codex_task_wait', {
      taskIds: [first.taskId as string, low.taskId as string, high.taskId as string],
      timeoutMs: 20_000,
    });
    expect(order).toEqual(['first', 'high', 'low']);
  });
});

describe('dependencies and failure isolation', () => {
  it('runs dependents after their dependencies and fails them when a dependency fails', async () => {
    env = await makeEnv();
    env.mock.script = (req) => {
      if (req.prompt.includes('BROKEN')) throw new Error('nope');
    };
    const r = await env.call('codex_parallel', {
      projectPath: env.repo,
      wait: true,
      tasks: [
        { label: 'a', kind: 'ask', prompt: 'BROKEN a' },
        { label: 'b', kind: 'ask', prompt: 'after a', dependsOn: ['a'] },
        { label: 'c', kind: 'ask', prompt: 'independent c' },
      ],
    });
    const tasks = (r.data as { tasks: Array<{ label: string; status: string; taskId: string }> }).tasks;
    const by = Object.fromEntries(tasks.map((t) => [t.label, t]));
    expect(by['a']?.status).toBe('failed');
    expect(by['b']?.status).toBe('failed');
    expect(by['c']?.status).toBe('completed');
    expect(env.app.ctx.store.getTask(by['b']?.taskId as string)?.error_code).toBe('DEPENDENCY_FAILED');
    expect(env.mock.calls.map((c) => c.prompt).join('|')).not.toContain('after a');
  });

  it('rejects dependency cycles and unknown labels', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = async () => {
      await sleep(300);
    };
    const blocker = await ask(env, 'blocker');
    const a = await ask(env, 'a', { dependencies: [blocker.taskId] });
    const b = await ask(env, 'b', { dependencies: [a.taskId] });
    const cyc = await env.call('codex_task_dependencies', { taskId: a.taskId, add: [b.taskId] });
    expect(cyc.errors[0]?.code).toBe('CONFLICT');
    const info = await env.call('codex_task_dependencies', { taskId: b.taskId });
    expect((info.data as { dependsOn: unknown[] }).dependsOn).toHaveLength(1);
    const bad = await env.call('codex_parallel', {
      projectPath: env.repo,
      tasks: [{ kind: 'ask', prompt: 'x', dependsOn: ['ghost'] }],
    });
    expect(bad.success).toBe(false);
  });
});

describe('cancellation and timeouts', () => {
  it('cancels a running task and a queued task', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = async () => {
      await sleep(10_000);
    };
    const running = await ask(env, 'long');
    await until(() => env.mock.calls.length === 1);
    const queued = await ask(env, 'queued behind');
    expect((await env.call('codex_task_status', { taskId: queued.taskId })).status).toBe('queued');
    await env.call('codex_task_cancel', { taskId: queued.taskId });
    await env.call('codex_task_cancel', { taskId: running.taskId });
    const done = await env.call('codex_task_wait', {
      taskIds: [running.taskId as string, queued.taskId as string],
      timeoutMs: 10_000,
    });
    expect(done.summary).toBe('2/2 finished');
    expect(env.app.ctx.store.getTask(running.taskId as string)?.status).toBe('cancelled');
    expect(env.app.ctx.store.getTask(queued.taskId as string)?.status).toBe('cancelled');
    expect(env.mock.calls).toHaveLength(1);
  });

  it('times out slow tasks', async () => {
    env = await makeEnv();
    env.mock.script = async () => {
      await sleep(10_000);
    };
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'slow', timeout: 1000 });
    expect(r.status).toBe('timed_out');
    expect(r.errors[0]?.code).toBe('TIMEOUT');
  });
});

describe('retry and rate limits', () => {
  it('retries transient failures with backoff up to maxRetries', async () => {
    env = await makeEnv();
    env.mock.script = (_r, call) => {
      if (call < 3) throw new ProviderError('PROVIDER_FAILED', 'flaky', { started: true, retryable: true });
      return { finalResponse: 'finally' };
    };
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x', maxRetries: 2 });
    expect(r.status).toBe('completed');
    expect(env.app.ctx.store.getTask(r.taskId as string)?.retry_count).toBe(2);
    expect(env.mock.calls).toHaveLength(3);
  });

  it('does not auto-retry a write task that already changed files', async () => {
    env = await makeEnv();
    env.mock.script = (req) => {
      writeFileSync(join(req.cwd, 'src/z.ts'), 'x\n');
      throw new ProviderError('PROVIDER_FAILED', 'flaky after writing', { started: true, retryable: true });
    };
    const r = await env.call('codex_implement', { projectPath: env.repo, prompt: 'x', maxRetries: 3 });
    expect(r.status).toBe('failed');
    expect(env.mock.calls).toHaveLength(1);
    const retry = await env.call('codex_task_retry', { taskId: r.taskId });
    expect(retry.errors[0]?.code).toBe('CONFLICT');
  });

  it('pauses the scheduler after a usage limit instead of hammering the API', async () => {
    env = await makeEnv({ rateLimitCooldownMs: 700 });
    env.mock.script = (_r, call) => {
      if (call === 1)
        throw new ProviderError('RATE_LIMITED', 'You have hit your usage limit', {
          started: true,
          retryable: true,
        });
    };
    const first = await env.call('codex_ask', { projectPath: env.repo, prompt: 'limit me' });
    expect(first.errors[0]?.code).toBe('RATE_LIMITED');
    const next = await ask(env, 'queued during cooldown');
    await sleep(250);
    expect(env.mock.calls).toHaveLength(1);
    expect(env.app.ctx.store.getTask(next.taskId as string)?.status).toBe('queued');
    const usage = await env.call('codex_usage');
    expect((usage.data as { rateLimitCooldownMs: number }).rateLimitCooldownMs).toBeGreaterThan(0);
    await env.call('codex_task_wait', { taskId: next.taskId, timeoutMs: 8000 });
    expect(env.mock.calls).toHaveLength(2);
    expect(env.app.ctx.store.getTask(next.taskId as string)?.status).toBe('completed');
  });
});

describe('duplicates, manual retry and recovery', () => {
  it('prevents duplicate active tasks', async () => {
    env = await makeEnv();
    env.mock.script = async () => {
      await sleep(200);
    };
    const a = await ask(env, 'same prompt', { sessionId: undefined });
    const sess = a.sessionId as string;
    const b = await ask(env, 'same prompt', { sessionId: sess });
    const c = await ask(env, 'same prompt', { sessionId: sess });
    expect(b.taskId).toBe(a.taskId);
    expect(c.taskId).toBe(a.taskId);
    expect(c.warnings.join(' ')).toContain('Duplicate of active task');
    await env.call('codex_task_wait', { taskId: a.taskId, timeoutMs: 10_000 });
    expect(env.mock.calls).toHaveLength(1);
  });

  it('retries failed tasks manually', async () => {
    env = await makeEnv();
    env.mock.script = (_r, call) => {
      if (call === 1) throw new Error('first fails');
    };
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x' });
    expect(r.status).toBe('failed');
    await env.call('codex_task_retry', { taskId: r.taskId });
    const done = await env.call('codex_task_wait', { taskId: r.taskId, timeoutMs: 5000 });
    expect(done.status).toBe('completed');
  });

  it('reconciles tasks that were running when the server died', async () => {
    env = await makeEnv();
    const store = env.app.ctx.store;
    const project = store.upsertProject(env.repo);
    const base = {
      project_id: project.id,
      session_id: null,
      provider: 'codex-sdk' as const,
      model: null,
      reasoning_effort: null,
      kind: 'ask',
      mode: null,
      priority: 0,
      is_async: 1,
      sandbox_mode: 'read-only' as const,
      params_json: JSON.stringify({ cwd: env.repo }),
      prompt_hash: 'h',
      dedupe_key: 'k',
      worktree_id: null,
      parent_task_id: null,
      started_at: null,
      completed_at: null,
      duration_ms: null,
      changed_files_json: '[]',
      test_results_json: '[]',
      error_summary: null,
      error_code: null,
      retry_count: 0,
      max_retries: 0,
      timeout_ms: 60000,
      not_before: null,
      summary: null,
    };
    store.createTask({ ...base, id: 'orphan-running', status: 'running', prompt: 'p' });
    store.createTask({ ...base, id: 'orphan-queued', status: 'queued', prompt: 'resume me' });
    store.createTask({ ...base, id: 'orphan-noprompt', status: 'queued', prompt: null });
    const second = createApp(env.config, {
      logger: silentLogger,
      extraProviders: [env.mock],
      dbFile: join(env.dataDir, 'helper.db'),
    });
    try {
      await until(() => second.ctx.store.getTask('orphan-queued')?.status === 'completed');
      expect(second.ctx.store.getTask('orphan-running')?.status).toBe('interrupted');
      expect(second.ctx.store.getTask('orphan-noprompt')?.status).toBe('interrupted');
      const list = await env.call('codex_task_list', { status: ['interrupted'] });
      expect((list.data as { total: number }).total).toBe(2);
    } finally {
      await second.close();
    }
  });

  it('paginates large outputs and logs', async () => {
    env = await makeEnv();
    env.mock.script = () => ({ finalResponse: 'x'.repeat(20_000) });
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'big' });
    expect(r.outputTruncated).toBe(true);
    expect(r.output?.length).toBe(8000);
    const page2 = await env.call('codex_task_result', {
      taskId: r.taskId,
      offset: r.nextOffset as number,
      limit: 20_000,
    });
    expect(page2.output?.length).toBe(12_000);
    expect(page2.nextOffset).toBeNull();
    const logs = await env.call('codex_task_logs', { taskId: r.taskId, limit: 2 });
    expect((logs.data as { events: unknown[] }).events).toHaveLength(2);
  });
});
