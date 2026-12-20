# AGENTS.md - codex-helper-mcp

Guidance for AI coding agents (Codex, Claude Code and others) working **on this repository**.

## What this project is
An MCP server (TypeScript, Node >= 22.13) that lets Claude Code use OpenAI Codex as an independent agent via the
official Codex SDK/CLI and the user's ChatGPT login. No API key, no private endpoints, no token handling.

## Commands
- `npm install` - install
- `npm run check` - typecheck + lint + all tests (mock provider; must pass before finishing)
- `npm run build` - compile to `dist/`
- `npm run test:real` - opt-in tests against a real, logged-in Codex (never part of `check`)
- `npm run format` - Prettier

## Layout
- `src/config` env -> `Config`. `src/security` redaction, path checks, policy (clients can only tighten policy).
- `src/providers` `AgentProvider` implementations: `codex-sdk` (default), `codex-cli`, `codex-app-server` (experimental).
- `src/scheduler` queue, priority, dependencies, per-directory write lock, retry/backoff, rate-limit cooldown.
- `src/orchestration` task service, review loop, finding verification, prompt catalog (`kinds.ts`).
- `src/workspace` + `src/git` worktrees, merge, conflict check. `src/database` SQLite (`node:sqlite`).
- `src/tools` MCP tool definitions. `src/server` MCP wiring, stdio entry, optional HTTP.
- `tests/helpers/mock-provider.ts` is the scripted provider used by tests.

## Rules
- Strict TypeScript; no `any`, no `console.*` (use the logger; stdout is the MCP channel).
- Never write to stdout except MCP frames. Logs go to stderr/file.
- Never invent SDK/protocol methods: verify against `node_modules` types or `codex app-server generate-json-schema`.
- Never run user git state-destroying commands (`stash`, `reset --hard`, `checkout --`, `clean`) on a user's repo.
- Child processes use `execFileSafe` (no shell). Paths from clients go through `resolveProjectPath`/`resolveInside`.
- Anything stored or returned to clients is redacted first.
- Do not report tests as passed unless they ran. Real-Codex tests only run with `CODEX_HELPER_REAL_TESTS=1`.
- Add a test for every behaviour change; keep `npm run check` green.
