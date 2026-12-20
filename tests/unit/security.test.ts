import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { resolveInside, resolveProjectPath } from '../../src/security/paths.js';
import { isDestructiveCommand, resolvePolicy } from '../../src/security/policy.js';
import { isSensitiveFile, redactDeep, redactString } from '../../src/security/redact.js';

const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'chm-sec-')));

describe('redaction', () => {
  it('masks common credential shapes', () => {
    const s = redactString(
      'key sk-abcdefghijklmnopqrstuvwxyz123456 and Bearer abcdefghijklmnop and password=hunter2hunter ghp_abcdefghijklmnopqrstuvwxyz0123',
    );
    expect(s).not.toMatch(/sk-abcdef|abcdefghijklmnop|hunter2|ghp_abc/);
    expect(s).toContain('[REDACTED');
  });
  it('masks sensitive object keys deeply', () => {
    expect(redactDeep({ a: { apiKey: 'xyz123456', note: 'ok' } })).toEqual({
      a: { apiKey: '[REDACTED]', note: 'ok' },
    });
  });
  it('flags sensitive files', () => {
    expect(isSensitiveFile('.env')).toBe(true);
    expect(isSensitiveFile('config/.env.local')).toBe(true);
    expect(isSensitiveFile('src/index.ts')).toBe(false);
  });
});

describe('paths', () => {
  it('rejects relative, missing and non-directory project paths', () => {
    const cfg = { allowedRoots: [] as string[] };
    expect(() => resolveProjectPath('relative/dir', cfg)).toThrow(/absolute/);
    expect(() => resolveProjectPath('/definitely/not/here', cfg)).toThrow(/does not exist/);
    const d = tmp();
    writeFileSync(join(d, 'f'), 'x');
    expect(() => resolveProjectPath(join(d, 'f'), cfg)).toThrow(/not a directory/);
  });
  it('enforces allowed roots', () => {
    const root = tmp();
    const other = tmp();
    expect(resolveProjectPath(root, { allowedRoots: [root] })).toBe(root);
    expect(() => resolveProjectPath(other, { allowedRoots: [root] })).toThrow(/outside the allowed roots/);
  });
  it('blocks traversal and escaping symlinks', () => {
    const root = tmp();
    const outside = tmp();
    mkdirSync(join(root, 'src'));
    symlinkSync(outside, join(root, 'link'));
    expect(resolveInside(root, 'src/a.ts')).toBe('src/a.ts');
    expect(() => resolveInside(root, '../etc/passwd')).toThrow(/escapes/);
    expect(() => resolveInside(root, 'src/../../x')).toThrow(/escapes/);
    expect(() => resolveInside(root, 'link/secret.txt')).toThrow(/outside the project root/);
    expect(() => resolveInside(root, 'a\0b')).toThrow(/NUL/);
  });
});

describe('policy', () => {
  const cfg = { maxSandbox: 'workspace-write' as const, allowNetwork: false };
  it('keeps advisory tools read-only', () => {
    expect(() =>
      resolvePolicy(
        { category: 'advisory', defaultSandbox: 'read-only', requestedSandbox: 'workspace-write' },
        cfg,
      ),
    ).toThrow(/read-only/);
  });
  it('never exceeds the server limit', () => {
    expect(() =>
      resolvePolicy(
        {
          category: 'development',
          defaultSandbox: 'workspace-write',
          requestedSandbox: 'danger-full-access',
        },
        cfg,
      ),
    ).toThrow(/exceeds the server limit/);
  });
  it('requires server opt-in for network', () => {
    expect(() =>
      resolvePolicy(
        { category: 'development', defaultSandbox: 'workspace-write', requestedNetwork: true },
        cfg,
      ),
    ).toThrow(/Network access is disabled/);
    expect(
      resolvePolicy(
        { category: 'development', defaultSandbox: 'workspace-write', requestedNetwork: true },
        { ...cfg, allowNetwork: true },
      ).network,
    ).toBe(true);
  });
  it('allows tightening', () => {
    expect(
      resolvePolicy(
        { category: 'development', defaultSandbox: 'workspace-write', requestedSandbox: 'read-only' },
        cfg,
      ).sandbox,
    ).toBe('read-only');
  });
  it('detects destructive commands', () => {
    for (const c of ['rm -rf /', 'git reset --hard', 'git push --force', 'git clean -fd', 'git stash drop'])
      expect(isDestructiveCommand(c)).toBe(true);
    expect(isDestructiveCommand('npm test')).toBe(false);
  });
});

describe('config', () => {
  it('has secure defaults', () => {
    const c = loadConfig({});
    expect(c.maxConcurrency).toBe(2);
    expect(c.maxReviewIterations).toBe(3);
    expect(c.allowNetwork).toBe(false);
    expect(c.provider).toBe('codex-sdk');
    expect(c.http).toBeUndefined();
  });
  it('rejects HTTP without a token and invalid values', () => {
    expect(() => loadConfig({ CODEX_HELPER_HTTP_PORT: '8080' })).toThrow(/TOKEN/);
    expect(() => loadConfig({ CODEX_HELPER_MAX_SANDBOX: 'yolo' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ CODEX_HELPER_MAX_CONCURRENCY: '0' })).toThrow(/Invalid configuration/);
  });
});
