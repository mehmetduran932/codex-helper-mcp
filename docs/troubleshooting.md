# Troubleshooting

Start with `./scripts/doctor.sh` (Windows: `./scripts/setup.ps1 -Doctor`), then `codex_health` from Claude Code.

| Symptom | Cause / fix |
| --- | --- |
| `AUTH_REQUIRED` / "Not logged in" | Run `codex login` and sign in with your ChatGPT account. Check with `codex_auth_status`. |
| `RATE_LIMITED` | Your Codex plan limit was hit. The scheduler pauses (`codex_usage` shows the cooldown). Do not retry in a loop. |
| `PROVIDER_UNAVAILABLE` | Codex CLI missing or not startable. Run `npm install`, or set `CODEX_HELPER_CODEX_PATH`. |
| `POLICY_VIOLATION` | The request asked for more than the tool or server allows (e.g. write access on an advisory tool). Lower the request or raise `CODEX_HELPER_MAX_SANDBOX` deliberately. |
| `PATH_NOT_ALLOWED` | Path outside `CODEX_HELPER_ALLOWED_ROOTS`, or a traversal/symlink escape. |
| Tool returns `running` | The call exceeded the sync wait; poll `codex_task_wait` / `codex_task_status`, or pass `async: true`. |
| Worktree merge refused | See the error: conflicts (resolve in the worktree), or uncommitted edits in the main tree (commit or move them). |
| `node:sqlite` experimental warning | Harmless; it goes to stderr, never to the MCP channel. |
| Server not listed in `/mcp` | `claude mcp list`; re-run `./scripts/install.sh --force`. Use an absolute path to `dist/index.js`. |
| HTTP 401/403 | Wrong bearer token, or non-loopback `Host`/`Origin`. |
| `codex-app-server` fails | Experimental; check `codex app-server --help` works with your Codex version, or use `codex-sdk`. |
