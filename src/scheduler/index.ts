import type { Config } from '../config/index.js';
import type { Store } from '../database/store.js';
import type { TaskRow, TaskStatus } from '../database/types.js';
import { TERMINAL_STATUSES } from '../database/types.js';
import type { Logger } from '../logger/index.js';
import { nowIso } from '../utils/ids.js';

export interface ExecOutcome {
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  errorCode?: string;
  errorSummary?: string;
  /** Provider says the failure is transient (rate limits, flaky transport). */
  retryable?: boolean;
  /** Files the run touched; auto-retry is refused for write tasks that already changed files. */
  changedFiles?: string[];
  summary?: string;
}

export type Executor = (task: TaskRow, signal: AbortSignal) => Promise<ExecOutcome>;

interface Running {
  controller: AbortController;
  timedOut: boolean;
  cancelled: boolean;
}

export interface TaskParamsLite {
  cwd: string;
}

/**
 * Priority queue with dependencies, per-workspace write locks, session locks, bounded concurrency,
 * exponential-backoff retries and a global rate-limit cool-down.
 */
export class Scheduler {
  private readonly running = new Map<string, Running>();
  private readonly waiters = new Map<string, Array<(t: TaskRow) => void>>();
  private cooldownUntil = 0;
  private cooldownTimer?: NodeJS.Timeout;
  private wakeTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly log: Logger,
    private readonly executor: Executor,
  ) {
    const persisted = this.store.getConfig('scheduler.cooldownUntil');
    if (persisted) this.cooldownUntil = Number(persisted) || 0;
  }

  get concurrency(): number {
    return this.config.maxConcurrency;
  }
  get runningCount(): number {
    return this.running.size;
  }
  get cooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - Date.now());
  }

  /** Called once at startup: reconcile persisted state with reality (no child process survives a restart). */
  recover(): { interrupted: string[]; requeued: string[] } {
    const interrupted: string[] = [];
    const requeued: string[] = [];
    for (const t of this.store.tasksByStatus(['running'])) {
      this.store.updateTask(t.id, {
        status: 'interrupted',
        completed_at: nowIso(),
        error_code: 'INTERRUPTED',
        error_summary:
          'MCP server restarted while this task was running. Its Codex process cannot be inspected any more; check the workspace and retry if needed.',
      });
      this.store.addEvent(t.id, 'recovered', { from: 'running', to: 'interrupted' });
      this.store.releaseFiles(t.id);
      interrupted.push(t.id);
    }
    for (const t of this.store.tasksByStatus(['queued', 'blocked'])) {
      if (t.prompt === null) {
        this.store.updateTask(t.id, {
          status: 'interrupted',
          completed_at: nowIso(),
          error_code: 'INTERRUPTED',
          error_summary:
            'Prompt storage is disabled, so this queued task cannot be restored after a restart.',
        });
        interrupted.push(t.id);
      } else requeued.push(t.id);
    }
    return { interrupted, requeued };
  }

  enqueue(taskId: string): void {
    this.store.addEvent(taskId, 'queued', {});
    this.kick();
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** Cancels a queued or running task. Returns false if the task is already terminal or unknown. */
  cancel(id: string, reason = 'Cancelled by request'): boolean {
    const run = this.running.get(id);
    if (run) {
      run.cancelled = true;
      run.controller.abort();
      return true;
    }
    const t = this.store.getTask(id);
    if (t && (t.status === 'queued' || t.status === 'blocked')) {
      this.finalize(t, { status: 'cancelled', errorCode: 'CANCELLED', errorSummary: reason });
      return true;
    }
    return false;
  }

  wait(id: string, timeoutMs: number): Promise<TaskRow | undefined> {
    const t = this.store.getTask(id);
    if (!t || TERMINAL_STATUSES.includes(t.status)) return Promise.resolve(t);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const arr = this.waiters.get(id) ?? [];
        this.waiters.set(
          id,
          arr.filter((f) => f !== done),
        );
        resolve(this.store.getTask(id));
      }, timeoutMs);
      const done = (row: TaskRow): void => {
        clearTimeout(timer);
        resolve(row);
      };
      this.waiters.set(id, [...(this.waiters.get(id) ?? []), done]);
    });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const [, r] of this.running) r.controller.abort();
    const deadline = Date.now() + 5000;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  kick(): void {
    if (this.stopped) return;
    queueMicrotask(() => this.pump());
  }

  private cwdOf(t: TaskRow): string {
    try {
      return (JSON.parse(t.params_json) as TaskParamsLite).cwd;
    } catch {
      return '';
    }
  }

  private pump(): void {
    if (this.stopped) return;
    if (Date.now() < this.cooldownUntil) {
      this.armWake(this.cooldownUntil - Date.now());
      return;
    }
    const candidates = this.store.tasksByStatus(['queued', 'blocked']);
    const now = Date.now();
    let nextWake = Infinity;
    const runningRows = [...this.running.keys()]
      .map((id) => this.store.getTask(id))
      .filter((t): t is TaskRow => Boolean(t));

    for (const t of candidates) {
      if (this.running.size >= this.config.maxConcurrency) break;
      if (this.running.has(t.id)) continue;

      if (t.not_before) {
        const at = Date.parse(t.not_before);
        if (at > now) {
          nextWake = Math.min(nextWake, at - now);
          continue;
        }
      }
      const deps = this.store.dependenciesOf(t.id);
      const failedDep = deps.find((d) =>
        ['failed', 'cancelled', 'timed_out', 'interrupted'].includes(d.status),
      );
      if (failedDep) {
        this.finalize(t, {
          status: 'failed',
          errorCode: 'DEPENDENCY_FAILED',
          errorSummary: `Dependency ${failedDep.id} ended as ${failedDep.status}`,
        });
        continue;
      }
      if (deps.some((d) => d.status !== 'completed')) {
        if (t.status !== 'blocked') this.store.updateTask(t.id, { status: 'blocked' });
        continue;
      }
      if (this.conflicts(t, runningRows)) continue;
      this.start(t);
      runningRows.push(t);
    }
    if (Number.isFinite(nextWake)) this.armWake(nextWake);
  }

  /** Writers are exclusive per workspace directory; every session runs one task at a time. */
  private conflicts(t: TaskRow, running: TaskRow[]): boolean {
    const cwd = this.cwdOf(t);
    const writes = t.sandbox_mode !== 'read-only';
    for (const r of running) {
      if (t.session_id && r.session_id === t.session_id) return true;
      if (this.cwdOf(r) !== cwd) continue;
      const rWrites = r.sandbox_mode !== 'read-only';
      if (writes || rWrites) return true;
    }
    return false;
  }

  private armWake(ms: number): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => this.kick(), Math.min(Math.max(ms, 50), 2 ** 30));
    this.wakeTimer.unref?.();
  }

  private start(task: TaskRow): void {
    const run: Running = { controller: new AbortController(), timedOut: false, cancelled: false };
    this.running.set(task.id, run);
    const startedAt = Date.now();
    this.store.updateTask(task.id, { status: 'running', started_at: nowIso(), not_before: null });
    this.store.addEvent(task.id, 'started', { attempt: task.retry_count + 1 });
    const timer = setTimeout(() => {
      run.timedOut = true;
      run.controller.abort();
    }, task.timeout_ms);
    timer.unref?.();

    const fresh = this.store.getTask(task.id) as TaskRow;
    this.executor(fresh, run.controller.signal)
      .catch((err: unknown): ExecOutcome => ({
        status: 'failed',
        errorCode: 'INTERNAL',
        errorSummary: err instanceof Error ? err.message : String(err),
      }))
      .then((outcome) => {
        clearTimeout(timer);
        this.running.delete(task.id);
        let o = outcome;
        if (run.timedOut)
          o = {
            ...o,
            status: 'timed_out',
            errorCode: 'TIMEOUT',
            errorSummary: `Timed out after ${task.timeout_ms} ms`,
          };
        else if (run.cancelled && o.status !== 'completed')
          o = { ...o, status: 'cancelled', errorCode: 'CANCELLED', errorSummary: 'Cancelled by request' };
        this.settle(this.store.getTask(task.id) as TaskRow, o, Date.now() - startedAt);
      });
  }

  private settle(task: TaskRow, o: ExecOutcome, durationMs: number): void {
    if (o.errorCode === 'RATE_LIMITED') this.enterCooldown(task.id);
    const noSideEffects = (o.changedFiles ?? []).length === 0;
    const canRetry =
      (o.status === 'failed' || o.status === 'timed_out') &&
      o.retryable === true &&
      task.retry_count < task.max_retries &&
      noSideEffects &&
      !this.stopped;
    if (canRetry) {
      const delay = Math.min(this.config.retryBaseDelayMs * 2 ** task.retry_count, 5 * 60_000);
      this.store.updateTask(task.id, {
        status: 'queued',
        retry_count: task.retry_count + 1,
        not_before: new Date(Date.now() + delay).toISOString(),
        error_code: o.errorCode ?? null,
        error_summary: o.errorSummary ?? null,
      });
      this.store.addEvent(task.id, 'retry_scheduled', {
        attempt: task.retry_count + 1,
        delayMs: delay,
        reason: o.errorSummary,
      });
      this.kick();
      return;
    }
    this.finalize(task, o, durationMs);
  }

  private enterCooldown(taskId: string): void {
    this.cooldownUntil = Date.now() + this.config.rateLimitCooldownMs;
    this.store.setConfig('scheduler.cooldownUntil', String(this.cooldownUntil));
    this.store.addEvent(taskId, 'rate_limited', {
      cooldownUntil: new Date(this.cooldownUntil).toISOString(),
    });
    this.log.warn('usage/rate limit hit: pausing scheduler', { cooldownMs: this.config.rateLimitCooldownMs });
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = setTimeout(() => this.kick(), this.config.rateLimitCooldownMs);
    this.cooldownTimer.unref?.();
  }

  /** Clears the cool-down manually (e.g. after the user confirmed the limit reset). */
  clearCooldown(): void {
    this.cooldownUntil = 0;
    this.store.setConfig('scheduler.cooldownUntil', '0');
    this.kick();
  }

  private finalize(task: TaskRow, o: ExecOutcome, durationMs?: number): void {
    const status: TaskStatus = o.status;
    const started = task.started_at ? Date.parse(task.started_at) : undefined;
    this.store.updateTask(task.id, {
      status,
      completed_at: nowIso(),
      duration_ms: durationMs ?? (started ? Date.now() - started : 0),
      error_code: o.errorCode ?? null,
      error_summary: o.errorSummary ?? null,
      ...(o.summary !== undefined ? { summary: o.summary } : {}),
    });
    this.store.addEvent(task.id, status, { errorCode: o.errorCode, error: o.errorSummary });
    const row = this.store.getTask(task.id) as TaskRow;
    for (const w of this.waiters.get(task.id) ?? []) w(row);
    this.waiters.delete(task.id);
    this.kick();
  }
}
