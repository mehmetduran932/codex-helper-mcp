import { describe, expect, it } from 'vitest';
import { reconcileTestResults } from '../../src/orchestration/test-results.js';
import type { TestResult } from '../../src/schemas/common.js';

const reported = (overrides: Partial<TestResult> = {}): TestResult => ({
  command: 'npm test',
  exitCode: null,
  passed: true,
  summary: 'Tests passed',
  ...overrides,
});

describe('test result reconciliation', () => {
  it('marks unobserved commands unverified', () => {
    const warnings: string[] = [];
    expect(reconcileTestResults([reported()], [], warnings)).toEqual([
      reported({ passed: false, summary: 'UNVERIFIED (command not observed). Tests passed' }),
    ]);
    expect(warnings).toEqual(['Reported test command was never executed by Codex: npm test']);
  });

  it('uses observed exit codes when the reported pass status disagrees', () => {
    const warnings: string[] = [];
    expect(
      reconcileTestResults(
        [reported()],
        [{ command: 'npm test -- --runInBand', exitCode: 1, status: 'failed' }],
        warnings,
      ),
    ).toEqual([reported({ exitCode: 1, passed: false })]);
    expect(warnings).toEqual(['Codex claimed passed=true but exit code was 1: npm test']);
  });

  it('preserves reported exit codes when the observed command has none', () => {
    const warnings: string[] = [];
    expect(
      reconcileTestResults(
        [reported({ exitCode: 0 })],
        [{ command: 'npm test', status: 'running' }],
        warnings,
      ),
    ).toEqual([reported({ exitCode: 0 })]);
    expect(warnings).toEqual([]);
  });
});
