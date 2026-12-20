# codex-helper-mcp

An MCP server that lets **Claude Code orchestrate OpenAI Codex** as an independent developer, reviewer, debugger and advisor — using your existing ChatGPT/Codex login (no separate API key).

> Status: under active development (Phase 1 of 5 complete). Full documentation lands with Phase 5.

## Quick start

```bash
npm install && npm run build
claude mcp add --transport stdio --scope user codex-agent -- node "$(pwd)/dist/index.js"
claude mcp list
```

Log in to Codex once with `codex login` (ChatGPT account). Then ask Claude to use the `codex_*` tools.

## Development

```bash
npm run check      # typecheck + lint + tests (mock provider, no real AI calls)
npm run test:real  # opt-in tests against a real, logged-in Codex
```
