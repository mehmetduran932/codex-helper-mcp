import { z } from 'zod';
import type { TaskRow, TaskStatus } from '../../database/types.js';
import { KINDS } from '../../orchestration/kinds.js';
import { errorResponse, type ToolResponse } from '../../orchestration/response.js';
import { commonTaskShape, executionModeSchema, pageShape, sandboxModeSchema } from '../../schemas/common.js';
import { HelperError } from '../../utils/errors.js';
import { defineTool, emptyResponse, type ToolContext, type ToolDef } from '../define.js';

const kindEnum = z.enum(Object.keys(KINDS) as [string, ...string[]]);
const STATUS = z.enum([
  'queued',
  'blocked',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]);

const taskBrief = (t: TaskRow): Record<string, unknown> => ({
  taskId: t.id,
  kind: t.kind,
  status: t.status,
  provider: t.provider,
  sessionId: t.session_id,
  summary: t.summary,
  priority: t.priority,
  retryCount: t.retry_count,
  createdAt: t.created_at,
  startedAt: t.started_at,
  completedAt: t.completed_at,
  durationMs: t.duration_ms,
  error: t.error_summary,
});

/** Shape of one item in codex_parallel / codex_batch. */
const itemShape = {
  label: z.string().min(1).max(60).optional().describe('Name used by other items in dependsOn.'),
  kind: kindEnum,
  prompt: z.string().min(1).max(30_000),
  dependsOn: z
    .array(z.string())
    .max(20)
    .optional()
    .describe('Labels of earlier items that must finish first.'),
  context: commonTaskShape.context,
  targetFiles: commonTaskShape.targetFiles,
  allowedPaths: commonTaskShape.allowedPaths,
  excludedPaths: commonTaskShape.excludedPaths,
  acceptanceCriteria: commonTaskShape.acceptanceCriteria,
  instructions: commonTaskShape.instructions,
  model: commonTaskShape.model,
  reasoningEffort: commonTaskShape.reasoningEffort,
  priority: commonTaskShape.priority,
  sandboxMode: sandboxModeSchema.optional(),
  executionMode: executionModeSchema.optional(),
  maxRetries: commonTaskShape.maxRetries,
};

export function wouldCreateCycle(ctx: ToolContext, taskId: string, newDep: string): boolean {
  const seen = new Set<string>();
  const stack = [newDep];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of ctx.store.dependenciesOf(cur)) stack.push(d.id);
  }
  return false;
}

export function recommendMode(a: {
  trivial?: boolean;
  hardBug?: boolean;
  criticalChange?: boolean;
  independentModules?: boolean;
  needsSecondOpinion?: boolean;
  designDecision?: boolean;
  codeToReview?: boolean;
  delegable?: boolean;
  needsPrivateContext?: boolean;
}): { mode: string; useCodex: boolean; rationale: string; suggestedTools: string[] } {
  if (a.needsPrivateContext)
    return {
      mode: 'auto',
      useCodex: false,
      rationale:
        'Depends on private conversation context that cannot be summarised briefly: do it directly, then consider a Codex review.',
      suggestedTools: ['codex_review'],
    };
  if (a.trivial)
    return {
      mode: 'developer',
      useCodex: true,
      rationale:
        "Routine task: delegate it to Codex to save Claude's own usage, then verify changedFiles and testResults.",
      suggestedTools: ['codex_fix', 'codex_implement', 'codex_generate_tests', 'codex_document'],
    };
  if (a.independentModules)
    return {
      mode: 'collaborative',
      useCodex: true,
      rationale: 'Independent modules can be built in parallel; give Codex its own worktree.',
      suggestedTools: ['codex_parallel', 'codex_worktree_create', 'codex_worktree_review'],
    };
  if (a.hardBug)
    return {
      mode: 'debug',
      useCodex: true,
      rationale: 'A stuck bug benefits from a second developer with fresh context.',
      suggestedTools: ['codex_debug', 'codex_verify_fix'],
    };
  if (a.designDecision && a.needsSecondOpinion)
    return {
      mode: 'debate',
      useCodex: true,
      rationale: 'Contested design decision: compare independent solutions on explicit criteria.',
      suggestedTools: ['codex_architecture', 'codex_compare_solutions'],
    };
  if (a.designDecision)
    return {
      mode: 'advisor',
      useCodex: true,
      rationale: 'Design decision: get advice before building.',
      suggestedTools: ['codex_architecture', 'codex_second_opinion'],
    };
  if (a.criticalChange || a.codeToReview)
    return {
      mode: 'reviewer',
      useCodex: true,
      rationale: 'Critical changes deserve an independent review before acceptance.',
      suggestedTools: ['codex_review', 'codex_security_audit', 'codex_review_loop'],
    };
  if (a.delegable)
    return {
      mode: 'developer',
      useCodex: true,
      rationale: 'Self-contained task that can be delegated with clear acceptance criteria.',
      suggestedTools: ['codex_implement', 'codex_review_loop'],
    };
  return {
    mode: 'developer',
    useCodex: true,
    rationale:
      "No special signal: default to delegating the work to Codex to save Claude's own usage, and verify the result.",
    suggestedTools: ['codex_implement', 'codex_fix'],
  };
}

export function taskTools(): ToolDef[] {
  return [
    defineTool({
      name: 'codex_delegate',
      title: 'Delegate a task',
      description:
        'Generic delegation: run any Codex task kind. Asynchronous by default: returns a taskId immediately so Claude can keep working; poll with codex_task_status or block with codex_task_wait. Prefer this for independent, well-specified work.',
      input: { kind: kindEnum, prompt: z.string().min(1).max(30_000), ...commonTaskShape },
      readOnly: false,
      handler: (a, ctx) => {
        const { kind, prompt, ...params } = a as Record<string, unknown> & { kind: string; prompt: string };
        return ctx.tasks.submit({ kind, userPrompt: prompt, params: { async: true, ...params } as never });
      },
    }),
    defineTool({
      name: 'codex_parallel',
      title: 'Run tasks in parallel',
      description:
        'Submit several Codex tasks at once (e.g. component + API + tests + security review). They run concurrently up to the configured limit; tasks that write to the same workspace are serialized automatically, and dependsOn orders them. Returns task IDs; optionally waits.',
      input: {
        projectPath: z.string().min(1),
        tasks: z.array(z.object(itemShape)).min(1).max(20),
        wait: z.boolean().optional().describe('Block (up to waitTimeoutMs) until all tasks finish.'),
        waitTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
      },
      readOnly: false,
      handler: async (a, ctx) => submitMany(ctx, a.projectPath, a.tasks, a.wait, a.waitTimeoutMs),
    }),
    defineTool({
      name: 'codex_batch',
      title: 'Run a batch of similar tasks',
      description:
        'Run one task kind over many prompts (e.g. review each module, explain each file). All items are queued; results via codex_task_result.',
      input: {
        projectPath: z.string().min(1),
        kind: kindEnum,
        prompts: z.array(z.string().min(1).max(30_000)).min(1).max(30),
        sandboxMode: sandboxModeSchema.optional(),
        model: commonTaskShape.model,
        reasoningEffort: commonTaskShape.reasoningEffort,
        priority: commonTaskShape.priority,
        wait: z.boolean().optional(),
        waitTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
      },
      readOnly: false,
      handler: async (a, ctx) =>
        submitMany(
          ctx,
          a.projectPath,
          a.prompts.map((prompt, i) => ({
            label: `item-${i + 1}`,
            kind: a.kind,
            prompt,
            sandboxMode: a.sandboxMode,
            model: a.model,
            reasoningEffort: a.reasoningEffort,
            priority: a.priority,
          })),
          a.wait,
          a.waitTimeoutMs,
        ),
    }),
    defineTool({
      name: 'codex_task_status',
      title: 'Task status',
      description: 'Compact status of a task: state, retry count, recent events. Cheap to poll.',
      input: { taskId: z.string() },
      readOnly: true,
      handler: (a, ctx) => {
        const res = ctx.tasks.respond(a.taskId, { includeOutput: false });
        if (res.status === 'error') return res;
        const logs = ctx.tasks.logs(a.taskId, 0, 1000).events.slice(-3);
        const t = ctx.store.getTask(a.taskId) as TaskRow;
        res.data = { ...taskBrief(t), recentEvents: logs.map((e) => ({ type: e.type, ts: e.ts })) };
        res.success =
          t.status !== 'failed' &&
          t.status !== 'cancelled' &&
          t.status !== 'timed_out' &&
          t.status !== 'interrupted';
        return res;
      },
    }),
    defineTool({
      name: 'codex_task_result',
      title: 'Task result',
      description:
        'Full structured result of a task (changed files, findings, test results) with paged output. Large outputs are returned in pages; pass nextOffset to continue.',
      input: { taskId: z.string(), ...pageShape },
      readOnly: true,
      handler: (a, ctx) => ctx.tasks.respond(a.taskId, { offset: a.offset, limit: a.limit }),
    }),
    defineTool({
      name: 'codex_task_logs',
      title: 'Task logs',
      description: 'Event log of a task (commands run, file changes, messages), paginated by afterId.',
      input: {
        taskId: z.string(),
        afterId: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      readOnly: true,
      handler: (a, ctx) => {
        if (!ctx.store.getTask(a.taskId)) return errorResponse('NOT_FOUND', `Unknown task: ${a.taskId}`);
        const l = ctx.tasks.logs(a.taskId, a.afterId ?? 0, a.limit ?? 50);
        return emptyResponse(`${l.events.length} of ${l.total} event(s)`, { taskId: a.taskId, data: l });
      },
    }),
    defineTool({
      name: 'codex_task_cancel',
      title: 'Cancel task',
      description:
        'Cancel a queued or running task (the Codex process is terminated). Files already changed are left as they are for inspection.',
      input: { taskId: z.string() },
      readOnly: false,
      destructive: false,
      idempotent: true,
      handler: (a, ctx) => ctx.tasks.cancel(a.taskId),
    }),
    defineTool({
      name: 'codex_task_retry',
      title: 'Retry task',
      description:
        'Re-run a failed, cancelled, timed-out or interrupted task. Refused when the task already modified files unless acceptRework=true, to avoid changing the same files twice.',
      input: { taskId: z.string(), acceptRework: z.boolean().optional() },
      readOnly: false,
      handler: (a, ctx) => ctx.tasks.retry(a.taskId, { acceptRework: a.acceptRework }),
    }),
    defineTool({
      name: 'codex_task_list',
      title: 'List tasks',
      description: 'List tasks (persisted across restarts), newest first.',
      input: {
        projectPath: z.string().optional(),
        status: z.array(STATUS).optional(),
        kind: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      readOnly: true,
      handler: (a, ctx) => {
        const projectId = a.projectPath ? ctx.store.upsertProject(a.projectPath).id : undefined;
        const { rows, total } = ctx.store.listTasks(
          { projectId, status: a.status as TaskStatus[] | undefined, kind: a.kind },
          a.limit ?? 30,
          a.offset ?? 0,
        );
        return emptyResponse(`${rows.length} of ${total} task(s)`, {
          data: { total, tasks: rows.map(taskBrief) },
        });
      },
    }),
    defineTool({
      name: 'codex_task_wait',
      title: 'Wait for tasks',
      description:
        'Block until a task (or all/any of several) finishes, up to timeoutMs, then return its result. Use after async delegation when Claude has nothing else to do.',
      input: {
        taskId: z.string().optional(),
        taskIds: z.array(z.string()).max(30).optional(),
        mode: z.enum(['all', 'any']).optional(),
        timeoutMs: z.number().int().min(100).max(600_000).optional(),
      },
      readOnly: true,
      handler: async (a, ctx) => {
        const ids = [...new Set([...(a.taskIds ?? []), ...(a.taskId ? [a.taskId] : [])])];
        if (!ids.length) throw new HelperError('INVALID_INPUT', 'Provide taskId or taskIds');
        for (const id of ids)
          if (!ctx.store.getTask(id)) throw new HelperError('NOT_FOUND', `Unknown task: ${id}`);
        const timeout = a.timeoutMs ?? 60_000;
        if (ids.length === 1) return ctx.tasks.wait(ids[0] as string, timeout);
        const waits = ids.map((id) => ctx.tasks.scheduler.wait(id, timeout));
        if ((a.mode ?? 'all') === 'all') await Promise.all(waits);
        else
          await Promise.race(
            waits.map((w, i) =>
              w.then((t) =>
                t && ['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(t.status)
                  ? i
                  : new Promise<never>(() => undefined),
              ),
            ),
          );
        const rows = ids.map((id) => ctx.store.getTask(id) as TaskRow);
        const done = rows.filter((t) =>
          ['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(t.status),
        ).length;
        return emptyResponse(`${done}/${rows.length} finished`, {
          status: done === rows.length ? 'completed' : 'running',
          data: { tasks: rows.map(taskBrief) },
        });
      },
    }),
    defineTool({
      name: 'codex_task_dependencies',
      title: 'Task dependencies',
      description:
        'Show what a task depends on and what depends on it; optionally add dependencies to a task that has not started (cycles are rejected).',
      input: { taskId: z.string(), add: z.array(z.string()).max(20).optional() },
      readOnly: false,
      handler: (a, ctx) => {
        const t = ctx.store.getTask(a.taskId);
        if (!t) return errorResponse('NOT_FOUND', `Unknown task: ${a.taskId}`);
        if (a.add?.length) {
          if (!['queued', 'blocked'].includes(t.status))
            throw new HelperError(
              'CONFLICT',
              `Dependencies can only be added before a task starts (status: ${t.status}).`,
            );
          for (const d of a.add) {
            if (!ctx.store.getTask(d)) throw new HelperError('NOT_FOUND', `Unknown dependency: ${d}`);
            if (d === a.taskId || wouldCreateCycle(ctx, a.taskId, d))
              throw new HelperError('CONFLICT', `Adding ${d} would create a dependency cycle.`);
          }
          for (const d of a.add) ctx.store.addDependency(a.taskId, d);
          ctx.scheduler().kick();
        }
        return emptyResponse('Dependencies', {
          taskId: a.taskId,
          data: {
            dependsOn: ctx.store.dependenciesOf(a.taskId).map(taskBrief),
            dependents: ctx.store.dependentsOf(a.taskId).map(taskBrief),
          },
        });
      },
    }),
    defineTool({
      name: 'codex_review_loop',
      title: 'Implement, test and review loop',
      description:
        'Automatic workflow: Codex implements the task, tests run, independent Codex reviews check it, and blocking findings are sent back for fixes. Hard-capped iterations (server default 3; cannot be raised by input). Never commits or merges; ends with a report that Claude must verify. Asynchronous by default.',
      input: {
        projectPath: z.string().min(1),
        prompt: z.string().min(1).max(30_000),
        acceptanceCriteria: commonTaskShape.acceptanceCriteria,
        testCommands: z.array(z.string().min(1).max(300)).max(10).optional(),
        reviewKinds: z
          .array(
            z.enum(['review', 'security_audit', 'performance_audit', 'accessibility_audit', 'quality_check']),
          )
          .max(5)
          .optional(),
        failOnSeverity: z
          .enum(['low', 'medium', 'high', 'critical'])
          .optional()
          .describe('Verified findings at or above this level block acceptance (default high).'),
        maxIterations: z.number().int().min(1).max(10).optional(),
        worktreeMode: z.enum(['shared', 'isolated']).optional(),
        worktreeId: z.string().optional(),
        allowedPaths: commonTaskShape.allowedPaths,
        excludedPaths: commonTaskShape.excludedPaths,
        context: commonTaskShape.context,
        model: commonTaskShape.model,
        reasoningEffort: commonTaskShape.reasoningEffort,
        timeout: z
          .number()
          .int()
          .min(10_000)
          .max(86_400_000)
          .optional()
          .describe('Overall loop timeout in ms (default 1h).'),
        async: z.boolean().optional(),
      },
      readOnly: false,
      handler: (a, ctx) => ctx.reviewLoop.start(a),
    }),
    defineTool({
      name: 'codex_recommend_mode',
      title: 'Recommend working mode',
      description:
        'Auto mode helper: from a few facts about the task, recommend whether to involve Codex and in which mode. Deterministic rules, no model call.',
      input: {
        trivial: z.boolean().optional(),
        hardBug: z.boolean().optional(),
        criticalChange: z.boolean().optional(),
        independentModules: z.boolean().optional(),
        designDecision: z.boolean().optional(),
        needsSecondOpinion: z.boolean().optional(),
        codeToReview: z.boolean().optional(),
        delegable: z.boolean().optional(),
        needsPrivateContext: z
          .boolean()
          .optional()
          .describe('The work depends on this conversation in ways that are costly to hand over.'),
      },
      readOnly: true,
      handler: (a) => {
        const r = recommendMode(a);
        return emptyResponse(`${r.useCodex ? 'Use Codex' : 'Skip Codex'}: ${r.mode}. ${r.rationale}`, {
          data: r,
        });
      },
    }),
  ];
}

async function submitMany(
  ctx: ToolContext,
  projectPath: string,
  items: Array<{ label?: string; kind: string; prompt: string; dependsOn?: string[]; [k: string]: unknown }>,
  wait?: boolean,
  waitTimeoutMs?: number,
): Promise<ToolResponse> {
  const labels = new Map<string, string>();
  const out: Array<{ label: string; taskId?: string; status: string; error?: string }> = [];
  for (const [i, item] of items.entries()) {
    const label = item.label ?? `item-${i + 1}`;
    try {
      const deps = (item.dependsOn ?? []).map((l) => {
        const id = labels.get(l);
        if (!id)
          throw new HelperError('INVALID_INPUT', `dependsOn "${l}" must be the label of an earlier item`);
        return id;
      });
      const { kind, prompt, label: _l, dependsOn: _d, ...rest } = item;
      const res = await ctx.tasks.submit({
        kind,
        userPrompt: prompt,
        params: { ...rest, projectPath, async: true, dependencies: deps } as never,
      });
      if (res.taskId) labels.set(label, res.taskId);
      out.push({
        label,
        taskId: res.taskId,
        status: res.status,
        ...(res.success || res.taskId ? {} : { error: res.summary }),
      });
    } catch (err) {
      out.push({ label, status: 'rejected', error: err instanceof Error ? err.message : String(err) });
    }
  }
  const ids = out.map((o) => o.taskId).filter((x): x is string => Boolean(x));
  if (wait && ids.length) {
    await Promise.all(ids.map((id) => ctx.tasks.scheduler.wait(id, waitTimeoutMs ?? 120_000)));
    for (const o of out) if (o.taskId) o.status = ctx.store.getTask(o.taskId)?.status ?? o.status;
  }
  const rejected = out.filter((o) => o.status === 'rejected');
  const res = emptyResponse(
    `${ids.length} task(s) submitted${rejected.length ? `, ${rejected.length} rejected` : ''}`,
    {
      success: rejected.length === 0,
      status: wait ? (out.every((o) => o.status === 'completed') ? 'completed' : 'mixed') : 'queued',
      data: { tasks: out },
      errors: rejected.map((r) => ({ code: 'REJECTED', message: `${r.label}: ${r.error}` })),
    },
  );
  return res;
}
