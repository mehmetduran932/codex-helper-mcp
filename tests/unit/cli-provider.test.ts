import { describe, expect, it } from 'vitest';
import { buildExecArgs, CodexCLIProvider } from '../../src/providers/codex-cli/index.js';
import type { ProviderRunRequest } from '../../src/providers/types.js';

const base = (o: Partial<ProviderRunRequest> = {}): ProviderRunRequest => ({
  cwd: '/work/p',
  prompt: 'do it',
  sandbox: 'read-only',
  approval: 'never',
  networkAccess: false,
  signal: new AbortController().signal,
  onEvent: () => undefined,
  ...o,
});

describe('codex exec argument builder', () => {
  it('builds a fresh read-only run with prompt on stdin', () => {
    const a = buildExecArgs(base({ model: 'm1', reasoningEffort: 'high' }));
    expect(a.slice(0, 2)).toEqual(['exec', '--json']);
    expect(a).toContain('--skip-git-repo-check');
    expect(a).toEqual(expect.arrayContaining(['-C', '/work/p', '-s', 'read-only', '-m', 'm1']));
    expect(a).toContain('model_reasoning_effort="high"');
    expect(a.at(-1)).toBe('-');
  });
  it('uses resume with config-based sandbox', () => {
    const a = buildExecArgs(base({ threadId: 'abc', sandbox: 'workspace-write' }));
    expect(a.slice(0, 3)).toEqual(['exec', 'resume', '--json']);
    expect(a).toContain('sandbox_mode="workspace-write"');
    expect(a).not.toContain('-C');
    expect(a.slice(-2)).toEqual(['abc', '-']);
  });
  it('never splices hostile text into the argument vector as shell syntax', () => {
    const a = buildExecArgs(base({ model: 'x; rm -rf /', cwd: '/tmp/$(whoami)' }));
    expect(a).toContain('x; rm -rf /'); // passed as a single argv entry, no shell involved
    expect(a.filter((x) => x.includes('rm -rf')).length).toBe(1);
  });
  it('adds network only for workspace-write', () => {
    expect(buildExecArgs(base({ sandbox: 'workspace-write', networkAccess: true }))).toContain(
      'sandbox_workspace_write.network_access=true',
    );
    expect(buildExecArgs(base({ networkAccess: true })).join(' ')).not.toContain('network_access');
  });
  it('rejects unsupported parameters explicitly', () => {
    const p = new CodexCLIProvider({ command: 'codex', prefixArgs: [], source: 'path' });
    expect(() => p.validate({ approval: 'on-request' })).toThrow(/only supports approvalPolicy "never"/);
    expect(() => p.validate({ approval: 'never', threadId: 't', additionalDirs: ['/x'] })).toThrow(
      /resuming/,
    );
  });
});
