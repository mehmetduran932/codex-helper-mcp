# Architecture

```
Claude Code ──MCP (stdio | loopback HTTP)──▶ tools ──▶ TaskService ──▶ Scheduler ──▶ AgentProvider ──▶ Codex
                                               │            │                │
                                               ▼            ▼                ▼
                                           SQLite store   Workspace      codex-sdk | codex-cli | codex-app-server
                                          (tasks, events, (git worktrees,
                                           sessions, ...)  ownership, merge)
```

## Layers

| Layer | Directory | Responsibility |
| --- | --- | --- |
| Config | `src/config` | Environment -> typed `Config`. Secure defaults. |
| Security | `src/security` | Redaction, path/symlink checks, sandbox policy resolution. |
| Providers | `src/providers` | `AgentProvider` interface and its implementations. |
| Scheduler | `src/scheduler` | Queue, priority, dependencies, locks, retry/backoff, cooldown. |
| Orchestration | `src/orchestration` | Task service, review loop, finding verification, prompt catalog. |
| Workspace | `src/workspace`, `src/git` | Worktrees, change tracking, conflict check, merge, cleanup. |
| Persistence | `src/database` | SQLite via `node:sqlite` (no native dependency). |
| Tools | `src/tools` | MCP tool definitions; thin wrappers over the services. |
| Server | `src/server`, `src/index.ts` | MCP wiring, stdio entry, optional HTTP transport. |

## Key decisions

- **Official Codex only.** The primary provider is `@openai/codex-sdk`, which drives the Codex CLI and its own login
  session. The server never reads Codex credential files, never handles OAuth tokens and never calls private
  endpoints. The deprecated `codex mcp-server` is not used.
- **Policy can only tighten.** A tool's default sandbox (read-only for advisory, review and system tools) is combined
  with the client request and the server ceiling (`CODEX_HELPER_MAX_SANDBOX`). A client can never escalate beyond
  either. Network access needs a server-level opt-in.
- **Failover never runs a task twice.** If a provider fails *before* the model started acting, the registry offers the
  alternative provider (SDK <-> CLI). Once a run started, a failure is reported, never silently re-executed.
- **Retry is conservative.** Automatic retry uses exponential backoff, is refused when files were already changed (the
  caller can opt in with `codex_task_retry acceptRework`), and a rate limit pauses the whole scheduler instead of
  looping.
- **Writers are exclusive per directory; sessions are serialised.** Read-only tasks run in parallel up to
  `CODEX_HELPER_MAX_CONCURRENCY` (default 2). Two writers never share a working directory; use isolated worktrees for
  parallel development.
- **Changed files come from Git, not from Codex's claims.** The service snapshots the working tree (blob hashes) before
  and after a run and diffs the snapshots. No `stash`, `reset` or `checkout` is ever run on the user's tree, and files
  that were already dirty are not attributed to the task.
- **Findings and test results are verified.** Review findings are checked against the real files
  (`verified | unverified | rejected`); hallucinated ones are dropped. A "tests passed" claim is cross-checked
  against the exit codes of the commands the provider actually observed.
- **Context is bounded.** Prompts carry a short envelope (task, constraints, targeted files, previous task results)
  rather than the repository. Everything is redacted; repository text is labelled untrusted.
- **Everything persists.** Tasks, events, sessions, worktrees, file ownership and reviews survive restarts. Tasks that
  were running when the process died are marked `interrupted` (or re-queued if safe) on startup.

## Worktrees

`worktreeMode`:

- `shared` (default) - work in the project directory; writers are serialised.
- `isolated` - a new branch `codex/<name>` in a separate worktree under the data directory, created from the current
  HEAD. Uncommitted changes in the main tree are *not* copied (a warning says so) unless `includeUncommitted` is used,
  in which case the worktree cannot be merged automatically.
- `readonly` - the project directory with a read-only sandbox, enforced.

`codex_worktree_merge` requires `confirm: true`, refuses on conflicts (detected with `git merge-tree --write-tree`
before touching anything) and refuses to merge over uncommitted edits in the main tree. It stages but does not commit
unless asked. Nothing is pushed, ever.

## Review loop

`codex_review_loop` runs: implement -> (optional tests) -> independent review(s) -> fix, repeating until no blocking
finding remains or the iteration cap is reached (default 3, server limit `CODEX_HELPER_MAX_REVIEW_ITERATIONS`). The
fix step resumes the implementer's Codex thread; reviewers start fresh sessions so they stay independent. If the cap
is hit, the response is `NOT_ACCEPTED` with the remaining findings.

## Data

Everything lives under `CODEX_HELPER_DATA_DIR` (default `~/.codex-helper-mcp`): `helper.db`, `worktrees/`, `logs/`.
Prompts and outputs are redacted before storage; `CODEX_HELPER_STORE_PROMPTS=false` stores metadata only; records older
than `CODEX_HELPER_RETENTION_DAYS` are purged.
