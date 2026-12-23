# Installation guide

## 1. Requirements

| Requirement | Version | Check |
| --- | --- | --- |
| Node.js | >= 22.13 | `node -v` |
| Git | >= 2.38 (`merge-tree --write-tree`) | `git --version` |
| Claude Code | current | `claude --version` |
| Codex login | ChatGPT account | `codex login status` |

The Codex CLI is installed as an npm dependency; a separate global install is not needed. No OpenAI API key is used.

## 2. Automatic install (Linux / macOS)

```bash
git clone https://github.com/mehmetduran932/codex-helper-mcp.git
cd codex-helper-mcp
./scripts/install.sh
```

Options: `--scope user|local|project` (default `user`), `--name codex-agent`, `--env KEY=VALUE` (repeatable),
`--skip-build`, `--force` (replace an existing registration), `--dry-run` (print commands only).

The script checks Node/Git versions, runs `npm install` and `npm run build`, then registers the server with
`claude mcp add`. It never edits your Claude config files directly.

## 3. Windows

```powershell
git clone https://github.com/mehmetduran932/codex-helper-mcp.git
cd codex-helper-mcp
./scripts/setup.ps1                 # install + register
./scripts/setup.ps1 -Doctor         # verify build and Codex only
./scripts/setup.ps1 -Force          # replace an existing registration
./scripts/setup.ps1 -Uninstall
```

Parameters: `-Scope`, `-Name`, `-Env @('KEY=VALUE')`, `-SkipBuild`. On Windows only the `-Doctor` mode has been exercised so far; report problems as issues.

## 4. Manual install

```bash
npm install
npm run build
claude mcp add --transport stdio --scope user codex-agent -- node /absolute/path/to/codex-helper-mcp/dist/index.js
```

With environment variables, `--transport` must sit between the last `--env` and the name:

```bash
claude mcp add --scope user --env CODEX_HELPER_MAX_CONCURRENCY=2 --env CODEX_HELPER_MAX_SANDBOX=workspace-write \
  --transport stdio codex-agent -- node /absolute/path/to/codex-helper-mcp/dist/index.js
```

Scopes: `local` (this project, only you), `project` (shared via `.mcp.json`), `user` (all your projects).
Config-file alternatives: `examples/mcp.stdio.json`, `examples/mcp.http.json`.

## 5. Log in to Codex (once)

```bash
codex login          # sign in with your ChatGPT account
codex login status
```

If `codex` is not on PATH use the bundled one: `node node_modules/@openai/codex/bin/codex.js login`.

## 6. Verify

```bash
./scripts/doctor.sh                 # Node, Git, build, Codex, login, registration, real MCP handshake
claude mcp list                     # codex-agent should be listed
```

Inside Claude Code run `/mcp`, then ask Claude to call `codex_health` and `codex_auth_status`.

## 7. Enable the skill (recommended)

```bash
mkdir -p ~/.claude/skills
ln -s "$(pwd)/skills/codex-collaboration" ~/.claude/skills/codex-collaboration
```

On Windows copy the `skills/codex-collaboration` folder into `%USERPROFILE%\.claude\skills\`.

## 8. Optional settings

See [configuration.md](configuration.md). Typical hardening: `CODEX_HELPER_ALLOWED_ROOTS=/path/to/your/projects`,
`CODEX_HELPER_MAX_SANDBOX=read-only` for an advisory-only setup. Optional loopback HTTP and the experimental app-server
provider are described in the README and [providers.md](providers.md).

## 9. Update

```bash
git pull && npm install && npm run build
```

Claude Code starts a new server process per session, so restart the session (or `/mcp` reconnect) afterwards.

## 10. Uninstall

```bash
./scripts/uninstall.sh                      # removes the registration, keeps your data
./scripts/uninstall.sh --purge-data --yes   # also deletes ~/.codex-helper-mcp (tasks, worktrees, logs)
```

`--purge-data` only deletes a directory that looks like this tool's data directory.

## 11. Run from a package (optional)

`npm pack` produces a tarball; after `npm install -g ./codex-helper-mcp-0.1.0.tgz` the binary `codex-helper-mcp` is on
PATH and can be registered with `claude mcp add --transport stdio --scope user codex-agent -- codex-helper-mcp`.
This has not been published to the npm registry.

Problems? See [troubleshooting.md](troubleshooting.md).
