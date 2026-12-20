# CLAUDE.md - codex-helper-mcp

See `AGENTS.md` for repository layout, commands and rules; they apply to Claude Code as well.

## Using the codex-agent tools while working here
- Read `skills/codex-collaboration/SKILL.md` before delegating to Codex.
- Use `codex_review_diff` for an independent review of your own changes before you finish, and verify findings
  (`verified: true` first) instead of accepting them blindly.
- Delegate only self-contained work; keep `projectPath` absolute and context minimal. Never include secrets.

## Before finishing a change
1. `npm run check` is green.
2. New behaviour has a test; no `TODO`/placeholder code.
3. Docs (`README.md`, `docs/`) updated when tools, config or behaviour changed.
