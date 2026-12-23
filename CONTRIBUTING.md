# Contributing to codex-helper-mcp

Bug reports, feature requests, documentation fixes and code contributions are welcome.

## How changes get in

Nobody outside the maintainers can push or merge to this repository. All contributions follow **fork and pull request**:

1. Fork the repository and create a branch (`feature/...`, `fix/...`, `docs/...`, `refactor/...`, `test/...`).
2. Make a focused change and add tests for behaviour you change.
3. Run the checks:

   ```bash
   npm install
   npm run check    # typecheck, lint, tests (mock provider, no real model calls)
   npm run build
   npm run docs     # only if you changed tool definitions
   ```

4. Open a pull request against `main`. It is merged only after CI passes and the code owner approves it.

## Rules

- Never weaken a sandbox, permission or path check without saying so explicitly in the pull request.
- Do not include secrets, tokens, personal paths or real conversation transcripts in code or test fixtures.
- Project layout and conventions: [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md).

Security problems must not be reported in public issues; see [SECURITY.md](SECURITY.md).
