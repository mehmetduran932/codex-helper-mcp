import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const MIGRATIONS: string[] = [
  `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  provider TEXT NOT NULL,
  thread_id TEXT,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  model TEXT,
  reasoning_effort TEXT,
  sandbox_mode TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_id TEXT REFERENCES sessions(id),
  provider TEXT NOT NULL,
  model TEXT,
  reasoning_effort TEXT,
  kind TEXT NOT NULL,
  mode TEXT,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  is_async INTEGER NOT NULL DEFAULT 0,
  sandbox_mode TEXT NOT NULL,
  params_json TEXT NOT NULL,
  prompt TEXT,
  prompt_hash TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  worktree_id TEXT,
  parent_task_id TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  duration_ms INTEGER,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  test_results_json TEXT NOT NULL DEFAULT '[]',
  error_summary TEXT,
  error_code TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL,
  not_before TEXT,
  summary TEXT
);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_project ON tasks(project_id);
CREATE INDEX idx_tasks_dedupe ON tasks(dedupe_key, status);
CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  depends_on_id TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on_id)
);
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX idx_events_task ON task_events(task_id, id);
CREATE TABLE task_results (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  final_response TEXT,
  findings_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT,
  structured_json TEXT
);
CREATE TABLE worktrees (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  branch TEXT NOT NULL,
  path TEXT NOT NULL,
  base_revision TEXT NOT NULL,
  base_branch TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, branch)
);
CREATE TABLE file_ownership (
  project_id TEXT NOT NULL REFERENCES projects(id),
  path TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, path, task_id)
);
CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  target_task_id TEXT,
  iteration INTEGER NOT NULL DEFAULT 1,
  verdict TEXT,
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE configuration (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
ALTER TABLE worktrees ADD COLUMN baseline_json TEXT;
ALTER TABLE worktrees ADD COLUMN carried INTEGER NOT NULL DEFAULT 0;
`,
];

export function openDatabase(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as {
    v: number;
  };
  for (let i = row.v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i] as string);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        i + 1,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
