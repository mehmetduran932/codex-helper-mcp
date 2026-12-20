#!/usr/bin/env bash
# Removes the Claude Code registration. Local data is only deleted with --purge-data --yes.
#   ./scripts/uninstall.sh [--scope user|local|project] [--name codex-agent] [--purge-data --yes]
set -euo pipefail

SCOPE="user"
NAME="codex-agent"
PURGE=0
YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --scope) SCOPE="${2:?--scope needs a value}"; shift 2 ;;
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    --purge-data) PURGE=1; shift ;;
    --yes) YES=1; shift ;;
    -h|--help) sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if command -v claude >/dev/null 2>&1; then
  if claude mcp get "$NAME" >/dev/null 2>&1; then
    claude mcp remove "$NAME" --scope "$SCOPE"
  else
    echo "No MCP server named '$NAME' is registered."
  fi
else
  echo "Claude Code CLI not found; nothing to unregister."
fi

DATA_DIR="${CODEX_HELPER_DATA_DIR:-$HOME/.codex-helper-mcp}"
if [ "$PURGE" -eq 1 ]; then
  if [ "$YES" -ne 1 ]; then
    echo "Refusing to delete $DATA_DIR without --yes (it holds task history and worktrees)." >&2
    exit 1
  fi
  case "$DATA_DIR" in
    ""|"/"|"$HOME") echo "Refusing to delete unsafe data dir: '$DATA_DIR'" >&2; exit 1 ;;
  esac
  if [ -d "$DATA_DIR" ]; then
    # Only remove a directory that this tool created.
    if [ -f "$DATA_DIR/helper.db" ] || [ -d "$DATA_DIR/worktrees" ] || [ -d "$DATA_DIR/logs" ]; then
      rm -rf -- "$DATA_DIR"
      echo "Deleted $DATA_DIR"
    else
      echo "$DATA_DIR does not look like a codex-helper-mcp data directory; leaving it alone." >&2
      exit 1
    fi
  fi
else
  echo "Data kept in $DATA_DIR (use --purge-data --yes to delete it)."
fi
