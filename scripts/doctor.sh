#!/usr/bin/env bash
# Diagnoses the installation. Exits non-zero if a required check fails.
#   ./scripts/doctor.sh [--name codex-agent]
set -uo pipefail

NAME="codex-agent"
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    -h|--help) sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/dist/index.js"
FAIL=0
ok()   { printf '  [ok]   %s\n' "$1"; }
warn() { printf '  [warn] %s\n' "$1"; }
bad()  { printf '  [FAIL] %s\n' "$1"; FAIL=1; }

echo "codex-helper-mcp doctor"

if command -v node >/dev/null 2>&1; then
  if node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'; then
    ok "Node $(node -v)"
  else bad "Node $(node -v) is too old (need >= 22.13)"; fi
else bad "node not found"; fi

if command -v git >/dev/null 2>&1; then
  if git --version | sed -E 's/[^0-9]*([0-9]+)\.([0-9]+).*/\1 \2/' | awk '{exit ($1>2||($1==2&&$2>=38))?0:1}'; then
    ok "$(git --version)"
  else bad "$(git --version) is too old (need >= 2.38 for merge-tree --write-tree)"; fi
else bad "git not found"; fi

if [ -f "$ENTRY" ]; then ok "build present ($ENTRY)"; else bad "dist/index.js missing - run: npm run build"; fi

CODEX_CMD=()
if [ -f "$ROOT/node_modules/@openai/codex/bin/codex.js" ]; then
  CODEX_CMD=(node "$ROOT/node_modules/@openai/codex/bin/codex.js"); ok "bundled Codex CLI found"
elif command -v codex >/dev/null 2>&1; then
  CODEX_CMD=(codex); ok "Codex CLI on PATH"
else bad "Codex CLI not found (npm install, or install @openai/codex)"; fi

if [ ${#CODEX_CMD[@]} -gt 0 ]; then
  ok "$("${CODEX_CMD[@]}" --version 2>&1 | head -1)"
  LOGIN="$("${CODEX_CMD[@]}" login status 2>&1 | head -1)"
  case "$LOGIN" in
    *"Not logged in"*|"") warn "Codex is not logged in - run: codex login (ChatGPT account)" ;;
    *) ok "Codex login: $(printf '%s' "$LOGIN" | sed -E 's/[A-Za-z0-9_-]{24,}/[redacted]/g')" ;;
  esac
fi

if command -v claude >/dev/null 2>&1; then
  ok "Claude Code CLI $(claude --version 2>&1 | head -1)"
  if claude mcp get "$NAME" >/dev/null 2>&1; then ok "MCP server '$NAME' is registered"
  else warn "MCP server '$NAME' is not registered - run ./scripts/install.sh"; fi
else warn "Claude Code CLI not found (only needed for registration)"; fi

if [ -f "$ENTRY" ] && command -v node >/dev/null 2>&1; then
  TMP="$(mktemp -d)"
  RESULT="$(CODEX_HELPER_DATA_DIR="$TMP" LOG_LEVEL=silent node --no-warnings -e '
    const { spawn } = require("node:child_process");
    const p = spawn(process.execPath, [process.argv[1]], { stdio: ["pipe", "pipe", "ignore"] });
    let buf = "", n = 0, tools = -1;
    const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
    const timer = setTimeout(() => { console.log("timeout"); p.kill(); process.exit(1); }, 20000);
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.id === 1) { send({ jsonrpc: "2.0", method: "notifications/initialized" }); send({ jsonrpc: "2.0", id: 2, method: "tools/list" }); }
        if (m.id === 2) { tools = m.result.tools.length; clearTimeout(timer); console.log("tools=" + tools); p.kill(); }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "doctor", version: "1" } } });
  ' "$ENTRY" 2>&1)"
  rm -rf -- "$TMP"
  case "$RESULT" in
    tools=*) ok "server starts and lists ${RESULT#tools=} tools over stdio" ;;
    *) bad "server did not complete an MCP handshake: $RESULT" ;;
  esac
fi

if [ "$FAIL" -eq 0 ]; then echo "All required checks passed."; else echo "Some checks failed."; fi
exit "$FAIL"
