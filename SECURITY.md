# Security Policy

## Supported versions

Only the latest commit on `main` (0.1.x) receives security fixes.

## Reporting a vulnerability

Do **not** open a public issue. Use [GitHub private vulnerability reporting](https://github.com/mehmetduran932/codex-helper-mcp/security/advisories/new)
and include the affected component, the impact and reproduction steps.

This server starts an AI agent that can read and change files, so sandbox escapes, permission bypasses, path traversal
and secret leaks are the reports we care most about. Current guarantees and known limits: [docs/security.md](docs/security.md).
