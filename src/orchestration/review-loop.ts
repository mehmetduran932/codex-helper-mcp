import type { Config } from '../config/index.js';
import type { Store } from '../database/store.js';
import { TERMINAL_STATUSES, type TaskRow } from '../database/types.js';
import type { Logger } from '../logger/index.js';
import type { CommonTaskParams, TestResult, VerifiedFinding } from '../schemas/common.js';
import { isDestructiveCommand } from '../security/policy.js';
import { resolveProjectPath } from '../security/paths.js';
import { HelperError, toErrorMessage } from '../utils/errors.js';
import { newId, sha256 } from '../utils/ids.js';
import { errorResponse, type ToolResponse } from './response.js';
import type { TaskService } from './task-service.js';
import type { WorkspaceService } from '../workspace/index.js';

const SEVERITY_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export interface ReviewLoopInput {
  projectPath: string;
  prompt: string;
  acceptanceCriteria?: string[];
  testCommands?: string[];
  reviewKinds?: Array<
    'review' | 'security_audit' | 'performance_audit' | 'accessibility_audit' | 'quality_check'
  >;
  failOnSeverity?: 'low' | 'medium' | 'high' | 'critical';
  maxIterations?: number;
  worktreeMode?: 'shared' | 'isolated';
  worktreeId?: string;
  allowedPaths?: string[];
  excludedPaths?: string[];
  model?: string;
  reasoningEffort?: string;
  timeout?: number;
  async?: boolean;
  context?: string;
}

interface IterationReport {
  iteration: number;
  implementTaskId: string;
  testTaskId?: string;
  reviewTaskIds: string[];
  testsPassed?: boolean;
  blockingFindings: number;
  notes: string[];
}

/**
 * Server-side implement -> test -> independent review -> fix loop with a hard iteration cap.
 * Claude stays in charge: the loop never commits or merges and ends with a report for Claude to accept or reject.
 */
export class ReviewLoopService {
  private readonly active = new Map<string, { cancelled: boolean; child?: string }>();

  constructor(
    private readonly config: Config,
    private readonly log: Logger,
    private readonly store: Store,
    private readonly tasks: TaskService,
    private readonly workspace: WorkspaceService,
  ) {
    tasks.registerCanceller('review_loop', (id) => this.cancel(id));
  }

  cancel(id: string): boolean {
    const st = this.active.get(id);
    if (!st) return false;
    st.cancelled = true;
    if (st.child) this.tasks.scheduler.cancel(st.child);
    return true;
  }

  async start(input: ReviewLoopInput): Promise<ToolResponse> {
    const projectPath = resolveProjectPath(input.projectPath, this.config);
    const max = input.maxIterations ?? this.config.maxReviewIterations;
    if (max > this.config.maxReviewIterations) {
      throw new HelperError(
        'POLICY_VIOLATION',
        `maxIterations ${max} exceeds the server limit ${this.config.maxReviewIterations} (CODEX_HELPER_MAX_REVIEW_ITERATIONS).`,
      );
    }
    for (const c of input.testCommands ?? [])
      if (isDestructiveCommand(c))
        throw new HelperError('POLICY_VIOLATION', `Refusing destructive test command: ${c}`);

    const project = this.store.upsertProject(projectPath);
    const id = newId();
    this.store.createTask({
      id,
      project_id: project.id,
      session_id: null,
      provider: this.config.provider,
      model: input.model ?? null,
      reasoning_effort: input.reasoningEffort ?? null,
      kind: 'review_loop',
      mode: 'developer',
      status: 'running',
      priority: 0,
      is_async: input.async === false ? 0 : 1,
      sandbox_mode: 'workspace-write',
      params_json: JSON.stringify({ cwd: projectPath, projectPath }),
      prompt: input.prompt,
      prompt_hash: sha256(input.prompt),
      dedupe_key: `loop:${id}`,
      worktree_id: null,
      parent_task_id: null,
      started_at: new Date().toISOString(),
      completed_at: null,
      duration_ms: null,
      changed_files_json: '[]',
      test_results_json: '[]',
      error_summary: null,
      error_code: null,
      retry_count: 0,
      max_retries: 0,
      timeout_ms: input.timeout ?? 60 * 60 * 1000,
      not_before: null,
      summary: null,
    });
    this.store.addEvent(id, 'started', { maxIterations: max });
    this.active.set(id, { cancelled: false });
    const done = this.run(id, projectPath, input, max).catch((err: unknown) =>
      this.fail(id, 'INTERNAL', toErrorMessage(err)),
    );
    if (input.async !== false) return this.tasks.respond(id, { includeOutput: false });
    await Promise.race([done, new Promise((r) => setTimeout(r, this.config.syncWaitMs))]);
    return this.tasks.respond(id);
  }

  private fail(
    id: string,
    code: string,
    message: string,
    status: 'failed' | 'cancelled' | 'timed_out' = 'failed',
  ): void {
    this.active.delete(id);
    const t = this.store.getTask(id);
    if (!t || TERMINAL_STATUSES.includes(t.status)) return;
    this.store.updateTask(id, {
      status,
      completed_at: new Date().toISOString(),
      duration_ms: Date.now() - Date.parse(t.started_at ?? t.created_at),
      error_code: code,
      error_summary: message.slice(0, 1000),
      summary: message.slice(0, 240),
    });
    this.store.addEvent(id, status, { code, message });
  }

  private async child(
    parentId: string,
    kind: string,
    prompt: string,
    params: Partial<CommonTaskParams>,
    sections?: Array<{ title: string; body: string }>,
  ): Promise<TaskRow> {
    const st = this.active.get(parentId);
    if (st?.cancelled) throw new HelperError('CANCELLED', 'Review loop cancelled');
    const res = await this.tasks.submit({
      kind,
      userPrompt: prompt,
      params: { ...params, async: true } as CommonTaskParams,
      sections,
      parentTaskId: parentId,
    });
    if (!res.taskId) throw new HelperError('INTERNAL', `Could not start ${kind}: ${res.summary}`);
    if (st) st.child = res.taskId;
    const parent = this.store.getTask(parentId) as TaskRow;
    const deadline = Date.parse(parent.started_at ?? parent.created_at) + parent.timeout_ms;
    for (;;) {
      const t = await this.tasks.scheduler.wait(res.taskId, 5000);
      if (st?.cancelled) {
        this.tasks.scheduler.cancel(res.taskId);
        throw new HelperError('CANCELLED', 'Review loop cancelled');
      }
      if (t && TERMINAL_STATUSES.includes(t.status)) return t;
      if (st?.cancelled) this.tasks.scheduler.cancel(res.taskId);
      if (Date.now() > deadline) {
        this.tasks.scheduler.cancel(res.taskId);
        throw new HelperError('TIMEOUT', 'Review loop timed out');
      }
    }
  }

  private async run(id: string, projectPath: string, input: ReviewLoopInput, max: number): Promise<void> {
    try {
      let worktreeId = input.worktreeId;
      if (!worktreeId && input.worktreeMode === 'isolated') {
        const created = await this.workspace.create({ projectPath, name: 'review-loop', taskId: id });
        worktreeId = created.row.id;
        this.store.updateTask(id, { worktree_id: worktreeId });
        this.store.addEvent(id, 'worktree_created', {
          worktreeId,
          branch: created.row.branch,
          warnings: created.warnings,
        });
      }
      const base: Partial<CommonTaskParams> = {
        projectPath,
        worktreeId,
        allowedPaths: input.allowedPaths,
        excludedPaths: input.excludedPaths,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
      };
      const failOn = SEVERITY_RANK[input.failOnSeverity ?? 'high'] as number;
      const reviewKinds = input.reviewKinds?.length ? input.reviewKinds : ['review' as const];
      const criteria = input.acceptanceCriteria ?? [];
      const iterations: IterationReport[] = [];
      const allChanged = new Set<string>();
      let accepted = false;
      let remaining: VerifiedFinding[] = [];
      let lastTests: TestResult[] = [];

      let work = await this.child(id, 'implement', input.prompt, {
        ...base,
        context: input.context,
        acceptanceCriteria: criteria,
      });
      const sessionId = work.session_id ?? undefined;
      for (let it = 1; it <= max; it++) {
        const rep: IterationReport = {
          iteration: it,
          implementTaskId: work.id,
          reviewTaskIds: [],
          blockingFindings: 0,
          notes: [],
        };
        iterations.push(rep);
        this.store.addEvent(id, 'iteration_started', { iteration: it, implementTaskId: work.id });
        for (const f of JSON.parse(work.changed_files_json) as string[]) allChanged.add(f);
        if (work.status !== 'completed') {
          this.fail(
            id,
            'CHILD_FAILED',
            `${work.kind} task ${work.id} ended as ${work.status}: ${work.error_summary ?? ''}`,
          );
          return;
        }

        let testFailures: TestResult[] = [];
        if (input.testCommands?.length) {
          const t = await this.child(
            id,
            'run_tests',
            'Run the given test commands.',
            { ...base, worktreeMode: worktreeId ? undefined : 'shared' },
            [{ title: 'Commands', body: input.testCommands.map((c) => `- ${c}`).join('\n') }],
          );
          rep.testTaskId = t.id;
          lastTests = JSON.parse(t.test_results_json) as TestResult[];
          testFailures = lastTests.filter((r) => !r.passed);
          rep.testsPassed = t.status === 'completed' && lastTests.length > 0 && testFailures.length === 0;
          if (t.status !== 'completed') rep.notes.push(`test task ${t.status}: ${t.error_summary ?? ''}`);
          if (!rep.testsPassed && !testFailures.length)
            testFailures = [
              {
                command: input.testCommands.join(' && '),
                exitCode: null,
                passed: false,
                summary: 'No verified test results were produced.',
              },
            ];
        }

        const blocking: VerifiedFinding[] = [];
        const notes: VerifiedFinding[] = [];
        for (const kind of reviewKinds) {
          const r = await this.child(
            id,
            kind,
            `Independently review the work done for this task:\n${input.prompt}`,
            { ...base, worktreeMode: 'readonly', acceptanceCriteria: criteria },
            [
              {
                title: 'What to review',
                body: 'Review the changes made in the workspace for this task (git diff against HEAD, plus untracked files). Check them against the acceptance criteria.',
              },
            ],
          );
          rep.reviewTaskIds.push(r.id);
          if (r.status !== 'completed') {
            rep.notes.push(`${kind} task ${r.status}: ${r.error_summary ?? ''}`);
            continue;
          }
          const res = this.store.getResult(r.id);
          for (const f of JSON.parse(res?.findings_json ?? '[]') as VerifiedFinding[]) {
            if (f.verified && (SEVERITY_RANK[f.severity] as number) >= failOn) blocking.push(f);
            else notes.push(f);
          }
        }
        remaining = [...blocking, ...notes];
        rep.blockingFindings = blocking.length;
        this.store.addEvent(id, 'iteration_evaluated', {
          iteration: it,
          blocking: blocking.length,
          testFailures: testFailures.length,
        });

        const reviewFailed =
          rep.notes.some((n) => /task (failed|timed_out|cancelled|interrupted)/.test(n)) && !blocking.length;
        if (!blocking.length && !testFailures.length && !reviewFailed) {
          accepted = true;
          break;
        }
        if (it === max) break;
        if (reviewFailed && !blocking.length && !testFailures.length) break; // nothing actionable to send back

        work = await this.child(
          id,
          'fix',
          'Fix the problems found by the independent review and the test run. Do not rewrite unrelated code.',
          { ...base, sessionId, acceptanceCriteria: criteria },
          [
            {
              title: 'Review findings to fix',
              body: blocking
                .map(
                  (f, i) =>
                    `${i + 1}. [${f.severity}] ${f.filePath}:${f.line} ${f.description}\n   evidence: ${f.evidence}\n   suggested fix: ${f.proposedFix}`,
                )
                .join('\n'),
            },
            {
              title: 'Failing test commands',
              body: testFailures
                .map((t) => `- ${t.command} (exit ${t.exitCode ?? '?'}): ${t.summary}`)
                .join('\n'),
            },
          ],
        );
      }

      if (worktreeId)
        for (const f of await this.workspace.changedFiles(this.workspace.get(worktreeId))) allChanged.add(f);
      const last = iterations[iterations.length - 1];
      const summary = accepted
        ? `ACCEPTED by tests and independent review after ${iterations.length} iteration(s). Claude should still verify the diff.`
        : `NEEDS ATTENTION: not accepted after ${iterations.length} iteration(s) (limit ${max}); ${last?.blockingFindings ?? 0} blocking finding(s) remain.`;
      const errors = accepted ? [] : [{ code: 'NOT_ACCEPTED', message: summary }];
      this.store.saveResult(id, {
        finalResponse: JSON.stringify({ accepted, iterations, worktreeId }, null, 2),
        findings: remaining,
        structured: {
          accepted,
          iterations,
          worktreeId,
          testResults: lastTests,
          errors,
          warnings: accepted ? [] : ['Review loop did not converge; decide how to proceed.'],
        },
      });
      this.store.updateTask(id, {
        status: 'completed',
        completed_at: new Date().toISOString(),
        duration_ms: Date.now() - Date.parse((this.store.getTask(id) as TaskRow).started_at ?? ''),
        changed_files_json: JSON.stringify([...allChanged].sort()),
        test_results_json: JSON.stringify(lastTests),
        summary,
        session_id: sessionId ?? null,
      });
      this.store.addEvent(id, 'completed', { accepted, iterations: iterations.length });
      this.active.delete(id);
    } catch (err) {
      if (err instanceof HelperError && err.code === 'CANCELLED')
        return this.fail(id, 'CANCELLED', 'Cancelled by request', 'cancelled');
      if (err instanceof HelperError && err.code === 'TIMEOUT')
        return this.fail(id, 'TIMEOUT', err.message, 'timed_out');
      this.fail(id, err instanceof HelperError ? err.code : 'INTERNAL', toErrorMessage(err));
    }
  }
}

export { errorResponse };
