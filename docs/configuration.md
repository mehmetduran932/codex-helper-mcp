# Configuration

All settings are environment variables (see `.env.example`). Pass them with `claude mcp add --env KEY=VALUE ...`
(put `--transport stdio` between the last `--env` and the server name) or in the `env` block of an MCP config file.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CODEX_HELPER_DATA_DIR` | `~/.codex-helper-mcp` | Database, worktrees, logs. |
| `CODEX_HELPER_CODEX_PATH` | bundled / PATH | Explicit path to the Codex CLI. |
| `CODEX_HELPER_ALLOWED_ROOTS` | any directory | Path-list (`:` or `;` or `,`) of allowed project roots. |
| `CODEX_HELPER_MAX_SANDBOX` | `workspace-write` | Ceiling: `read-only`, `workspace-write`, `danger-full-access`. |
| `CODEX_HELPER_ALLOW_NETWORK` | `false` | Allow calls to enable sandbox network access. |
| `CODEX_HELPER_PROVIDER` | `codex-sdk` | `codex-sdk`, `codex-cli`, `codex-app-server`. |
| `CODEX_HELPER_ENABLE_APP_SERVER` | `false` | Register the experimental app-server provider. |
| `CODEX_HELPER_MAX_CONCURRENCY` | `2` | Parallel tasks (1-16). |
| `CODEX_HELPER_MAX_REVIEW_ITERATIONS` | `3` | Upper bound for `codex_review_loop`. |
| `CODEX_HELPER_DEFAULT_TIMEOUT_MS` | `900000` | Task timeout when the call gives none. |
| `CODEX_HELPER_SYNC_WAIT_MS` | `100000` | How long a non-async call blocks before returning a running `taskId`. |
| `CODEX_HELPER_STORE_PROMPTS` | `true` | Store (redacted) prompts and outputs. |
| `CODEX_HELPER_RETENTION_DAYS` | `30` | Purge older records (0 = keep). |
| `CODEX_HELPER_TRANSPORT` | `stdio` | `stdio`, `http` or `both`. |
| `CODEX_HELPER_HTTP_PORT` / `CODEX_HELPER_HTTP_TOKEN` | unset | Loopback HTTP; token >= 16 chars, required. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. Logs go to stderr and `<data>/logs`. |

Invalid combinations (HTTP without token, `codex-app-server` provider without enabling it, short token) fail at startup.
`codex_config_get` shows the effective configuration with secrets redacted.
