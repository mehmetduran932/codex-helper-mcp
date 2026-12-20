import type { SQLInputValue } from 'node:sqlite';
import { redactString } from '../security/redact.js';
import { newId, nowIso } from '../utils/ids.js';
import type { Db } from './index.js';
import type { ProjectRow, SessionRow, TaskEventRow, TaskRow, TaskStatus, WorktreeRow } from './types.js';
import { TERMINAL_STATUSES } from './types.js';

type Params = SQLInputValue[];

export interface TaskFilter {
  projectId?: string;
  status?: TaskStatus[];
  sessionId?: string;
  kind?: string;
}

export interface StoreOptions {
  storePrompts: boolean;
}

/** Typed access to the SQLite database. All text persisted from prompts/logs is redacted first. */
export class Store {
  constructor(
    readonly db: Db,
    private readonly opts: StoreOptions = { storePrompts: true },
  ) {}

  private all<T>(sql: string, params: Params = []): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }
  private get<T>(sql: string, params: Params = []): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }
  private run(sql: string, params: Params = []): void {
    this.db.prepare(sql).run(...params);
  }

  // ---- projects
  upsertProject(path: string, name?: string): ProjectRow {
    const now = nowIso();
    const existing = this.get<ProjectRow>('SELECT * FROM projects WHERE path = ?', [path]);
    if (existing) {
      this.run('UPDATE projects SET last_used_at = ? WHERE id = ?', [now, existing.id]);
      return { ...existing, last_used_at: now };
    }
    const row: ProjectRow = {
      id: newId(),
      path,
      name: name ?? (path.split(/[\\/]/).filter(Boolean).pop() || path),
      created_at: now,
      last_used_at: now,
    };
    this.run('INSERT INTO projects (id, path, name, created_at, last_used_at) VALUES (?,?,?,?,?)', [
      row.id,
      row.path,
      row.name,
      row.created_at,
      row.last_used_at,
    ]);
    return row;
  }
  getProject(id: string): ProjectRow | undefined {
    return this.get<ProjectRow>('SELECT * FROM projects WHERE id = ?', [id]);
  }
  listProjects(): ProjectRow[] {
    return this.all<ProjectRow>('SELECT * FROM projects ORDER BY last_used_at DESC');
  }

  // ---- sessions
  createSession(
    s: Omit<SessionRow, 'id' | 'created_at' | 'updated_at' | 'turn_count' | 'status'> & { id?: string },
  ): SessionRow {
    const now = nowIso();
    const row: SessionRow = {
      ...s,
      id: s.id ?? newId(),
      status: 'active',
      turn_count: 0,
      created_at: now,
      updated_at: now,
    };
    this.run(
      `INSERT INTO sessions (id, project_id, provider, thread_id, title, status, model, reasoning_effort, sandbox_mode, turn_count, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.id,
        row.project_id,
        row.provider,
        row.thread_id,
        row.title,
        row.status,
        row.model,
        row.reasoning_effort,
        row.sandbox_mode,
        row.turn_count,
        row.created_at,
        row.updated_at,
      ],
    );
    return row;
  }
  getSession(id: string): SessionRow | undefined {
    return this.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [id]);
  }
  getSessionByThread(threadId: string): SessionRow | undefined {
    return this.get<SessionRow>('SELECT * FROM sessions WHERE thread_id = ?', [threadId]);
  }
  listSessions(f: { projectId?: string; status?: 'active' | 'closed' } = {}): SessionRow[] {
    const where: string[] = [];
    const p: Params = [];
    if (f.projectId) {
      where.push('project_id = ?');
      p.push(f.projectId);
    }
    if (f.status) {
      where.push('status = ?');
      p.push(f.status);
    }
    return this.all<SessionRow>(
      `SELECT * FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC`,
      p,
    );
  }
  updateSession(
    id: string,
    patch: Partial<
      Pick<
        SessionRow,
        'thread_id' | 'title' | 'status' | 'model' | 'reasoning_effort' | 'sandbox_mode' | 'turn_count'
      >
    >,
  ): void {
    this.update('sessions', id, { ...patch, updated_at: nowIso() });
  }

  // ---- tasks
  createTask(t: Omit<TaskRow, 'created_at'> & { created_at?: string }): TaskRow {
    const row: TaskRow = {
      ...t,
      created_at: t.created_at ?? nowIso(),
      prompt: this.opts.storePrompts && t.prompt ? redactString(t.prompt) : null,
    };
    const cols = Object.keys(row) as (keyof TaskRow)[];
    this.run(
      `INSERT INTO tasks (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c] as SQLInputValue),
    );
    return row;
  }
  getTask(id: string): TaskRow | undefined {
    return this.get<TaskRow>('SELECT * FROM tasks WHERE id = ?', [id]);
  }
  updateTask(id: string, patch: Partial<TaskRow>): void {
    this.update('tasks', id, patch as Record<string, unknown>);
  }
  listTasks(f: TaskFilter = {}, limit = 50, offset = 0): { rows: TaskRow[]; total: number } {
    const where: string[] = [];
    const p: Params = [];
    if (f.projectId) {
      where.push('project_id = ?');
      p.push(f.projectId);
    }
    if (f.sessionId) {
      where.push('session_id = ?');
      p.push(f.sessionId);
    }
    if (f.kind) {
      where.push('kind = ?');
      p.push(f.kind);
    }
    if (f.status?.length) {
      where.push(`status IN (${f.status.map(() => '?').join(',')})`);
      p.push(...f.status);
    }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = (this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks ${w}`, p)?.n ?? 0) as number;
    const rows = this.all<TaskRow>(`SELECT * FROM tasks ${w} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [
      ...p,
      limit,
      offset,
    ]);
    return { rows, total };
  }
  /** Active (non-terminal) task with the same dedupe key, used for duplicate prevention. */
  findActiveByDedupe(key: string): TaskRow | undefined {
    return this.get<TaskRow>(
      `SELECT * FROM tasks WHERE dedupe_key = ? AND status IN ('queued','blocked','running') ORDER BY created_at LIMIT 1`,
      [key],
    );
  }
  findRecentCompletedByDedupe(key: string, withinMs: number): TaskRow | undefined {
    const since = new Date(Date.now() - withinMs).toISOString();
    return this.get<TaskRow>(
      `SELECT * FROM tasks WHERE dedupe_key = ? AND status = 'completed' AND completed_at >= ? ORDER BY completed_at DESC LIMIT 1`,
      [key, since],
    );
  }
  tasksByStatus(statuses: TaskStatus[]): TaskRow[] {
    return this.all<TaskRow>(
      `SELECT * FROM tasks WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY priority DESC, created_at`,
      statuses,
    );
  }

  addDependency(taskId: string, dependsOn: string): void {
    this.run('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?,?)', [
      taskId,
      dependsOn,
    ]);
  }
  dependenciesOf(taskId: string): TaskRow[] {
    return this.all<TaskRow>(
      'SELECT t.* FROM tasks t JOIN task_dependencies d ON d.depends_on_id = t.id WHERE d.task_id = ?',
      [taskId],
    );
  }
  dependentsOf(taskId: string): TaskRow[] {
    return this.all<TaskRow>(
      'SELECT t.* FROM tasks t JOIN task_dependencies d ON d.task_id = t.id WHERE d.depends_on_id = ?',
      [taskId],
    );
  }

  // ---- events
  addEvent(taskId: string, type: string, data: unknown): void {
    this.run('INSERT INTO task_events (task_id, ts, type, data_json) VALUES (?,?,?,?)', [
      taskId,
      nowIso(),
      type,
      redactString(JSON.stringify(data ?? null)),
    ]);
  }
  listEvents(taskId: string, afterId = 0, limit = 100): { rows: TaskEventRow[]; total: number } {
    const rows = this.all<TaskEventRow>(
      'SELECT * FROM task_events WHERE task_id = ? AND id > ? ORDER BY id LIMIT ?',
      [taskId, afterId, limit],
    );
    const total =
      this.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?', [taskId])?.n ?? 0;
    return { rows, total };
  }

  // ---- results
  saveResult(
    taskId: string,
    r: { finalResponse?: string; findings?: unknown[]; usage?: unknown; structured?: unknown },
  ): void {
    this.run(
      `INSERT INTO task_results (task_id, final_response, findings_json, usage_json, structured_json) VALUES (?,?,?,?,?)
       ON CONFLICT(task_id) DO UPDATE SET final_response=excluded.final_response, findings_json=excluded.findings_json,
       usage_json=excluded.usage_json, structured_json=excluded.structured_json`,
      [
        taskId,
        this.opts.storePrompts && r.finalResponse ? redactString(r.finalResponse) : null,
        JSON.stringify(r.findings ?? []),
        r.usage ? JSON.stringify(r.usage) : null,
        r.structured ? redactString(JSON.stringify(r.structured)) : null,
      ],
    );
  }
  getResult(taskId: string):
    | {
        task_id: string;
        final_response: string | null;
        findings_json: string;
        usage_json: string | null;
        structured_json: string | null;
      }
    | undefined {
    return this.get('SELECT * FROM task_results WHERE task_id = ?', [taskId]);
  }
  usageTotals(): {
    tasks: number;
    input: number;
    cachedInput: number;
    output: number;
    reasoningOutput: number;
  } {
    const rows = this.all<{ usage_json: string }>(
      'SELECT usage_json FROM task_results WHERE usage_json IS NOT NULL',
    );
    const t = { tasks: rows.length, input: 0, cachedInput: 0, output: 0, reasoningOutput: 0 };
    for (const r of rows) {
      const u = JSON.parse(r.usage_json) as Record<string, number>;
      t.input += u['input_tokens'] ?? 0;
      t.cachedInput += u['cached_input_tokens'] ?? 0;
      t.output += u['output_tokens'] ?? 0;
      t.reasoningOutput += u['reasoning_output_tokens'] ?? 0;
    }
    return t;
  }

  // ---- worktrees
  createWorktree(w: Omit<WorktreeRow, 'id' | 'created_at' | 'updated_at' | 'status'>): WorktreeRow {
    const now = nowIso();
    const row: WorktreeRow = { ...w, id: newId(), status: 'active', created_at: now, updated_at: now };
    const cols = Object.keys(row) as (keyof WorktreeRow)[];
    this.run(
      `INSERT INTO worktrees (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c] as SQLInputValue),
    );
    return row;
  }
  getWorktree(id: string): WorktreeRow | undefined {
    return this.get<WorktreeRow>('SELECT * FROM worktrees WHERE id = ?', [id]);
  }
  listWorktrees(projectId?: string): WorktreeRow[] {
    return projectId
      ? this.all<WorktreeRow>('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC', [
          projectId,
        ])
      : this.all<WorktreeRow>('SELECT * FROM worktrees ORDER BY created_at DESC');
  }
  updateWorktree(id: string, patch: Partial<WorktreeRow>): void {
    this.update('worktrees', id, { ...patch, updated_at: nowIso() });
  }

  // ---- file ownership
  claimFiles(projectId: string, taskId: string, files: string[]): void {
    const now = nowIso();
    for (const f of files) {
      this.run(
        'INSERT OR IGNORE INTO file_ownership (project_id, path, task_id, claimed_at) VALUES (?,?,?,?)',
        [projectId, f, taskId, now],
      );
    }
  }
  releaseFiles(taskId: string): void {
    this.run('DELETE FROM file_ownership WHERE task_id = ?', [taskId]);
  }
  ownersOf(projectId: string): Array<{ path: string; task_id: string }> {
    return this.all('SELECT path, task_id FROM file_ownership WHERE project_id = ?', [projectId]);
  }

  // ---- reviews
  addReview(r: {
    taskId: string;
    targetTaskId?: string;
    iteration: number;
    verdict: string;
    findings: unknown[];
  }): string {
    const id = newId();
    this.run(
      'INSERT INTO reviews (id, task_id, target_task_id, iteration, verdict, findings_json, created_at) VALUES (?,?,?,?,?,?,?)',
      [
        id,
        r.taskId,
        r.targetTaskId ?? null,
        r.iteration,
        r.verdict,
        redactString(JSON.stringify(r.findings)),
        nowIso(),
      ],
    );
    return id;
  }
  listReviews(
    taskId: string,
  ): Array<{ id: string; iteration: number; verdict: string; findings_json: string }> {
    return this.all(
      'SELECT id, iteration, verdict, findings_json FROM reviews WHERE task_id = ? ORDER BY iteration',
      [taskId],
    );
  }

  // ---- configuration
  getConfig(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM configuration WHERE key = ?', [key])?.value;
  }
  setConfig(key: string, value: string): void {
    this.run(
      'INSERT INTO configuration (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
      [key, value, nowIso()],
    );
  }

  // ---- maintenance
  /** Deletes terminal tasks (with events/results) older than the retention window. Returns deleted count. */
  purgeOlderThan(days: number): number {
    if (days <= 0) return 0;
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    const ids = this.all<{ id: string }>(
      `SELECT id FROM tasks WHERE status IN (${TERMINAL_STATUSES.map(() => '?').join(',')}) AND created_at < ?`,
      [...TERMINAL_STATUSES, cutoff],
    ).map((r) => r.id);
    for (const id of ids) {
      for (const t of ['task_events', 'task_results', 'reviews', 'file_ownership'])
        this.run(`DELETE FROM ${t} WHERE task_id = ?`, [id]);
      this.run('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_id = ?', [id, id]);
      this.run('DELETE FROM tasks WHERE id = ?', [id]);
    }
    return ids.length;
  }

  private update(table: string, id: string, patch: Record<string, unknown>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    for (const [k] of entries) if (!/^[a-z_]+$/.test(k)) throw new Error(`Invalid column name: ${k}`);
    this.run(`UPDATE ${table} SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, [
      ...entries.map(([, v]) => v as SQLInputValue),
      id,
    ]);
  }
}
