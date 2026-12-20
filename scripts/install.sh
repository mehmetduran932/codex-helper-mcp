#!/usr/bin/env bash
# Installs codex-helper-mcp and registers it with Claude Code.
#   ./scripts/install.sh [--scope user|local|project] [--name codex-agent] [--skip-build]
#                        [--env KEY=VALUE]... [--force] [--dry-run]
set -euo pipefail

SCOPE="user"
NAME="codex-agent"
SKIP_BUILD=0
FORCE=0
DRY_RUN=0
ENV_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --scope) SCOPE="${2:?--scope needs a value}"; shift 2 ;;
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    --env) ENV_ARGS+=("--env" "${2:?--env needs KEY=VALUE}"); shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

case "$SCOPE" in user|local|project) ;; *) echo "--scope must be user, local or project" >&2; exit 2 ;; esac
case "$NAME" in *[!A-Za-z0-9_-]*|"") echo "--name may only contain letters, digits, - and _" >&2; exit 2 ;; esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/dist/index.js"

run() {
  if [ "$DRY_RUN" -eq 1 ]; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}

need() { command -v "$1" >/dev/null 2>&1 || { echo "Missing required tool: $1 ($2)" >&2; exit 1; }; }

need node "install Node.js 22.13 or newer"
need npm "it ships with Node.js"
need git "install Git 2.38 or newer"

NODE_OK="$(node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.stdout.write(a>22||(a===22&&b>=13)?"yes":"no")')"
if [ "$NODE_OK" != "yes" ]; then echo "Node $(node -v) is too old; need >= 22.13." >&2; exit 1; fi

GIT_OK="$(git --version | sed -E 's/[^0-9]*([0-9]+)\.([0-9]+).*/\1 \2/' | awk '{print ($1>2||($1==2&&$2>=38))?"yes":"no"}')"
if [ "$GIT_OK" != "yes" ]; then echo "$(git --version) is too old; need >= 2.38 (merge-tree --write-tree)." >&2; exit 1; fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "==> Installing dependencies and building"
  (cd "$ROOT" && run npm install --no-audit --no-fund && run npm run build)
fi

if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$ENTRY" ]; then
  echo "Build output not found at $ENTRY. Run without --skip-build." >&2
  exit 1
fi

if ! command -v claude >/dev/null 2>&1; then
  cat >&2 <<MSG
Claude Code CLI ('claude') was not found, so nothing was registered.
Once it is installed, run:
  claude mcp add --transport stdio --scope $SCOPE $NAME -- node "$ENTRY"
MSG
  exit 1
fi

if claude mcp get "$NAME" >/dev/null 2>&1; then
  if [ "$FORCE" -eq 1 ]; then
    echo "==> Replacing existing '$NAME' registration"
    run claude mcp remove "$NAME" --scope "$SCOPE" || true
  else
    echo "An MCP server named '$NAME' already exists. Re-run with --force to replace it (or pick --name)." >&2
    exit 1
  fi
fi

echo "==> Registering '$NAME' (scope: $SCOPE)"
# Claude's options must come before the name; '--' separates the server command.
# --env swallows the next token as another KEY=VALUE, so --transport must sit between it and the name.
run claude mcp add --scope "$SCOPE" ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} --transport stdio "$NAME" -- node "$ENTRY"

cat <<MSG

Done. Next steps:
  1. Log in to Codex once with your ChatGPT account:  codex login
  2. Check everything:                                 ./scripts/doctor.sh
  3. In Claude Code, run /mcp and look for '$NAME'.
MSG
