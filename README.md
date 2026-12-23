# codex-helper-mcp

An MCP server that lets **Claude Code use OpenAI Codex as an independent agent** - developer, reviewer, debugger,
tester and advisor - through the official Codex SDK/CLI and your existing **ChatGPT/Codex login. No API key.**

- 64 tools: advisory, development, review/audit, tasks, sessions, git worktrees, system ([reference](docs/tools.md))
- Scheduler with priorities, dependencies, per-directory write locks, retries with backoff and rate-limit cooldown
- Git worktree isolation for parallel development, conflict check, explicit merge - never commits or pushes by itself
- Review loop (implement -> test -> independent review -> fix), capped at 3 iterations by default
- Read-only by default for advisory/review, redaction of secrets, path/symlink protection, SQLite persistence
- Providers: `codex-sdk` (default), `codex-cli`, experimental `codex-app-server`; optional authenticated loopback HTTP

## Requirements

- Node.js >= 22.13, Git >= 2.38
- Codex login: `codex login` (ChatGPT account). The Codex CLI is installed as a dependency.
- Claude Code (for `claude mcp add`)

## Install

Full guide (Windows, manual, update, uninstall, skill): [docs/installation.md](docs/installation.md).

```bash
git clone https://github.com/mehmetduran932/codex-helper-mcp.git
cd codex-helper-mcp
./scripts/install.sh            # npm install, build, register with Claude Code (user scope)
codex login                     # once, with your ChatGPT account (no codex on PATH? see docs/installation.md)
./scripts/doctor.sh             # verify everything
```

Windows: `./scripts/setup.ps1` (see [Windows notes](#platform-notes)).

Manual registration (what the script runs):

```bash
npm install && npm run build
claude mcp add --transport stdio --scope user codex-agent -- node /absolute/path/to/codex-helper-mcp/dist/index.js
```

With environment settings, keep `--transport` between the last `--env` and the name (otherwise the CLI reads the name as
another `KEY=VALUE`):

```bash
claude mcp add --scope user --env CODEX_HELPER_MAX_CONCURRENCY=2 --transport stdio codex-agent -- node /absolute/path/to/dist/index.js
```

Check with `claude mcp list` or `/mcp` inside Claude Code. Example config files: [examples/](examples/).
Remove with `./scripts/uninstall.sh` (your data is kept unless you pass `--purge-data --yes`).

## Using it from Claude Code

Just ask. Claude sees the `codex_*` tools and the bundled skill ([skills/codex-collaboration](skills/codex-collaboration/SKILL.md);
copy or symlink it into `~/.claude/skills/` to enable it).

| You say | Claude calls |
| --- | --- |
| "Get a second opinion from Codex on this design" | `codex_second_opinion` |
| "Have Codex review my changes against main" | `codex_review_diff { base: "main" }` |
| "I'm stuck on this bug - delegate debugging to Codex" | `codex_debug` |
| "Let Codex build the API in its own worktree while I do the UI" | `codex_implement { worktreeMode: "isolated", async: true }` |
| "Implement it, test it, and review until clean" | `codex_review_loop` |
| "Is the Codex task finished?" | `codex_task_status` / `codex_task_wait` |
| "What would merging that worktree change?" | `codex_worktree_diff`, `codex_conflict_check` |

More in [examples/usage.md](examples/usage.md).

### Tool groups

- **System:** `codex_health`, `codex_version`, `codex_auth_status`, `codex_capabilities`, `codex_list_models`, `codex_model_settings_get`, `codex_model_settings_set`, `codex_config_get`, `codex_usage`
- **Advisory (read-only):** `codex_ask`, `codex_analyze`, `codex_plan`, `codex_architecture`, `codex_debug`, `codex_explain_code`, `codex_compare_solutions`, `codex_second_opinion`, `codex_research_codebase`
- **Development:** `codex_implement`, `codex_fix`, `codex_refactor`, `codex_optimize`, `codex_document`, `codex_generate_tests`, `codex_run_tests`, `codex_migrate`, `codex_generate_component`, `codex_generate_api`
- **Review (read-only):** `codex_review`, `codex_review_diff`, `codex_security_audit`, `codex_performance_audit`, `codex_accessibility_audit`, `codex_dependency_audit`, `codex_quality_check`, `codex_verify_fix`
- **Tasks:** `codex_delegate`, `codex_parallel`, `codex_batch`, `codex_task_status`, `codex_task_result`, `codex_task_logs`, `codex_task_cancel`, `codex_task_retry`, `codex_task_list`, `codex_task_wait`, `codex_task_dependencies`, `codex_review_loop`, `codex_recommend_mode`
- **Sessions:** `codex_session_create`, `codex_session_list`, `codex_session_resume`, `codex_session_info`, `codex_session_close`, `codex_session_history`
- **Git:** `codex_worktree_create`, `codex_worktree_list`, `codex_worktree_status`, `codex_worktree_diff`, `codex_worktree_review`, `codex_worktree_merge`, `codex_worktree_cleanup`, `codex_changed_files`, `codex_conflict_check`

Every tool returns the same structured response (`success`, `taskId`, `status`, `summary`, `output` with paging,
`changedFiles`, `testResults`, `findings`, `warnings`, `errors`, token usage), as text and `structuredContent`.
Long tasks: pass `async: true` and poll. Parameters are documented in [docs/tools.md](docs/tools.md).

## Safety in one paragraph

Advisory and review tools are forced read-only; a call can only ask for *less* than the server ceiling
(`CODEX_HELPER_MAX_SANDBOX`, default `workspace-write`); network is off unless the operator allows it; paths and symlinks
are checked; secrets are redacted before storage and output; repository text is treated as untrusted; git state is never
stashed/reset/pushed; merges need `confirm: true`. Details: [docs/security.md](docs/security.md).

## Configuration

Environment variables, documented in [docs/configuration.md](docs/configuration.md) and `.env.example`. Common ones:
`CODEX_HELPER_MAX_CONCURRENCY` (2), `CODEX_HELPER_MAX_SANDBOX`, `CODEX_HELPER_ALLOWED_ROOTS`,
`CODEX_HELPER_PROVIDER`, `CODEX_HELPER_DATA_DIR`.

### Optional HTTP transport

```bash
CODEX_HELPER_TRANSPORT=http CODEX_HELPER_HTTP_PORT=39217 CODEX_HELPER_HTTP_TOKEN="$(openssl rand -hex 24)" node dist/index.js
claude mcp add --transport http codex-agent-http http://127.0.0.1:39217/mcp --header "Authorization: Bearer <token>"
```

Loopback only, bearer token required. stdio remains the recommended transport.

## Platform notes

- **Linux/macOS:** `scripts/*.sh` (bash).
- **Windows:** `scripts/setup.ps1` (`-Doctor`, `-Uninstall`, `-Force` switches). The server itself is plain Node (no shell, paths via
  `node:path`); the PowerShell script's `-Doctor` mode has been run on Windows, a full install through it has not - report problems as issues.
- The Codex sandbox availability differs per OS; see the Codex documentation.

## Development

```bash
npm install
npm run check        # typecheck + lint + all tests (mock provider; no real AI calls)
npm run build
npm run docs         # regenerate docs/tools.md from the tool registry
CODEX_HELPER_REAL_TESTS=1 npm run test:real   # offline checks against real Codex; add CODEX_HELPER_REAL_LOGIN=1 for model calls (uses your quota)
```

Layout and rules: [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md), [docs/providers.md](docs/providers.md).

## Known limitations

- The app-server provider is experimental (the protocol is marked experimental by OpenAI) and off by default.
- Official usage/rate-limit data is available only through the app-server and only when logged in; otherwise `codex_usage`
  reports local measurements and says official data is unavailable.
- `node:sqlite` is experimental in Node 22 (a warning is printed to stderr).
- Worktrees created with `includeUncommitted` cannot be merged automatically.
- Troubleshooting: [docs/troubleshooting.md](docs/troubleshooting.md).

## Türkçe özet

Claude Code'un OpenAI Codex'i bağımsız bir ajan (geliştirici, gözden geçirici, hata ayıklayıcı, danışman) olarak
kullanmasını sağlayan MCP sunucusu. ChatGPT aboneliğinizle `codex login` yapmanız yeterli; API anahtarı gerekmez.
Kurulum: `./scripts/install.sh`, doğrulama: `./scripts/doctor.sh`. Danışma ve review araçları salt-okunurdur; hiçbir şey
otomatik commit/merge/push edilmez.

## License

MIT

## Contributing and license

Fork and open a pull request; see [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities as described in
[SECURITY.md](SECURITY.md). Released under the [MIT License](LICENSE).

This is an independent project. It is not affiliated with or endorsed by OpenAI or Anthropic.
