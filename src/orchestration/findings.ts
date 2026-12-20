import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { findingSchema, type Finding, type VerifiedFinding } from '../schemas/common.js';
import { resolveInside } from '../security/paths.js';

/** JSON Schema handed to Codex (`outputSchema`) so review output is machine-readable. */
export const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'verdict', 'findings'],
  properties: {
    summary: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'pass_with_notes', 'fail'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'severity',
          'category',
          'filePath',
          'line',
          'description',
          'evidence',
          'proposedFix',
          'confidence',
        ],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          category: { type: 'string' },
          filePath: { type: 'string' },
          line: { type: 'integer' },
          description: { type: 'string' },
          evidence: { type: 'string' },
          proposedFix: { type: 'string' },
          confidence: { type: 'number' },
        },
      },
    },
  },
} as const;

export const TEST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'results'],
  properties: {
    summary: { type: 'string' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode', 'passed', 'summary'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: ['integer', 'null'] },
          passed: { type: 'boolean' },
          summary: { type: 'string' },
        },
      },
    },
  },
} as const;

export const reviewPayloadSchema = z.object({
  summary: z.string(),
  verdict: z.enum(['pass', 'pass_with_notes', 'fail']),
  findings: z.array(findingSchema),
});
export type ReviewPayload = z.infer<typeof reviewPayloadSchema>;

export function parseReviewPayload(text: string): ReviewPayload {
  const raw = extractJson(text);
  return reviewPayloadSchema.parse(raw);
}

/** Accepts bare JSON or JSON inside a markdown fence. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
    if (fence?.[1]) return JSON.parse(fence[1]);
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Codex did not return JSON');
  }
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

export interface VerificationOutcome {
  verified: VerifiedFinding[];
  /** File and line exist but the quoted evidence was not found nearby: kept, confidence capped, flagged. */
  unverified: VerifiedFinding[];
  /** File missing, outside the project or line out of range: discarded as likely hallucinations. */
  rejected: Array<{ finding: Finding; reason: string }>;
}

/**
 * Ties every finding to real code: file must exist inside the project, the line must be in range and
 * the evidence snippet must occur within a window around the cited line.
 */
export function verifyFindings(root: string, findings: Finding[], window = 20): VerificationOutcome {
  const out: VerificationOutcome = { verified: [], unverified: [], rejected: [] };
  for (const f of findings) {
    let rel: string;
    try {
      rel = resolveInside(root, f.filePath);
    } catch (err) {
      out.rejected.push({ finding: f, reason: (err as Error).message });
      continue;
    }
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      out.rejected.push({ finding: f, reason: `File not found: ${rel}` });
      continue;
    }
    const lines = readFileSync(abs, 'utf8').split('\n');
    if (f.line < 1 || f.line > lines.length) {
      out.rejected.push({ finding: f, reason: `Line ${f.line} is outside ${rel} (${lines.length} lines)` });
      continue;
    }
    const from = Math.max(0, f.line - 1 - window);
    const to = Math.min(lines.length, f.line + window);
    const haystack = norm(lines.slice(from, to).join(' '));
    const needles = f.evidence
      .split('\n')
      .map(norm)
      .filter((l) => l.length >= 6);
    const found = needles.length === 0 ? false : needles.some((n) => haystack.includes(n));
    const base = { ...f, filePath: rel };
    if (found) out.verified.push({ ...base, verified: true });
    else out.unverified.push({ ...base, confidence: Math.min(f.confidence, 0.3), verified: false });
  }
  return out;
}
