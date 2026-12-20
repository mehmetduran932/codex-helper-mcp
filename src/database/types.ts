import type { ProviderId, SandboxMode } from '../config/index.js';

export type TaskStatus =
  'queued' | 'blocked' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';

export const TERMINAL_STATUSES: TaskStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
];

export interface ProjectRow {
  id: string;
  path: string;
  name: string;
  created_at: string;
  last_used_at: string;
}

export interface SessionRow {
  id: string;
  project_id: string;
  provider: ProviderId;
  thread_id: string | null;
  title: string | null;
  status: 'active' | 'closed';
  model: string | null;
  reasoning_effort: string | null;
  sandbox_mode: SandboxMode | null;
  turn_count: number;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  project_id: string;
  session_id: string | null;
  provider: ProviderId;
  model: string | null;
  reasoning_effort: string | null;
  kind: string;
  mode: string | null;
  status: TaskStatus;
  priority: number;
  is_async: number;
  sandbox_mode: SandboxMode;
  params_json: string;
  prompt: string | null;
  prompt_hash: string;
  dedupe_key: string;
  worktree_id: string | null;
  parent_task_id: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  changed_files_json: string;
  test_results_json: string;
  error_summary: string | null;
  error_code: string | null;
  retry_count: number;
  max_retries: number;
  timeout_ms: number;
  not_before: string | null;
  summary: string | null;
}

export interface WorktreeRow {
  id: string;
  project_id: string;
  name: string;
  branch: string;
  path: string;
  base_revision: string;
  base_branch: string | null;
  status: 'active' | 'merged' | 'removed';
  task_id: string | null;
  /** JSON map path -> content hash of carried uncommitted files at creation time (null = clean base). */
  baseline_json: string | null;
  /** 1 when uncommitted changes of the main workspace were copied into the worktree. */
  carried: number;
  created_at: string;
  updated_at: string;
}

export interface TaskEventRow {
  id: number;
  task_id: string;
  ts: string;
  type: string;
  data_json: string;
}
