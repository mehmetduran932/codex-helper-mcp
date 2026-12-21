import { categoryModelDefaults, type Config } from '../config/index.js';
import { withModelOverrides } from '../config/models.js';
import type { Store } from '../database/store.js';
import type { SessionRow, TaskRow, WorktreeRow } from '../database/types.js';
import { TERMINAL_STATUSES } from '../database/types.js';
import { diffSnapshots, isGitRepo, snapshotTree, status } from '../git/index.js';
import type { Logger } from '../logger/index.js';
import type { AgentProvider, ProviderEvent, ProviderRunResult } from '../providers/types.js';
import { ProviderError } from '../providers/types.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { WorkspaceService } from '../workspace/index.js';
import { Scheduler, type ExecOutcome } from '../scheduler/index.js';
import { buildPrompt } from '../context/index.js';
import type { CommonTaskParams, ExecutionMode, TestResult, VerifiedFinding } from '../schemas/common.js';
import { coveredBy, resolveAllInside, resolveProjectPath } from '../security/paths.js';
import { resolvePolicy } from '../security/policy.js';
import { HelperError, toErrorMessage } from '../utils/errors.js';
import { redactString } from '../security/redact.js';
import { newId, sha256 } from '../utils/ids.js';
import { firstLine, pageText, truncateMiddle } from '../utils/text.js';
import { parseReviewPayload, REVIEW_OUTPUT_SCHEMA, TEST_OUTPUT_SCHEMA, verifyFindings } from './findings.js';
import { kindSpec } from './kinds.js';
import { errorResponse, responseFromTask, type ToolResponse } from './response.js';

export interface StoredParams {
  cwd: string;
  projectPath: string;
  targetFiles: string[];
  allowedPaths: string[];
  excludedPaths: string[];
  network: boolean;
  approval: 'never' | 'on-request' | 'untrusted' | 'on-failure';
  mode?: ExecutionMode;
  worktreeId?: string;
  userPrompt: string;
  /** Test-only/internal: overrides provider output schema kind. */
}

export interface SubmitInput {
  kind: string;
  userPrompt: string;
  params: CommonTaskParams & { worktreeId?: string };
  sections?: Array<{ title: string; body: string }>;
  parentTaskId?: string;
  /** Working directory override (isolated worktree path). Must be inside the project's worktrees. */
  cwdOverride?: string;
}

const MODE_SANDBOX_LOCK: ExecutionMode[] = ['advisor', 'reviewer', 'debate'];

export class TaskService {
  readonly scheduler: Scheduler;
  private readonly runtime = new Map<string, { prompt: string }>();
  private readonly cancellers = new Map<string, (id: string) => boolean>();

  constructor(
    private readonly config: Config,
    private readonly log: Logger,
    readonly store: Store,
    private readonly providers: ProviderRegistry,
    private readonly workspace: WorkspaceService,
  ) {
    this.scheduler = new Scheduler(store, config, log, (t, s) => this.execute(t, s));
  }

  start(): { interrupted: string[]; requeued: string[] } {
    const info = this.scheduler.recover();
    if (this.config.retentionDays > 0) {
      const purged = this.store.purgeOlderThan(this.config.retentionDays);
      if (purged) this.log.info('purged old tasks', { purged });
    }
    this.scheduler.kick();
    return info;
  }

  async stop(): Promise<void> {
    await this.scheduler.shutdown();
  }

  // ------------------------------------------------------------------ submit

  async submit(input: SubmitInput): Promise<ToolResponse> {
    const spec = kindSpec(input.kind);
    const p = input.params;
    const projectPath = resolveProjectPath(p.projectPath, this.config);
    const mode = p.executionMode;
    const readOnlyLock =
      (mode !== undefined && MODE_SANDBOX_LOCK.includes(mode)) || p.worktreeMode === 'readonly';
    if (readOnlyLock && p.sandboxMode && p.sandboxMode !== 'read-only') {
      throw new HelperError(
        'POLICY_VIOLATION',
        `${p.worktreeMode === 'readonly' ? 'worktreeMode "readonly"' : `executionMode "${mode}"`} is read-only; sandboxMode "${p.sandboxMode}" is not permitted.`,
      );
    }
    const effectiveCategory = readOnlyLock ? 'advisory' : spec.category;
    const policy = resolvePolicy(
      {
        category: effectiveCategory,
        defaultSandbox: readOnlyLock ? 'read-only' : spec.defaultSandbox,
        requestedSandbox: p.sandboxMode,
        requestedApproval: p.approvalPolicy,
        requestedNetwork: p.networkAccess,
      },
      this.config,
    );
    const writes = policy.sandbox !== 'read-only';
    const warnings: string[] = [...policy.warnings];

    // workspace strategy: shared | isolated worktree | read-only
    let worktree: WorktreeRow | undefined;
    if (p.worktreeId) {
      worktree = this.workspace.get(p.worktreeId);
      if (this.store.getProject(worktree.project_id)?.path !== projectPath) {
        throw new HelperError('CONFLICT', 'worktreeId belongs to a different project.');
      }
    }
    const wantsIsolation = !worktree && p.worktreeMode === 'isolated' && writes;
    const validationRoot = worktree?.path ?? input.cwdOverride ?? projectPath;
    const targetFiles = resolveAllInside(validationRoot, p.targetFiles);
    const allowedPaths = resolveAllInside(validationRoot, p.allowedPaths);
    const excludedPaths = resolveAllInside(validationRoot, p.excludedPaths);
    if (writes && !(await isGitRepo(projectPath))) {
      throw new HelperError(
        'POLICY_VIOLATION',
        'Write tasks require a Git repository so changes can be tracked and reviewed. Run `git init` first.',
      );
    }
    if (writes && !worktree && !wantsIsolation) {
      const dirty = (await status(validationRoot)).length;
      if (dirty && p.requireCleanTree) {
        throw new HelperError(
          'POLICY_VIOLATION',
          `requireCleanTree: the workspace has ${dirty} uncommitted change(s). Commit them, or use worktreeMode "isolated".`,
        );
      }
      if (dirty) {
        warnings.push(
          `Workspace had ${dirty} uncommitted change(s) before this task. Codex is told not to discard them; changedFiles only lists files this task touched.`,
        );
      }
    }
    if (p.worktreeMode === 'isolated' && !writes) {
      warnings.push(
        'worktreeMode "isolated" only matters for write tasks; this read-only task ran in the shared workspace.',
      );
    }

    // session
    const project = this.store.upsertProject(projectPath);
    let session: SessionRow | undefined;
    if (p.sessionId) {
      session = this.store.getSession(p.sessionId);
      if (!session) throw new HelperError('NOT_FOUND', `Unknown sessionId: ${p.sessionId}`);
      if (session.status !== 'active') throw new HelperError('CONFLICT', `Session ${p.sessionId} is closed.`);
      if (session.project_id !== project.id)
        throw new HelperError('CONFLICT', 'Session belongs to a different project.');
    }
    const provider = this.providers.select(p.provider ?? undefined);
    const defaults = categoryModelDefaults(withModelOverrides(this.config, this.store), spec.category);
    const model = p.model ?? session?.model ?? defaults.model ?? undefined;
    const effort = p.reasoningEffort ?? session?.reasoning_effort ?? defaults.reasoningEffort ?? undefined;
    const sessionExisted = Boolean(session);
    if (!session) {
      session = this.store.createSession({
        project_id: project.id,
        provider: provider.id,
        thread_id: null,
        title: this.config.storePrompts
          ? redactString(`${input.kind}: ${firstLine(input.userPrompt, 60)}`)
          : input.kind,
        model: model ?? null,
        reasoning_effort: effort ?? null,
        sandbox_mode: policy.sandbox,
      });
    }
    provider.validate({
      approval: policy.approval,
      networkAccess: policy.network,
      outputSchema: undefined,
      threadId: session.thread_id ?? undefined,
    });

    const sections = [...(input.sections ?? []), ...this.previousResultSections(p.previousTaskIds)];
    const built = buildPrompt({
      kind: spec,
      mode,
      sandbox: policy.sandbox,
      userPrompt: input.userPrompt,
      context: p.context,
      instructions: p.instructions,
      acceptanceCriteria: p.acceptanceCriteria,
      targetFiles,
      allowedPaths,
      excludedPaths,
      projectRoot: validationRoot,
      sections,
    });
    warnings.push(...built.warnings);

    const cwdKey = worktree?.path ?? (wantsIsolation ? `${projectPath}#isolated` : validationRoot);
    const dedupeKey = sha256(
      [input.kind, cwdKey, policy.sandbox, session.id, built.prompt, [...targetFiles].sort().join(',')].join(
        '\u0000',
      ),
    );
    const dup = this.store.findActiveByDedupe(dedupeKey);
    if (dup) {
      if (!sessionExisted) this.store.updateSession(session.id, { status: 'closed' });
      const res = await this.finishSubmit(dup.id, p.async ?? false, p.timeout);
      res.warnings.push(`Duplicate of active task ${dup.id}; no new task was created.`);
      return res;
    }

    const deps = [...new Set(p.dependencies ?? [])];
    for (const d of deps)
      if (!this.store.getTask(d)) throw new HelperError('NOT_FOUND', `Unknown dependency task: ${d}`);

    if (wantsIsolation) {
      const created = await this.workspace.create({
        projectPath,
        name: this.config.storePrompts ? `${input.kind}-${firstLine(input.userPrompt, 30)}` : input.kind,
      });
      worktree = created.row;
      warnings.push(...created.warnings, `Running in isolated worktree ${worktree.branch}.`);
    }
    const cwd = worktree?.path ?? validationRoot;

    const stored: StoredParams = {
      cwd,
      projectPath,
      targetFiles,
      allowedPaths,
      excludedPaths,
      network: policy.network,
      approval: policy.approval,
      mode,
      worktreeId: worktree?.id,
      userPrompt: this.config.storePrompts ? redactString(input.userPrompt) : '',
    };
    const id = newId();
    this.store.createTask({
      id,
      project_id: project.id,
      session_id: session.id,
      provider: provider.id,
      model: model ?? null,
      reasoning_effort: effort ?? null,
      kind: input.kind,
      mode: mode ?? null,
      status: deps.length ? 'blocked' : 'queued',
      priority: p.priority ?? 0,
      is_async: p.async ? 1 : 0,
      sandbox_mode: policy.sandbox,
      params_json: JSON.stringify(stored),
      prompt: built.prompt,
      prompt_hash: sha256(built.prompt),
      dedupe_key: dedupeKey,
      worktree_id: worktree?.id ?? null,
      parent_task_id: input.parentTaskId ?? null,
      started_at: null,
      completed_at: null,
      duration_ms: null,
      changed_files_json: '[]',
      test_results_json: '[]',
      error_summary: null,
      error_code: null,
      retry_count: 0,
      max_retries: p.maxRetries ?? 0,
      timeout_ms: p.timeout ?? this.config.defaultTimeoutMs,
      not_before: null,
      summary: null,
    });
    for (const d of deps) this.store.addDependency(id, d);
    this.runtime.set(id, { prompt: built.prompt });
    this.scheduler.enqueue(id);
    const res = await this.finishSubmit(id, p.async ?? false, p.timeout);
    res.warnings.push(...warnings);
    return res;
  }

  /** Compact, redacted results of earlier tasks, so Codex continues with shared context instead of a re-explanation. */
  private previousResultSections(ids?: string[]): Array<{ title: string; body: string }> {
    const out: Array<{ title: string; body: string }> = [];
    for (const id of (ids ?? []).slice(0, 5)) {
      const t = this.store.getTask(id);
      if (!t) throw new HelperError('NOT_FOUND', `Unknown previousTaskId: ${id}`);
      const r = this.store.getResult(id);
      const files = (JSON.parse(t.changed_files_json) as string[]).slice(0, 30).join(', ');
      out.push({
        title: `Previous task ${id} (${t.kind}, ${t.status})`,
        body: [
          t.summary ?? '',
          files ? `Changed files: ${files}` : '',
          r?.final_response ? truncateMiddle(r.final_response, 3000) : '',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    }
    return out;
  }

  private async finishSubmit(id: string, async: boolean, timeout?: number): Promise<ToolResponse> {
    if (!async) {
      // wait slightly longer than the task timeout so a timeout is reported as such, not as "still running"
      const budget = (timeout ?? this.config.defaultTimeoutMs) + 3000;
      await this.scheduler.wait(id, Math.min(this.config.syncWaitMs, budget));
    }
    return this.respond(id);
  }

  // ------------------------------------------------------------------ queries

  respond(id: string, page: { offset?: number; limit?: number; includeOutput?: boolean } = {}): ToolResponse {
    const t = this.store.getTask(id);
    if (!t) return errorResponse('NOT_FOUND', `Unknown task: ${id}`);
    const res = responseFromTask(t, this.store.getResult(id), page);
    const wt = t.worktree_id ? this.store.getWorktree(t.worktree_id) : undefined;
    if (wt)
      res.data = {
        ...(res.data as object | undefined),
        worktree: { worktreeId: wt.id, branch: wt.branch, path: wt.path },
      };
    if (t.status === 'running' || t.status === 'queued' || t.status === 'blocked') {
      res.data = {
        ...(res.data as object | undefined),
        note: 'Not finished yet. Call codex_task_wait or codex_task_status with this taskId.',
      };
    }
    return res;
  }

  async wait(id: string, timeoutMs: number): Promise<ToolResponse> {
    if (!this.store.getTask(id)) return errorResponse('NOT_FOUND', `Unknown task: ${id}`);
    await this.scheduler.wait(id, timeoutMs);
    return this.respond(id);
  }

  /** Lets workflow runners (not scheduled through the queue) handle cancellation of their own task kinds. */
  registerCanceller(kind: string, fn: (id: string) => boolean): void {
    this.cancellers.set(kind, fn);
  }

  cancel(id: string): ToolResponse {
    const t = this.store.getTask(id);
    if (!t) return errorResponse('NOT_FOUND', `Unknown task: ${id}`);
    const custom = this.cancellers.get(t.kind);
    if (custom && !TERMINAL_STATUSES.includes(t.status)) {
      custom(id);
      return this.respond(id, { includeOutput: false });
    }
    if (TERMINAL_STATUSES.includes(t.status)) {
      const r = this.respond(id, { includeOutput: false });
      r.warnings.push(`Task already ${t.status}; nothing to cancel.`);
      return r;
    }
    this.scheduler.cancel(id);
    return this.respond(id, { includeOutput: false });
  }

  retry(id: string, opts: { acceptRework?: boolean } = {}): ToolResponse {
    const t = this.store.getTask(id);
    if (!t) return errorResponse('NOT_FOUND', `Unknown task: ${id}`);
    if (t.kind === 'review_loop')
      return errorResponse('CONFLICT', 'Review loops cannot be retried; start a new codex_review_loop.');
    if (!TERMINAL_STATUSES.includes(t.status) || t.status === 'completed') {
      return errorResponse(
        'CONFLICT',
        `Only failed, cancelled, timed-out or interrupted tasks can be retried (status: ${t.status}).`,
      );
    }
    const changed = JSON.parse(t.changed_files_json) as string[];
    if (changed.length > 0 && !opts.acceptRework) {
      return errorResponse(
        'CONFLICT',
        `Task already modified ${changed.length} file(s). Retrying could change them again; inspect them and pass acceptRework=true to retry anyway.`,
        { taskId: id, changedFiles: changed },
      );
    }
    const prompt = this.runtime.get(id)?.prompt ?? t.prompt;
    if (!prompt)
      return errorResponse(
        'CONFLICT',
        'Prompt is not available (prompt storage disabled); submit the task again.',
      );
    this.runtime.set(id, { prompt });
    this.store.updateTask(id, {
      status: 'queued',
      retry_count: t.retry_count + 1,
      error_code: null,
      error_summary: null,
      completed_at: null,
      started_at: null,
      duration_ms: null,
    });
    this.store.addEvent(id, 'manual_retry', { attempt: t.retry_count + 1 });
    this.scheduler.enqueue(id);
    return this.respond(id, { includeOutput: false });
  }

  // ------------------------------------------------------------------ execution

  private async execute(task: TaskRow, signal: AbortSignal): Promise<ExecOutcome> {
    const params = JSON.parse(task.params_json) as StoredParams;
    const spec = kindSpec(task.kind);
    const prompt = this.runtime.get(task.id)?.prompt ?? task.prompt;
    if (!prompt) return { status: 'failed', errorCode: 'INTERNAL', errorSummary: 'Prompt unavailable' };
    const session = task.session_id ? this.store.getSession(task.session_id) : undefined;
    const writes = task.sandbox_mode !== 'read-only';
    const git = await isGitRepo(params.cwd);
    const before = git ? await snapshotTree(params.cwd) : new Map<string, string>();
    if (writes)
      this.store.claimFiles(
        task.project_id,
        task.id,
        params.allowedPaths.length ? params.allowedPaths : params.targetFiles,
      );

    const outputSchema =
      spec.output === 'review'
        ? { ...REVIEW_OUTPUT_SCHEMA }
        : spec.output === 'tests'
          ? { ...TEST_OUTPUT_SCHEMA }
          : undefined;
    const req = {
      cwd: params.cwd,
      prompt,
      threadId: session?.thread_id ?? undefined,
      model: task.model ?? undefined,
      reasoningEffort: task.reasoning_effort ?? undefined,
      sandbox: task.sandbox_mode,
      approval: params.approval,
      networkAccess: params.network,
      outputSchema: outputSchema as Record<string, unknown> | undefined,
      signal,
      onEvent: (e: ProviderEvent) => this.recordEvent(task.id, e),
    };

    let provider: AgentProvider = this.providers.get(task.provider);
    let result: ProviderRunResult | undefined;
    let failure: ProviderError | undefined;
    const warnings: string[] = [];
    try {
      try {
        result = await provider.run(req);
      } catch (err) {
        // Failover is only safe when the first provider never started: otherwise the work could run twice.
        if (err instanceof ProviderError && !err.started && err.code === 'PROVIDER_UNAVAILABLE') {
          const alt = this.providers.fallbackFor(provider.id);
          if (alt) {
            try {
              alt.validate(req);
              this.store.addEvent(task.id, 'provider_failover', {
                from: provider.id,
                to: alt.id,
                reason: err.message,
              });
              warnings.push(
                `Provider ${provider.id} was unavailable (${firstLine(err.message)}); ran on ${alt.id} instead.`,
              );
              provider = alt;
              result = await alt.run(req);
            } catch (err2) {
              throw err2 instanceof HelperError ? err : err2;
            }
          } else throw err;
        } else throw err;
      }
    } catch (err) {
      if (err instanceof ProviderError) failure = err;
      else {
        failure = new ProviderError('INTERNAL', toErrorMessage(err), { started: true });
      }
      if (failure.opts.threadId && session && !session.thread_id)
        this.store.updateSession(session.id, { thread_id: failure.opts.threadId });
    }

    const after = git ? await snapshotTree(params.cwd) : new Map<string, string>();
    const changed = diffSnapshots(before, after);
    this.store.updateTask(task.id, { changed_files_json: JSON.stringify(changed) });
    if (task.worktree_id && writes) this.store.claimFiles(task.project_id, task.id, changed);
    else this.store.releaseFiles(task.id);

    if (failure) {
      const status = failure.code === 'CANCELLED' ? 'cancelled' : 'failed';
      this.store.saveResult(task.id, { structured: { warnings } });
      return {
        status,
        errorCode: failure.code,
        errorSummary: failure.message.slice(0, 1000),
        retryable: failure.opts.retryable ?? false,
        changedFiles: changed,
      };
    }
    const res = result as ProviderRunResult;
    if (session) {
      this.store.updateSession(session.id, {
        thread_id: res.threadId ?? session.thread_id,
        turn_count: session.turn_count + 1,
        ...(task.model ? { model: task.model } : {}),
      });
    }
    return this.finishRun(task, params, spec.output, res, changed, warnings);
  }

  private finishRun(
    task: TaskRow,
    params: StoredParams,
    output: 'text' | 'review' | 'tests',
    res: ProviderRunResult,
    changed: string[],
    warnings: string[],
  ): ExecOutcome {
    const errors: Array<{ code: string; message: string }> = [];
    const writes = task.sandbox_mode !== 'read-only';
    let findings: VerifiedFinding[] = [];
    let testResults: TestResult[] = [];
    let summary = firstLine(res.finalResponse, 240) || `${task.kind} finished`;
    let structuredExtra: Record<string, unknown> = {};

    if (output === 'review') {
      try {
        const payload = parseReviewPayload(res.finalResponse);
        const v = verifyFindings(params.cwd, payload.findings);
        findings = [...v.verified, ...v.unverified];
        for (const r of v.rejected)
          warnings.push(`Discarded finding (${r.reason}): ${firstLine(r.finding.description, 100)}`);
        if (v.unverified.length)
          warnings.push(
            `${v.unverified.length} finding(s) cite real files but their evidence was not found near the cited line (verified=false, confidence capped).`,
          );
        summary = `${payload.verdict.toUpperCase()}: ${payload.summary}`;
        structuredExtra = { verdict: payload.verdict, rejectedFindings: v.rejected.length };
      } catch (err) {
        this.store.saveResult(task.id, {
          finalResponse: res.finalResponse,
          usage: res.usage,
          structured: { warnings },
        });
        return {
          status: 'failed',
          errorCode: 'INVALID_OUTPUT',
          errorSummary: `Codex returned review output that is not valid findings JSON: ${toErrorMessage(err).slice(0, 300)}`,
          retryable: true,
          changedFiles: changed,
        };
      }
    } else if (output === 'tests') {
      try {
        const raw = JSON.parse(res.finalResponse.trim()) as { summary: string; results: TestResult[] };
        testResults = raw.results.map((r) => {
          const ran = res.commands.find(
            (c) => c.command.includes(r.command) || r.command.includes(c.command),
          );
          if (!ran) {
            warnings.push(`Reported test command was never executed by Codex: ${r.command}`);
            return { ...r, passed: false, summary: `UNVERIFIED (command not observed). ${r.summary}` };
          }
          const real = ran.exitCode;
          if (real !== undefined && r.passed !== (real === 0)) {
            warnings.push(`Codex claimed passed=${r.passed} but exit code was ${real}: ${r.command}`);
            return { ...r, exitCode: real, passed: real === 0 };
          }
          return { ...r, exitCode: real ?? r.exitCode };
        });
        summary = `${testResults.filter((t) => t.passed).length}/${testResults.length} test commands passed. ${raw.summary}`;
      } catch (err) {
        warnings.push(`Could not parse test results: ${toErrorMessage(err)}`);
      }
      this.store.updateTask(task.id, { test_results_json: JSON.stringify(testResults) });
    }

    // scope enforcement is verification, not prevention: the sandbox cannot restrict per path
    if (writes) {
      for (const f of changed) {
        const outside = params.allowedPaths.length > 0 && !params.allowedPaths.some((a) => coveredBy(a, f));
        const excluded = params.excludedPaths.some((e) => coveredBy(e, f));
        if (outside || excluded)
          errors.push({
            code: 'PATH_SCOPE_VIOLATION',
            message: `Modified ${f} which is ${excluded ? 'excluded' : 'outside allowedPaths'}. Review and revert it manually if unwanted.`,
          });
      }
    } else if (changed.length) {
      warnings.push(
        `Files changed during a read-only task (probably edited by someone else concurrently): ${changed.join(', ')}`,
      );
    }

    this.store.saveResult(task.id, {
      finalResponse: res.finalResponse,
      findings,
      usage: res.usage,
      structured: { warnings, errors, testResults, ...structuredExtra },
    });
    if (res.reportedChanges.length) this.store.addEvent(task.id, 'reported_changes', res.reportedChanges);
    return { status: 'completed', changedFiles: changed, summary };
  }

  private recordEvent(taskId: string, e: ProviderEvent): void {
    if (e.type === 'reasoning') return; // reasoning summaries are verbose and rarely useful
    const data = e.type === 'message' ? { text: e.text.slice(0, 4000) } : e;
    this.store.addEvent(taskId, e.type, data);
  }

  // ------------------------------------------------------------------ logs & listing

  logs(
    id: string,
    afterId = 0,
    limit = 50,
  ): {
    events: Array<{ id: number; ts: string; type: string; data: unknown }>;
    total: number;
    nextAfterId: number | null;
  } {
    const { rows, total } = this.store.listEvents(id, afterId, limit);
    const events = rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      type: r.type,
      data: JSON.parse(r.data_json) as unknown,
    }));
    const last = rows[rows.length - 1];
    return { events, total, nextAfterId: last && rows.length === limit ? last.id : null };
  }

  fullOutput(id: string, offset = 0, limit = 8000): ReturnType<typeof pageText> | undefined {
    const r = this.store.getResult(id);
    if (!r?.final_response) return undefined;
    return pageText(r.final_response, offset, limit);
  }
}
