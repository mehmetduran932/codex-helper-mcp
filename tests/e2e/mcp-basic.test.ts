import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, git, type TestEnv } from '../helpers/env.js';

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv();
});
afterEach(async () => {
  await env.close();
});

const EXPECTED_TOOLS = [
  'codex_health',
  'codex_version',
  'codex_auth_status',
  'codex_capabilities',
  'codex_list_models',
  'codex_model_settings_get',
  'codex_model_settings_set',
  'codex_config_get',
  'codex_usage',
  'codex_ask',
  'codex_analyze',
  'codex_plan',
  'codex_architecture',
  'codex_debug',
  'codex_explain_code',
  'codex_compare_solutions',
  'codex_second_opinion',
  'codex_research_codebase',
  'codex_implement',
  'codex_fix',
  'codex_refactor',
  'codex_optimize',
  'codex_document',
  'codex_generate_tests',
  'codex_run_tests',
  'codex_migrate',
  'codex_generate_component',
  'codex_generate_api',
  'codex_review',
  'codex_review_diff',
  'codex_security_audit',
  'codex_performance_audit',
  'codex_accessibility_audit',
  'codex_dependency_audit',
  'codex_quality_check',
  'codex_verify_fix',
  'codex_delegate',
  'codex_parallel',
  'codex_batch',
  'codex_task_status',
  'codex_task_result',
  'codex_task_logs',
  'codex_task_cancel',
  'codex_task_retry',
  'codex_task_list',
  'codex_task_wait',
  'codex_task_dependencies',
  'codex_session_create',
  'codex_session_list',
  'codex_session_resume',
  'codex_session_info',
  'codex_session_close',
  'codex_session_history',
  'codex_worktree_create',
  'codex_worktree_list',
  'codex_worktree_status',
  'codex_worktree_diff',
  'codex_worktree_review',
  'codex_worktree_merge',
  'codex_worktree_cleanup',
  'codex_changed_files',
  'codex_conflict_check',
  'codex_review_loop',
  'codex_recommend_mode',
];

describe('MCP initialization and discovery', () => {
  it('exposes every required tool with description, input and output schema', async () => {
    const { tools } = await env.client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of EXPECTED_TOOLS) expect(names, n).toContain(n);
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema, t.name).toBeTruthy();
    }
    expect(names).toHaveLength(EXPECTED_TOOLS.length);
    expect(env.client.getServerVersion()?.name).toBe('codex-helper-mcp');
  });

  it('server instructions only name real tools and cover every tool group', async () => {
    const text = env.client.getInstructions() ?? '';
    const names = (await env.client.listTools()).tools.map((t) => t.name);
    const mentioned = text.match(/codex_[a-z_]+/g) ?? [];
    for (const m of mentioned) {
      // "codex_task_list / _logs" style shorthand: accept prefixes of real tools
      expect(
        names.some((n) => n === m || n.startsWith(m)),
        m,
      ).toBe(true);
    }
    for (const group of ['codex_worktree_', 'codex_task_', 'codex_session_', 'codex_model_settings_']) {
      expect(text, group).toContain(group);
    }
  });

  it('reports health with the mock provider', async () => {
    const r = await env.call('codex_health');
    expect(r.success).toBe(true);
    expect(
      (r.data as { providers: Array<{ id: string; available: boolean }> }).providers.find(
        (p) => p.id === 'codex-sdk',
      )?.available,
    ).toBe(true);
  });

  it('reports auth status through the real codex CLI without exposing credentials', async () => {
    const r = await env.call('codex_auth_status');
    const d = r.data as { loggedIn: boolean; message: string };
    expect(typeof d.loggedIn).toBe('boolean');
    expect(d.message.length).toBeLessThan(250);
  });
});

describe('read-only tasks', () => {
  it('runs codex_ask read-only and returns a session', async () => {
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'What does a.ts export?' });
    expect(r.success).toBe(true);
    expect(r.status).toBe('completed');
    expect(r.output).toBe('mock answer');
    expect(r.sessionId).toBeTruthy();
    expect(env.mock.calls[0]?.sandbox).toBe('read-only');
    expect(env.mock.calls[0]?.approval).toBe('never');
    expect(env.mock.calls[0]?.prompt).toContain('READ-ONLY');
  });

  it('rejects attempts to loosen the sandbox on advisory tools', async () => {
    const r = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'x',
      sandboxMode: 'workspace-write',
    });
    expect(r.success).toBe(false);
    expect(r.errors[0]?.code).toBe('POLICY_VIOLATION');
    expect(env.mock.calls).toHaveLength(0);
  });

  it('forces read-only for advisor mode even on development tools', async () => {
    const r = await env.call('codex_implement', {
      projectPath: env.repo,
      prompt: 'x',
      executionMode: 'advisor',
    });
    expect(r.status).toBe('completed');
    expect(env.mock.calls[0]?.sandbox).toBe('read-only');
    const bad = await env.call('codex_implement', {
      projectPath: env.repo,
      prompt: 'x',
      executionMode: 'reviewer',
      sandboxMode: 'workspace-write',
    });
    expect(bad.errors[0]?.code).toBe('POLICY_VIOLATION');
  });
});

describe('input safety', () => {
  it('rejects invalid project paths', async () => {
    expect((await env.call('codex_ask', { projectPath: '/no/such/dir', prompt: 'x' })).errors[0]?.code).toBe(
      'NOT_FOUND',
    );
    expect((await env.call('codex_ask', { projectPath: 'relative', prompt: 'x' })).errors[0]?.code).toBe(
      'INVALID_INPUT',
    );
  });
  it('blocks path traversal in targetFiles / allowedPaths', async () => {
    const a = await env.call('codex_analyze', {
      projectPath: env.repo,
      prompt: 'x',
      targetFiles: ['../../etc/passwd'],
    });
    expect(a.errors[0]?.code).toBe('PATH_NOT_ALLOWED');
    const b = await env.call('codex_implement', {
      projectPath: env.repo,
      prompt: 'x',
      allowedPaths: ['src/../../..'],
    });
    expect(b.errors[0]?.code).toBe('PATH_NOT_ALLOWED');
  });
  it('refuses injection-looking git refs and destructive test commands', async () => {
    const a = await env.call('codex_review_diff', { projectPath: env.repo, base: 'main; rm -rf /' });
    expect(a.errors[0]?.code).toBe('INVALID_INPUT');
    const b = await env.call('codex_run_tests', { projectPath: env.repo, commands: ['git reset --hard'] });
    expect(b.errors[0]?.code).toBe('POLICY_VIOLATION');
    expect(env.mock.calls).toHaveLength(0);
  });
  it('redacts credentials from prompts sent to Codex, stored prompts and responses', async () => {
    env.mock.script = () => ({ finalResponse: 'token is sk-abcdefghijklmnopqrstuvwxyz123456' });
    const r = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'use password=supersecret99 and key sk-ZZZZZZZZZZZZZZZZZZZZZZZZZZ',
    });
    expect(env.mock.calls[0]?.prompt).not.toContain('supersecret99');
    expect(env.mock.calls[0]?.prompt).not.toContain('sk-ZZZZ');
    expect(r.output).not.toContain('sk-abcdefghijkl');
    const row = env.app.ctx.store.getTask(r.taskId as string);
    expect(row?.prompt).not.toContain('supersecret99');
  });
});

describe('write tasks', () => {
  it('tracks changed files via git snapshots and never commits', async () => {
    const before = git(env.repo, 'rev-parse', 'HEAD');
    env.mock.script = (req) => {
      writeFileSync(join(req.cwd, 'src/b.ts'), 'export const b = 2;\n');
      writeFileSync(join(req.cwd, 'src/a.ts'), 'export const a = 42;\n');
    };
    const r = await env.call('codex_implement', {
      projectPath: env.repo,
      prompt: 'add b',
      allowedPaths: ['src'],
    });
    expect(r.success).toBe(true);
    expect(r.changedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(env.mock.calls[0]?.sandbox).toBe('workspace-write');
    expect(git(env.repo, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('only reports files changed by the task when the tree was already dirty, and preserves user edits', async () => {
    writeFileSync(join(env.repo, 'README.md'), '# user edit\n');
    env.mock.script = (req) => writeFileSync(join(req.cwd, 'src/c.ts'), 'export const c = 3;\n');
    const r = await env.call('codex_implement', { projectPath: env.repo, prompt: 'add c' });
    expect(r.changedFiles).toEqual(['src/c.ts']);
    expect(readFileSync(join(env.repo, 'README.md'), 'utf8')).toBe('# user edit\n');
  });

  it('flags modifications outside allowedPaths', async () => {
    env.mock.script = (req) => writeFileSync(join(req.cwd, 'README.md'), 'changed\n');
    const r = await env.call('codex_implement', {
      projectPath: env.repo,
      prompt: 'x',
      allowedPaths: ['src'],
    });
    expect(r.success).toBe(false);
    expect(r.errors.map((e) => e.code)).toContain('PATH_SCOPE_VIOLATION');
  });

  it('requires a git repository for write tasks', async () => {
    const { mkdtempSync, realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'chm-plain-')));
    const r = await env.call('codex_implement', { projectPath: plain, prompt: 'x' });
    expect(r.errors[0]?.code).toBe('POLICY_VIOLATION');
  });

  it('respects the server sandbox ceiling', async () => {
    await env.close();
    env = await makeEnv({ maxSandbox: 'read-only' });
    const r = await env.call('codex_implement', { projectPath: env.repo, prompt: 'x' });
    expect(r.errors[0]?.code).toBe('POLICY_VIOLATION');
  });
});

describe('sessions', () => {
  it('resumes the Codex thread on the next call and persists thread ids', async () => {
    const first = await env.call('codex_ask', { projectPath: env.repo, prompt: 'remember 42' });
    const second = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'what number?',
      sessionId: first.sessionId,
    });
    expect(second.sessionId).toBe(first.sessionId);
    expect(env.mock.calls[1]?.threadId).toBe('thread-1');
    const info = await env.call('codex_session_info', { sessionId: first.sessionId });
    expect((info.data as { turns: number }).turns).toBe(2);
    const hist = await env.call('codex_session_history', { sessionId: first.sessionId });
    expect((hist.data as { total: number }).total).toBe(2);
  });

  it('adopts an existing Codex thread and can close sessions', async () => {
    const adopted = await env.call('codex_session_resume', {
      threadId: 'external-thread-9',
      projectPath: env.repo,
      prompt: 'continue',
    });
    expect(env.mock.calls[0]?.threadId).toBe('external-thread-9');
    const close = await env.call('codex_session_close', { sessionId: adopted.sessionId });
    expect(close.success).toBe(true);
    const again = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'x',
      sessionId: adopted.sessionId,
    });
    expect(again.errors[0]?.code).toBe('CONFLICT');
  });

  it('isolates sessions between projects', async () => {
    const other = (await import('../helpers/env.js')).makeRepo();
    const a = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x' });
    const r = await env.call('codex_ask', { projectPath: other, prompt: 'x', sessionId: a.sessionId });
    expect(r.errors[0]?.code).toBe('CONFLICT');
  });
});

describe('review findings', () => {
  const payload = (findings: unknown[]): string =>
    JSON.stringify({ summary: 'looked', verdict: 'fail', findings });
  it('returns verified findings and discards hallucinated ones', async () => {
    env.mock.script = () => ({
      finalResponse: payload([
        {
          severity: 'high',
          category: 'bug',
          filePath: 'src/a.ts',
          line: 1,
          description: 'real',
          evidence: 'export const a = 1;',
          proposedFix: 'f',
          confidence: 0.8,
        },
        {
          severity: 'high',
          category: 'bug',
          filePath: 'src/ghost.ts',
          line: 1,
          description: 'invented',
          evidence: 'x = 1',
          proposedFix: 'f',
          confidence: 0.9,
        },
      ]),
    });
    const r = await env.call('codex_review', { projectPath: env.repo });
    expect(r.success).toBe(true);
    expect(r.findings).toHaveLength(1);
    expect((r.findings[0] as { verified: boolean }).verified).toBe(true);
    expect(r.warnings.join(' ')).toContain('Discarded finding');
    expect(env.mock.calls[0]?.outputSchema).toBeTruthy();
    expect(env.mock.calls[0]?.sandbox).toBe('read-only');
  });
  it('fails clearly when Codex returns non-JSON for a review', async () => {
    env.mock.script = () => ({ finalResponse: 'looks fine to me' });
    const r = await env.call('codex_review', { projectPath: env.repo });
    expect(r.success).toBe(false);
    expect(r.errors[0]?.code).toBe('INVALID_OUTPUT');
  });
});

describe('test results', () => {
  it('never trusts a pass claim that contradicts the observed exit code or an unobserved command', async () => {
    env.mock.script = () => ({
      finalResponse: JSON.stringify({
        summary: 'all good',
        results: [
          { command: 'npm test', exitCode: 0, passed: true, summary: 'ok' },
          { command: 'npm run lint', exitCode: 0, passed: true, summary: 'ok' },
        ],
      }),
      commands: [{ command: 'npm test', exitCode: 1, status: 'failed' }],
    });
    const r = await env.call('codex_run_tests', { projectPath: env.repo });
    expect(r.testResults.map((t) => t.passed)).toEqual([false, false]);
    expect(r.warnings.join(' ')).toMatch(/exit code was 1/);
    expect(r.warnings.join(' ')).toMatch(/never executed/);
  });
});

describe('provider failures', () => {
  it('reports provider failures without crashing and keeps the server usable', async () => {
    env.mock.script = () => {
      throw new Error('boom');
    };
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x' });
    expect(r.success).toBe(false);
    expect(r.status).toBe('failed');
    env.mock.script = () => ({ finalResponse: 'fine' });
    expect((await env.call('codex_ask', { projectPath: env.repo, prompt: 'again' })).success).toBe(true);
  });

  it('fails over to the CLI provider only when the primary never started', async () => {
    const { MockProvider } = await import('../helpers/mock-provider.js');
    await env.close();
    const sdk = new MockProvider('codex-sdk', () => ({ finalResponse: 'sdk' }), false);
    const cli = new MockProvider('codex-cli', () => ({ finalResponse: 'cli answer' }));
    env = await makeEnv({}, sdk);
    env.app.ctx.providers.register(cli);
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x' });
    expect(r.output).toBe('cli answer');
    expect(r.warnings.join(' ')).toContain('ran on codex-cli');
    expect(cli.calls).toHaveLength(1);
  });
});
