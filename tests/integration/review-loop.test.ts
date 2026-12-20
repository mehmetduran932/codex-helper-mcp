import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderRunRequest } from '../../src/providers/types.js';
import { git, makeEnv, type TestEnv } from '../helpers/env.js';
import { sleep } from '../helpers/mock-provider.js';

let env: TestEnv;
afterEach(async () => {
  await env?.close();
});

const kindOf = (req: ProviderRunRequest): string => /## Task type: (\w+)/.exec(req.prompt)?.[1] ?? '?';
const finding = {
  severity: 'high',
  category: 'bug',
  filePath: 'src/a.ts',
  line: 1,
  description: 'a is wrong',
  evidence: 'export const a = 1;',
  proposedFix: 'change it',
  confidence: 0.9,
};
const review = (findings: unknown[]): string =>
  JSON.stringify({ summary: 'reviewed', verdict: findings.length ? 'fail' : 'pass', findings });
const tests = (ok: boolean) => ({
  finalResponse: JSON.stringify({
    summary: 's',
    results: [{ command: 'npm test', exitCode: ok ? 0 : 1, passed: ok, summary: 'r' }],
  }),
  commands: [{ command: 'npm test', exitCode: ok ? 0 : 1, status: 'completed' }],
});

describe('codex_review_loop', () => {
  it('implements, tests, reviews, fixes and accepts once clean', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    const kinds: string[] = [];
    let reviews = 0;
    env.mock.script = (req) => {
      const k = kindOf(req);
      kinds.push(k);
      if (k === 'implement') writeFileSync(join(req.cwd, 'src/new.ts'), 'v1\n');
      if (k === 'fix') writeFileSync(join(req.cwd, 'src/new.ts'), 'v2\n');
      if (k === 'run_tests') return tests(true);
      if (k === 'review') return { finalResponse: review(++reviews === 1 ? [finding] : []) };
    };
    const r = await env.call('codex_review_loop', {
      projectPath: env.repo,
      prompt: 'add feature',
      testCommands: ['npm test'],
      async: false,
      acceptanceCriteria: ['works'],
    });
    expect(r.status).toBe('completed');
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(kinds).toEqual(['implement', 'run_tests', 'review', 'fix', 'run_tests', 'review']);
    expect(r.summary).toMatch(/ACCEPTED/);
    expect(r.changedFiles).toEqual(['src/new.ts']);
    // fix continues the implement session so context is not re-sent; reviewer is independent
    const implementSession = env.mock.calls[0]?.threadId;
    expect(env.mock.calls[3]?.prompt).toContain('a is wrong');
    expect(env.mock.calls[3]?.prompt).toContain('suggested fix: change it');
    expect(implementSession).toBeUndefined();
    expect(env.mock.calls[3]?.threadId).toBe('thread-1');
    expect(env.mock.calls[2]?.threadId).toBeUndefined();
    expect(env.mock.calls[2]?.sandbox).toBe('read-only');
    expect(git(env.repo, 'log', '--oneline').trim().split('\n')).toHaveLength(1); // nothing committed
  });

  it('stops at the iteration cap instead of looping forever', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    const kinds: string[] = [];
    env.mock.script = (req) => {
      const k = kindOf(req);
      kinds.push(k);
      if (k === 'review') return { finalResponse: review([finding]) };
    };
    const r = await env.call('codex_review_loop', {
      projectPath: env.repo,
      prompt: 'x',
      maxIterations: 2,
      async: false,
    });
    expect(r.status).toBe('completed');
    expect(r.success).toBe(false);
    expect(r.errors[0]?.code).toBe('NOT_ACCEPTED');
    expect(kinds.filter((k) => k === 'fix')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'review')).toHaveLength(2);
    expect(r.findings).toHaveLength(1);
  });

  it('never exceeds the server iteration limit', async () => {
    env = await makeEnv({ maxReviewIterations: 3 });
    const r = await env.call('codex_review_loop', { projectPath: env.repo, prompt: 'x', maxIterations: 5 });
    expect(r.errors[0]?.code).toBe('POLICY_VIOLATION');
    expect(env.mock.calls).toHaveLength(0);
  });

  it('does not let unverified (hallucinated) findings block acceptance', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = (req) => {
      if (kindOf(req) === 'review')
        return {
          finalResponse: review([{ ...finding, evidence: 'something that is not in the file at all' }]),
        };
    };
    const r = await env.call('codex_review_loop', { projectPath: env.repo, prompt: 'x', async: false });
    expect(r.success).toBe(true);
    expect(env.mock.calls.map(kindOf)).toEqual(['implement', 'review']);
  });

  it('fails the workflow when the implementation task fails and can be cancelled', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = () => {
      throw new Error('codex crashed');
    };
    const r = await env.call('codex_review_loop', { projectPath: env.repo, prompt: 'x', async: false });
    expect(r.status).toBe('failed');
    expect(r.errors[0]?.code).toBe('CHILD_FAILED');

    env.mock.script = async () => {
      await sleep(10_000);
    };
    const started = await env.call('codex_review_loop', { projectPath: env.repo, prompt: 'slow' });
    expect(started.status).toBe('running');
    await sleep(200);
    await env.call('codex_task_cancel', { taskId: started.taskId });
    const end = Date.now() + 8000;
    let status = 'running';
    while (status === 'running' && Date.now() < end) {
      await sleep(100);
      status = (await env.call('codex_task_status', { taskId: started.taskId })).status;
    }
    expect(status).toBe('cancelled');
  });

  it('can run in an isolated worktree and leaves the main workspace untouched', async () => {
    env = await makeEnv({ maxConcurrency: 1 });
    env.mock.script = (req) => {
      if (kindOf(req) === 'implement') writeFileSync(join(req.cwd, 'src/iso.ts'), 'x\n');
      if (kindOf(req) === 'review') return { finalResponse: review([]) };
    };
    const r = await env.call('codex_review_loop', {
      projectPath: env.repo,
      prompt: 'x',
      worktreeMode: 'isolated',
      async: false,
    });
    expect(r.success).toBe(true);
    expect(r.changedFiles).toEqual(['src/iso.ts']);
    expect(git(env.repo, 'status', '--porcelain')).toBe('');
    expect(env.mock.calls[0]?.cwd).toContain('worktrees');
    expect(env.mock.calls[1]?.cwd).toBe(env.mock.calls[0]?.cwd);
  });
});
