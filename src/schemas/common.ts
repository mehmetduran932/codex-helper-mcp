import { z } from 'zod';
import { PROVIDER_IDS, SANDBOX_MODES } from '../config/index.js';

export const sandboxModeSchema = z.enum(SANDBOX_MODES);
export const providerSchema = z.enum(PROVIDER_IDS);
export const approvalPolicySchema = z.enum(['never', 'on-request', 'untrusted', 'on-failure']);
export const executionModeSchema = z.enum([
  'advisor',
  'reviewer',
  'developer',
  'collaborative',
  'debate',
  'debug',
  'auto',
]);
export type ExecutionMode = z.infer<typeof executionModeSchema>;

export const severitySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);

export const findingSchema = z.object({
  severity: severitySchema,
  category: z.string().min(1).max(80),
  filePath: z.string().min(1),
  line: z.number().int().min(1),
  description: z.string().min(1),
  evidence: z.string().min(1),
  proposedFix: z.string(),
  confidence: z.number().min(0).max(1),
});
export type Finding = z.infer<typeof findingSchema>;

export interface VerifiedFinding extends Finding {
  /** True when the cited file/line exists and the evidence text was found next to that line. */
  verified: boolean;
}

export const testResultSchema = z.object({
  command: z.string(),
  exitCode: z.number().int().nullable(),
  passed: z.boolean(),
  summary: z.string(),
});
export type TestResult = z.infer<typeof testResultSchema>;

/** Parameters shared by (almost) every task-creating tool. */
export const commonTaskShape = {
  projectPath: z.string().min(1).describe('Absolute path of the project directory Codex works in.'),
  context: z
    .string()
    .max(60_000)
    .optional()
    .describe(
      'Extra background from Claude: goals, decisions, previous results. Do not paste whole files; name them in targetFiles instead.',
    ),
  targetFiles: z
    .array(z.string().min(1))
    .max(200)
    .optional()
    .describe('Project-relative files Codex should focus on. Codex reads them itself.'),
  allowedPaths: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe('For write tasks: the only paths Codex may modify. Violations are reported.'),
  excludedPaths: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe('Paths Codex must not modify or read.'),
  instructions: z
    .string()
    .max(20_000)
    .optional()
    .describe('Additional constraints or conventions to follow.'),
  acceptanceCriteria: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe('Concrete, checkable conditions for the task to count as done.'),
  model: z.string().min(1).optional().describe('Model name; discover valid values with codex_list_models.'),
  reasoningEffort: z
    .string()
    .min(1)
    .optional()
    .describe('Reasoning effort; discover valid values per model with codex_list_models.'),
  sessionId: z
    .string()
    .optional()
    .describe('Resume an existing Codex session created by codex_session_create or a previous call.'),
  sandboxMode: sandboxModeSchema
    .optional()
    .describe('Can only tighten the tool default; never exceeds the server limit.'),
  approvalPolicy: approvalPolicySchema.optional().describe('Headless runs normally use "never".'),
  executionMode: executionModeSchema
    .optional()
    .describe('Agent working mode; advisor/reviewer/debate force read-only.'),
  timeout: z.number().int().min(1000).max(86_400_000).optional().describe('Timeout in milliseconds.'),
  priority: z.number().int().min(-10).max(10).optional().describe('Higher runs first when tasks are queued.'),
  async: z
    .boolean()
    .optional()
    .describe('true: return a taskId immediately; poll with codex_task_status / codex_task_wait.'),
  maxRetries: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe('Automatic retries with exponential backoff for transient failures.'),
  dependencies: z
    .array(z.string())
    .max(50)
    .optional()
    .describe('Task IDs that must complete before this task starts.'),
  provider: providerSchema.optional().describe('Override the default provider.'),
  networkAccess: z.boolean().optional().describe('Allow network inside the sandbox (needs server opt-in).'),
  worktreeMode: z
    .enum(['shared', 'isolated', 'readonly'])
    .optional()
    .describe(
      'Workspace strategy. shared: work in the project directory (sequential tasks). isolated: write tasks get their own Git worktree/branch (parallel development). readonly: analysis only, forces read-only.',
    ),
  worktreeId: z
    .string()
    .optional()
    .describe('Run inside an existing worktree created with codex_worktree_create.'),
  requireCleanTree: z
    .boolean()
    .optional()
    .describe('Refuse to start a shared-workspace write task while uncommitted changes exist.'),
  previousTaskIds: z
    .array(z.string())
    .max(5)
    .optional()
    .describe('Earlier task IDs whose summaries/results are handed to Codex as context.'),
} as const;

export const commonTaskSchema = z.object(commonTaskShape);
export type CommonTaskParams = z.infer<typeof commonTaskSchema>;

export const pageShape = {
  offset: z.number().int().min(0).optional().describe('Character offset for paging large output.'),
  limit: z
    .number()
    .int()
    .min(100)
    .max(50_000)
    .optional()
    .describe('Maximum characters to return (default 8000).'),
} as const;

/** Output schema advertised for every tool (MCP structuredContent). Fields are loose by design. */
export const responseShape = {
  success: z.boolean(),
  taskId: z.string().optional(),
  sessionId: z.string().optional(),
  status: z.string(),
  provider: z.string().optional(),
  summary: z.string(),
  output: z.string().optional(),
  outputTruncated: z.boolean().optional(),
  outputTotalChars: z.number().optional(),
  nextOffset: z.number().nullable().optional(),
  changedFiles: z.array(z.string()),
  testResults: z.array(z.unknown()),
  findings: z.array(z.unknown()),
  warnings: z.array(z.string()),
  errors: z.array(z.object({ code: z.string(), message: z.string() })),
  durationMs: z.number().optional(),
  data: z.unknown().optional(),
} as const;
