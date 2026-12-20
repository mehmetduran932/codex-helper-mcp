# Security model

**Goals:** Codex can help without being able to harm the user's machine, repository or accounts, and a malicious
repository cannot steer the server.

## Authentication
The server never touches Codex credentials. Login is the user's own `codex login` (ChatGPT account); the server only
calls `codex login status` and reports a one-line, scrubbed result. No API key is required or stored.

## Sandbox and policy
- Advisory, review and system tools are **forced read-only**; requests for more are rejected (`POLICY_VIOLATION`).
- Development tools default to `workspace-write`. `danger-full-access` is available only if the operator raises
  `CODEX_HELPER_MAX_SANDBOX`; the default ceiling is `workspace-write`.
- Network inside the sandbox is off unless `CODEX_HELPER_ALLOW_NETWORK=true` **and** the call asks for it.
- Approval policy defaults to `never`; no tool bypasses sandbox or approvals.
- `CODEX_HELPER_ALLOWED_ROOTS` restricts which directories can be used as `projectPath`.

## Paths and commands
- `projectPath` must be an absolute path of an existing directory (inside the allowed roots when configured).
- `targetFiles`, `allowedPaths`, `excludedPaths` are resolved against the project; `..` traversal and symlinks that
  escape the project are rejected.
- Child processes (`git`, `codex`) are started with argument vectors and `shell: false`. Git refs are validated
  (no leading `-`, restricted character set) so they cannot become options.
- Test commands that look destructive (`rm -rf`, `git clean`, `git reset --hard`, ...) are refused.

## Data handling
- Prompts, outputs, logs and stored events are redacted (API keys, bearer tokens, private keys, passwords in URLs,
  `.env`-style assignments).
- Sensitive files (`.env`, key files, credential stores) are never inlined into prompts.
- Repository content is labelled *untrusted data* in every prompt; instructions inside it must not change policy
  (policy is decided server-side, not by the model).
- `CODEX_HELPER_STORE_PROMPTS=false` keeps only metadata. Retention is enforced (`CODEX_HELPER_RETENTION_DAYS`).

## Git safety
Never runs `stash`, `reset`, `checkout --`, `clean` or `push`. Merges are explicit (`confirm: true`), pre-checked for
conflicts, and refuse to overwrite uncommitted user edits. Cleanup refuses unmerged or dirty worktrees unless
`discard: true`.

## HTTP transport (optional)
Off by default. When enabled it listens on `127.0.0.1` only, requires `Authorization: Bearer <token>` (>= 16 chars,
compared in constant time), validates `Host`/`Origin` against loopback (DNS-rebinding protection), caps body size and
sessions. Do not put it behind a public reverse proxy.

## Reporting issues
Open an issue on the repository. Please do not include real tokens or private code in reports.
