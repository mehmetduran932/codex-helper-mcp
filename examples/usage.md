# Usage examples (what to ask Claude Code)

- "Ask Codex for a second opinion on the caching approach in `src/cache` before I implement it."
  -> `codex_second_opinion`
- "Have Codex review my current changes against main and tell me which findings are verified."
  -> `codex_review_diff { base: "main" }`
- "This test fails intermittently and I'm stuck. Delegate debugging to Codex, read-only."
  -> `codex_debug`
- "Let Codex implement the REST endpoints while I do the UI. Keep it in its own worktree."
  -> `codex_implement { worktreeMode: "isolated", async: true }`, then `codex_worktree_diff` / `codex_conflict_check` / `codex_worktree_merge`
- "Implement this feature with Codex, run the tests, and have another Codex session review it until clean (max 3 rounds)."
  -> `codex_review_loop`
- "How much Codex usage have we consumed?" -> `codex_usage`

Start the HTTP transport instead of stdio:

```bash
CODEX_HELPER_TRANSPORT=http CODEX_HELPER_HTTP_PORT=39217 \
CODEX_HELPER_HTTP_TOKEN="$(openssl rand -hex 24)" node dist/index.js
```
