import { chmodSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactDeep, redactString } from '../../src/security/redact.js';
import { allTools } from '../../src/server/index.js';
import { renderToolsDoc } from '../../src/tools/doc.js';
import { makeEnv, type TestEnv } from '../helpers/env.js';

let env: TestEnv;
afterEach(async () => {
  await env?.close();
  env = undefined as unknown as TestEnv;
});

describe('redaction hardening', () => {
  it('masks credentials embedded in URLs but keeps the rest', () => {
    expect(redactString('git clone https://user:hunter2pass@github.com/o/r.git')).toBe(
      'git clone https://user:[REDACTED]@github.com/o/r.git',
    );
    expect(redactString('see https://example.com/a:b@c')).toBe('see https://example.com/a:b@c');
  });

  it('masks secrets in nested provider output and structured data', () => {
    const out = redactDeep({
      log: [
        'npm ERR! //registry: _authToken=abcdef1234567890abcdef',
        'token=ghp_abcdefghijklmnopqrstuvwxyz123456',
      ],
      headers: { Authorization: 'Bearer abcdefghijklmnop', ok: 'fine' },
    });
    expect(JSON.stringify(out)).not.toMatch(/abcdef1234567890|ghp_abcdefghijkl|abcdefghijklmnop/);
    expect(out.headers.ok).toBe('fine');
  });

  it('never stores or returns secrets that a provider echoes back', async () => {
    env = await makeEnv();
    env.mock.script = () => ({
      finalResponse: 'Found key sk-abcdefghijklmnopqrstuvwxyz0123 and password=correcthorse in config',
    });
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'where is the config key?' });
    expect(JSON.stringify(r)).not.toMatch(/sk-abcdefghijkl|correcthorse/);
    const stored = await env.call('codex_task_result', { taskId: r.taskId });
    expect(JSON.stringify(stored)).not.toMatch(/sk-abcdefghijkl|correcthorse/);
    const logs = await env.call('codex_task_logs', { taskId: r.taskId });
    expect(JSON.stringify(logs)).not.toMatch(/sk-abcdefghijkl|correcthorse/);
  });
});

describe('path hardening through the tools', () => {
  it('rejects symlinks that escape the project in targetFiles and worktree-style paths', async () => {
    env = await makeEnv();
    const { symlinkSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const outside = mkdtempSync(join(tmpdir(), 'chm-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'x');
    symlinkSync(outside, join(env.repo, 'link'));
    const r = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'x',
      targetFiles: ['link/secret.txt'],
    });
    expect(r.success).toBe(false);
    expect(env.mock.calls).toHaveLength(0);
  });

  it('keeps projectPath inside CODEX_HELPER_ALLOWED_ROOTS', async () => {
    env = await makeEnv({ allowedRoots: ['/nonexistent-root-for-test'] });
    const r = await env.call('codex_ask', { projectPath: env.repo, prompt: 'x' });
    expect(r.success).toBe(false);
    expect(r.errors[0]?.code).toBe('PATH_NOT_ALLOWED');
  });

  it('refuses injection-shaped refs for worktrees and merges', async () => {
    env = await makeEnv();
    const r = await env.call('codex_review_diff', { projectPath: env.repo, base: '--output=/tmp/pwn' });
    expect(r.errors[0]?.code).toBe('INVALID_INPUT');
    expect(env.mock.calls).toHaveLength(0);
  });
});

describe('retention', () => {
  it('purges old finished tasks with their events and results, and keeps recent and running ones', async () => {
    env = await makeEnv();
    const old = await env.call('codex_ask', { projectPath: env.repo, prompt: 'old' });
    const fresh = await env.call('codex_ask', { projectPath: env.repo, prompt: 'fresh' });
    const store = env.app.ctx.store;
    store.updateTask(old.taskId as string, {
      created_at: new Date(Date.now() - 90 * 86400_000).toISOString(),
    });
    expect(store.purgeOlderThan(30)).toBe(1);
    expect(store.getTask(old.taskId as string)).toBeUndefined();
    expect(store.getTask(fresh.taskId as string)).toBeDefined();
    expect(store.purgeOlderThan(0)).toBe(0); // 0 = keep everything
  });

  it('stores only metadata when storePrompts is off', async () => {
    env = await makeEnv({ storePrompts: false });
    const r = await env.call('codex_ask', {
      projectPath: env.repo,
      prompt: 'private question about payroll',
    });
    const row = env.app.ctx.store.getTask(r.taskId as string);
    expect(JSON.stringify(row)).not.toContain('payroll');
    const sessions = await env.call('codex_session_list', { projectPath: env.repo });
    const logs = await env.call('codex_task_logs', { taskId: r.taskId });
    const list = await env.call('codex_task_list', {});
    expect(JSON.stringify([sessions, logs, list])).not.toContain('payroll');
  });
});

describe('documentation stays in sync with the code', () => {
  const read = (p: string): string => readFileSync(p, 'utf8');
  const names = new Set(allTools().map((t) => t.name));
  const docFiles = [
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'skills/codex-collaboration/SKILL.md',
    'examples/usage.md',
  ].concat(
    ['architecture', 'providers', 'security', 'configuration', 'troubleshooting'].map((n) => `docs/${n}.md`),
  );

  it('docs/tools.md matches the registered tools (run `npm run build && npm run docs`)', () => {
    expect(read('docs/tools.md')).toBe(renderToolsDoc(allTools()));
  });

  it('every codex_* tool mentioned anywhere in the docs exists', () => {
    for (const f of docFiles) {
      for (const m of read(f).matchAll(/\bcodex_[a-z_]+\b/g)) {
        const name = m[0];
        if (name.endsWith('_')) continue; // prefixes such as codex_task_ or codex_worktree_
        expect(names.has(name), `${f} mentions unknown tool ${name}`).toBe(true);
      }
    }
  });

  it('every environment variable in .env.example is documented', () => {
    const doc = read('docs/configuration.md');
    for (const m of read('.env.example').matchAll(/^([A-Z_]+)=/gm)) {
      expect(doc.includes(m[1] as string), `docs/configuration.md lacks ${m[1]}`).toBe(true);
    }
  });

  it('skill has valid frontmatter and install scripts are executable and ship in the package', () => {
    const skill = read('skills/codex-collaboration/SKILL.md');
    expect(skill).toMatch(/^---\nname: codex-collaboration\ndescription: .+\n---\n/);
    for (const f of ['install.sh', 'uninstall.sh', 'doctor.sh']) {
      expect(statSync(join('scripts', f)).mode & 0o111, `${f} must be executable`).not.toBe(0);
    }
    const pkg = JSON.parse(read('package.json')) as { files: string[]; bin: Record<string, string> };
    for (const d of ['dist', 'skills', 'scripts', 'docs', 'examples']) expect(pkg.files).toContain(d);
    expect(pkg.bin['codex-helper-mcp']).toBe('dist/index.js');
    void chmodSync;
    void existsSync;
    void mkdirSync;
  });
});
