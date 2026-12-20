import { z } from 'zod';
import { isDestructiveCommand } from '../security/policy.js';
import { commonTaskShape } from '../schemas/common.js';
import { HelperError } from '../utils/errors.js';
import { KINDS } from '../orchestration/kinds.js';
import { defineTool, type ToolDef } from './define.js';

type Sections = Array<{ title: string; body: string }>;

interface KindToolSpec {
  kind: string;
  description: string;
  /** Extra input fields beyond the common ones. */
  extra?: z.ZodRawShape;
  promptRequired?: boolean;
  defaultPrompt?: string;
  sections?: (args: Record<string, unknown>) => Sections;
  prompt?: (args: Record<string, unknown>) => string;
}

const GIT_REF = /^[A-Za-z0-9._/@~^{}-]{1,200}$/;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

const SPECS: KindToolSpec[] = [
  {
    kind: 'ask',
    promptRequired: true,
    description:
      'Ask Codex a question about the codebase or a technical topic. Read-only; Codex reads the files itself. Use for quick independent answers.',
  },
  {
    kind: 'analyze',
    promptRequired: true,
    description: 'Have Codex analyze code or a subsystem (structure, data flow, risks). Read-only.',
  },
  {
    kind: 'plan',
    promptRequired: true,
    description:
      'Get an independent implementation plan from Codex (steps, files, risks, tests). Read-only; nothing is implemented.',
  },
  {
    kind: 'architecture',
    promptRequired: true,
    description:
      'Ask Codex for architecture advice or a critique of an architecture decision. Use for complex design decisions where a second view helps. Read-only.',
  },
  {
    kind: 'debug',
    promptRequired: true,
    description:
      'Hand a hard bug to Codex as a second developer. Provide stack traces, logs, previous attempts, expected vs actual behaviour. Read-only: Codex diagnoses and proposes a fix; Claude applies or delegates it.',
    extra: {
      stackTrace: z.string().max(30_000).optional(),
      errorLogs: z.string().max(30_000).optional(),
      previousAttempts: z
        .array(z.string().max(4000))
        .max(20)
        .optional()
        .describe('What Claude already tried and why it failed.'),
      expectedBehavior: z.string().max(4000).optional(),
      actualBehavior: z.string().max(4000).optional(),
    },
    sections: (a) => [
      { title: 'Expected behaviour', body: str(a['expectedBehavior']) ?? '' },
      { title: 'Actual behaviour', body: str(a['actualBehavior']) ?? '' },
      { title: 'Stack trace', body: str(a['stackTrace']) ?? '' },
      { title: 'Error logs', body: str(a['errorLogs']) ?? '' },
      {
        title: 'Previous attempts (do not repeat these)',
        body: ((a['previousAttempts'] as string[] | undefined) ?? [])
          .map((p, i) => `${i + 1}. ${p}`)
          .join('\n'),
      },
    ],
  },
  {
    kind: 'explain_code',
    description: 'Have Codex explain what code does and why. Read-only.',
    extra: { depth: z.enum(['brief', 'detailed']).optional() },
    prompt: (a) =>
      `${str(a['prompt']) ?? 'Explain the target files.'} Depth: ${str(a['depth']) ?? 'detailed'}.`,
  },
  {
    kind: 'compare_solutions',
    promptRequired: true,
    description:
      "Debate mode: give Codex the problem and two or more candidate solutions (e.g. Claude's and its own) and get a scored comparison on performance, security, maintainability, complexity, cost and fit. Read-only.",
    extra: {
      solutions: z
        .array(z.object({ name: z.string().min(1).max(80), description: z.string().min(1).max(12_000) }))
        .min(2)
        .max(6),
      criteria: z.array(z.string().max(120)).max(12).optional().describe('Override the default criteria.'),
    },
    sections: (a) => [
      {
        title: 'Candidate solutions',
        body: ((a['solutions'] as Array<{ name: string; description: string }>) ?? [])
          .map((s) => `### ${s.name}\n${s.description}`)
          .join('\n\n'),
      },
      {
        title: 'Criteria',
        body: (
          (a['criteria'] as string[] | undefined) ?? [
            'performance',
            'security',
            'maintainability',
            'complexity',
            'development cost',
            'fit with the existing architecture',
          ]
        ).join(', '),
      },
    ],
  },
  {
    kind: 'second_opinion',
    promptRequired: true,
    description:
      'Ask Codex for an independent second opinion on an approach, design or piece of code Claude produced. Read-only.',
    extra: {
      claudeApproach: z
        .string()
        .max(20_000)
        .optional()
        .describe('The approach or reasoning to be critiqued.'),
    },
    sections: (a) => [{ title: 'Approach to critique', body: str(a['claudeApproach']) ?? '' }],
  },
  {
    kind: 'research_codebase',
    promptRequired: true,
    description:
      'Have Codex investigate a question across the repository and report findings with file paths and lines. Read-only.',
  },

  {
    kind: 'implement',
    promptRequired: true,
    description:
      'Delegate an implementation task to Codex, which writes code (and runs tests) in the workspace. Requires Git. Set allowedPaths to confine it. Nothing is committed automatically. Verify the result before accepting.',
  },
  {
    kind: 'fix',
    promptRequired: true,
    description:
      'Delegate a bug fix to Codex (reproduce, fix root cause, add regression test). Requires Git.',
    extra: { errorLogs: z.string().max(30_000).optional(), stackTrace: z.string().max(30_000).optional() },
    sections: (a) => [
      { title: 'Stack trace', body: str(a['stackTrace']) ?? '' },
      { title: 'Error logs', body: str(a['errorLogs']) ?? '' },
    ],
  },
  {
    kind: 'refactor',
    promptRequired: true,
    description: 'Delegate a behaviour-preserving refactor to Codex. Requires Git.',
  },
  {
    kind: 'optimize',
    promptRequired: true,
    description: 'Delegate a performance optimization to Codex. Requires Git.',
  },
  {
    kind: 'document',
    promptRequired: true,
    description: 'Have Codex write or update documentation and comments only. Requires Git.',
  },
  {
    kind: 'generate_tests',
    promptRequired: true,
    description: 'Have Codex write tests for the target code and run them. Requires Git.',
  },
  {
    kind: 'run_tests',
    description:
      'Have Codex run test commands and report real exit codes. Reported results are cross-checked against the commands Codex actually executed.',
    extra: {
      commands: z
        .array(z.string().min(1).max(300))
        .max(10)
        .optional()
        .describe('Exact commands to run; omitted = project default test command.'),
    },
    prompt: (a) => {
      const cmds = (a['commands'] as string[] | undefined) ?? [];
      for (const c of cmds)
        if (isDestructiveCommand(c))
          throw new HelperError('POLICY_VIOLATION', `Refusing destructive test command: ${c}`);
      return cmds.length
        ? `Run exactly these commands and report each result:\n${cmds.map((c) => `- ${c}`).join('\n')}`
        : "Discover and run the project's standard test command(s) and report each result.";
    },
  },
  {
    kind: 'migrate',
    promptRequired: true,
    description:
      'Delegate a migration (framework/API/library/language version) to Codex in verified steps. Requires Git.',
  },
  {
    kind: 'generate_component',
    promptRequired: true,
    description:
      'Have Codex generate a UI component (e.g. Angular/React/Vue) following project conventions. Requires Git.',
    extra: { framework: z.string().max(60).optional(), componentName: z.string().max(100).optional() },
    sections: (a) => [
      {
        title: 'Component',
        body: [
          str(a['framework']) && `Framework: ${str(a['framework'])}`,
          str(a['componentName']) && `Name: ${str(a['componentName'])}`,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ],
  },
  {
    kind: 'generate_api',
    promptRequired: true,
    description:
      'Have Codex generate REST/GraphQL endpoints (e.g. Spring Boot, Express, FastAPI) following project conventions. Requires Git.',
    extra: {
      framework: z.string().max(60).optional(),
      apiSpec: z.string().max(30_000).optional().describe('OpenAPI fragment or description of the contract.'),
    },
    sections: (a) => [
      { title: 'Framework', body: str(a['framework']) ?? '' },
      { title: 'API contract', body: str(a['apiSpec']) ?? '' },
    ],
  },

  {
    kind: 'review',
    description:
      'Independent code review by Codex of target files or recent uncommitted changes. Returns structured findings (severity, category, file, line, description, evidence, fix, confidence); each finding is checked against the real file. Read-only.',
    defaultPrompt:
      'Review the target files, or the current uncommitted changes (git diff HEAD, plus untracked files) if no files are given.',
  },
  {
    kind: 'review_diff',
    description:
      'Codex reviews a Git diff (e.g. against a base branch) and returns verified structured findings. Read-only.',
    extra: {
      base: z
        .string()
        .max(200)
        .optional()
        .describe('Git ref to diff against, e.g. main. Default: uncommitted changes vs HEAD.'),
      prompt: z.string().max(20_000).optional(),
    },
    prompt: (a) => {
      const base = str(a['base']);
      if (base && (!GIT_REF.test(base) || base.startsWith('-')))
        throw new HelperError('INVALID_INPUT', `Invalid git ref: ${base}`);
      const cmd = base
        ? `git diff ${base}...HEAD  (and also \`git diff HEAD\` for uncommitted work)`
        : 'git diff HEAD (and list untracked files with git status)';
      return `Review this change: run ${cmd}. ${str(a['prompt']) ?? ''}`.trim();
    },
  },
  {
    kind: 'security_audit',
    description:
      'Security audit by Codex (injection, authz, secrets, traversal, crypto…). Structured, verified findings. Read-only.',
    defaultPrompt:
      'Audit the target files (or the whole project if none are given) for security vulnerabilities.',
  },
  {
    kind: 'performance_audit',
    description: 'Performance audit by Codex. Structured, verified findings. Read-only.',
    defaultPrompt: 'Audit the target files (or the project) for performance problems.',
  },
  {
    kind: 'accessibility_audit',
    description:
      'Accessibility (WCAG 2.2 AA) audit of UI code by Codex. Structured, verified findings. Read-only.',
    defaultPrompt: 'Audit the target UI code for accessibility issues.',
  },
  {
    kind: 'dependency_audit',
    description:
      'Dependency audit (outdated/vulnerable/unused/licence) by Codex from manifests and lockfiles. Read-only.',
    defaultPrompt: 'Audit the project dependencies from the manifests and lockfiles.',
  },
  {
    kind: 'quality_check',
    description:
      'Overall quality gate by Codex (tests, error handling, complexity, dead code). Structured, verified findings. Read-only.',
    defaultPrompt: 'Run a quality check over the target files or the project.',
  },
  {
    kind: 'verify_fix',
    promptRequired: true,
    description:
      'Ask Codex to verify that a fix really resolves the original problem without regressions. Read-only.',
    extra: { originalProblem: z.string().max(10_000).optional() },
    sections: (a) => [{ title: 'Original problem', body: str(a['originalProblem']) ?? '' }],
  },
];

const KIND_NAME_TO_TOOL = (k: string): string => `codex_${k}`;

export function buildKindTools(): ToolDef[] {
  return SPECS.map((spec) => {
    const k = KINDS[spec.kind];
    if (!k) throw new Error(`Spec without kind: ${spec.kind}`);
    const promptField = spec.promptRequired
      ? z.string().min(1).max(30_000)
      : z.string().max(30_000).optional();
    const shape = {
      prompt: promptField.describe('What you want Codex to do or answer.'),
      ...commonTaskShape,
      ...spec.extra,
    } as z.ZodRawShape;
    const readOnly = k.defaultSandbox === 'read-only';
    return defineTool({
      name: KIND_NAME_TO_TOOL(spec.kind),
      title: `Codex: ${spec.kind.replace(/_/g, ' ')}`,
      description: spec.description,
      input: shape,
      readOnly,
      handler: async (args, ctx) => {
        const a = args as Record<string, unknown>;
        const userPrompt = spec.prompt ? spec.prompt(a) : (str(a['prompt']) ?? spec.defaultPrompt ?? '');
        if (!userPrompt) throw new HelperError('INVALID_INPUT', 'prompt is required');
        const { prompt: _p, ...rest } = a;
        const params = Object.fromEntries(Object.keys(commonTaskShape).map((key) => [key, rest[key]]));
        return ctx.tasks.submit({
          kind: spec.kind,
          userPrompt,
          params: params as never,
          sections: spec.sections?.(a),
        });
      },
    });
  });
}

export const KIND_TOOL_NAMES = SPECS.map((s) => KIND_NAME_TO_TOOL(s.kind));
