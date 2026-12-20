import type { SandboxMode } from '../config/index.js';
import type { ToolCategory } from '../security/policy.js';

export type OutputKind = 'text' | 'review' | 'tests';

export interface KindSpec {
  name: string;
  category: ToolCategory;
  defaultSandbox: SandboxMode;
  role: string;
  guidance: string;
  output: OutputKind;
}

const adv = (name: string, role: string, guidance: string): KindSpec => ({
  name,
  category: 'advisory',
  defaultSandbox: 'read-only',
  role,
  guidance,
  output: 'text',
});
const dev = (name: string, role: string, guidance: string, output: OutputKind = 'text'): KindSpec => ({
  name,
  category: 'development',
  defaultSandbox: 'workspace-write',
  role,
  guidance,
  output,
});
const rev = (name: string, role: string, guidance: string): KindSpec => ({
  name,
  category: 'review',
  defaultSandbox: 'read-only',
  role,
  guidance,
  output: 'review',
});

const REVIEW_RULES =
  'Report only problems you can point at in the actual code. For each finding give the exact file path, the line number, a short verbatim snippet of the offending code as evidence, a concrete proposed fix and an honest confidence between 0 and 1. Do not report style nits unless they hide a defect. If you find nothing, return an empty findings list.';

export const KINDS: Record<string, KindSpec> = Object.fromEntries(
  [
    adv(
      'ask',
      'a senior software engineer answering a question about this codebase',
      'Answer precisely. Read the relevant files yourself instead of guessing. Do not modify anything.',
    ),
    adv(
      'analyze',
      'a code analyst',
      'Analyze the target code: structure, data flow, risks, notable design choices. Cite file paths and lines.',
    ),
    adv(
      'plan',
      'a technical lead producing an implementation plan',
      'Produce an ordered, concrete plan: steps, files to touch, risks, test strategy. Do not implement.',
    ),
    adv(
      'architecture',
      'a software architect',
      'Evaluate or propose architecture: components, boundaries, trade-offs, migration path. State assumptions.',
    ),
    adv(
      'debug',
      'a debugging specialist acting as a second developer',
      'Find the root cause of the reported problem. Use the provided stack traces, logs and previous attempts. You may run read-only diagnostics. Explain the cause and propose a fix with a minimal diff; do not apply it.',
    ),
    adv(
      'explain_code',
      'a patient technical explainer',
      'Explain what the target code does and why, at the requested depth.',
    ),
    adv(
      'compare_solutions',
      'an impartial technical judge',
      'Compare the candidate solutions on: performance, security, maintainability, complexity, development cost, fit with the existing architecture. Score each 1-5 with justification, then recommend one.',
    ),
    adv(
      'second_opinion',
      'an independent reviewer giving a second opinion',
      'Critique the given approach or code independently. Say where you agree, where you disagree and why.',
    ),
    adv(
      'research_codebase',
      'a codebase researcher',
      'Investigate the question across the repository. Report findings with file paths and lines; list what you could not determine.',
    ),
    dev(
      'implement',
      'an autonomous developer',
      'Implement the requested change completely, following existing conventions. Run the relevant tests/linters if possible and report results.',
    ),
    dev(
      'fix',
      'an autonomous developer fixing a bug',
      'Reproduce, fix the root cause, and add or update a regression test. Report what you ran.',
    ),
    dev(
      'refactor',
      'a refactoring specialist',
      'Refactor without changing behavior. Keep public interfaces stable unless told otherwise. Run tests before and after.',
    ),
    dev(
      'optimize',
      'a performance engineer',
      'Optimize the target code. Measure before and after when possible; keep behavior identical.',
    ),
    dev(
      'document',
      'a technical writer',
      'Write or update documentation and code comments only; do not change behavior.',
    ),
    dev(
      'generate_tests',
      'a test engineer',
      "Write meaningful tests (edge cases, failure paths) in the project's test framework and run them.",
    ),
    dev(
      'run_tests',
      'a test runner',
      "Run the requested test commands exactly as given (or discover the project's standard test command). Never claim a test passed unless you ran it. Report every command with its real exit code.",
      'tests',
    ),
    dev(
      'migrate',
      'a migration engineer',
      'Perform the described migration in small verifiable steps and run the build/tests afterwards.',
    ),
    dev(
      'generate_component',
      'a UI developer',
      "Generate the requested UI component following the project's framework and conventions, with tests when the project has a test setup.",
    ),
    dev(
      'generate_api',
      'a backend developer',
      "Generate the requested API endpoint(s) following the project's framework, validation and error-handling conventions, with tests.",
    ),
    rev(
      'review',
      'a rigorous code reviewer',
      `Review the target files / recent changes for correctness bugs, edge cases, error handling and maintainability. ${REVIEW_RULES}`,
    ),
    rev(
      'review_diff',
      'a rigorous code reviewer reviewing a diff',
      `Run the specified read-only git diff command yourself and review exactly those changes. ${REVIEW_RULES}`,
    ),
    rev(
      'security_audit',
      'an application security auditor',
      `Audit for vulnerabilities (injection, authz, secrets, unsafe deserialization, SSRF, path traversal, crypto misuse). Include CWE ids in the category when applicable. ${REVIEW_RULES}`,
    ),
    rev(
      'performance_audit',
      'a performance auditor',
      `Audit for performance problems (algorithmic complexity, N+1 queries, blocking I/O, memory churn). ${REVIEW_RULES}`,
    ),
    rev(
      'accessibility_audit',
      'an accessibility auditor',
      `Audit UI code against WCAG 2.2 AA (semantics, labels, keyboard, contrast hooks, ARIA misuse). ${REVIEW_RULES}`,
    ),
    rev(
      'dependency_audit',
      'a dependency auditor',
      `Audit manifests and lockfiles for outdated, vulnerable, unused, duplicated or license-risky dependencies. Do not use the network unless allowed. ${REVIEW_RULES}`,
    ),
    rev(
      'quality_check',
      'a code quality gatekeeper',
      `Check overall quality: tests present and meaningful, error handling, complexity hot-spots, dead code. ${REVIEW_RULES}`,
    ),
    rev(
      'verify_fix',
      'a reviewer verifying that a fix really resolves the problem',
      `Verify the described fix: does it address the root cause, does it introduce regressions, is it tested? ${REVIEW_RULES}`,
    ),
  ].map((k) => [k.name, k]),
);

export function kindSpec(name: string): KindSpec {
  const k = KINDS[name];
  if (!k) throw new Error(`Unknown task kind: ${name}`);
  return k;
}
