#!/usr/bin/env bash
# The installer creates settings too, so a terminal install works without this hook.
# Keep stdout empty: SessionStart reserves it for host context.
set -eu
for tool in node git gh; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'ReviewKit needs %s on PATH.\n' "$tool" >&2; exit 1; }
done
root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node "$root/dist/reviewkit.mjs" settings init

# Claude Code sources this file in later Bash calls. Codex and first use
# scope PATH to each reviewkit call from the skill.
if [[ "${1:-}" != --first-use && -n "${CLAUDE_ENV_FILE:-}" ]]; then
  printf 'export PATH=%q:"$PATH"\n' "$root/bin" >> "$CLAUDE_ENV_FILE"
fi
