import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractJson, parseReviewPayload, verifyFindings } from '../../src/orchestration/findings.js';
import type { Finding } from '../../src/schemas/common.js';

const f = (o: Partial<Finding>): Finding => ({
  severity: 'high',
  category: 'bug',
  filePath: 'a.ts',
  line: 2,
  description: 'd',
  evidence: 'const x = y + 1;',
  proposedFix: 'fix',
  confidence: 0.9,
  ...o,
});

describe('finding verification', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chm-find-')));
  writeFileSync(join(root, 'a.ts'), 'line one\nconst x = y + 1;\nline three\n');

  it('verifies findings whose evidence is near the cited line', () => {
    const r = verifyFindings(root, [f({})]);
    expect(r.verified).toHaveLength(1);
    expect(r.verified[0]?.verified).toBe(true);
  });
  it('keeps real-file findings with bad evidence but caps confidence', () => {
    const r = verifyFindings(root, [f({ evidence: 'totally invented code here' })]);
    expect(r.unverified[0]?.verified).toBe(false);
    expect(r.unverified[0]?.confidence).toBeLessThanOrEqual(0.3);
  });
  it('rejects missing files, out-of-range lines and escaping paths', () => {
    const r = verifyFindings(root, [
      f({ filePath: 'nope.ts' }),
      f({ line: 99 }),
      f({ filePath: '../../etc/passwd' }),
    ]);
    expect(r.rejected).toHaveLength(3);
    expect(r.verified).toHaveLength(0);
  });
});

describe('review payload parsing', () => {
  const payload = { summary: 's', verdict: 'fail', findings: [f({})] };
  it('parses bare and fenced JSON', () => {
    expect(parseReviewPayload(JSON.stringify(payload)).verdict).toBe('fail');
    expect(parseReviewPayload('here:\n```json\n' + JSON.stringify(payload) + '\n```').findings).toHaveLength(
      1,
    );
  });
  it('rejects invalid payloads', () => {
    expect(() => parseReviewPayload('{"summary":"x"}')).toThrow();
    expect(() => extractJson('no json')).toThrow();
  });
});
