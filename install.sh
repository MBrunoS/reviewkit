#!/usr/bin/env bash
# Install pr-review for the current user: the `pr-review` command, the review
# skills for Claude Code and Codex, and the two background subagents. Every
# installed file is a symlink into this clone, so `git pull` updates them all.
#
#   ./install.sh               install (or repair) everything
#   ./install.sh --uninstall   remove every symlink that points into this clone
#
# Nothing is written to the repositories you review: the first `pr-review
# context` in a repo adds `.review/` to that repo's .git/info/exclude.
set -euo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin_dir="${PR_REVIEW_BIN_DIR:-$HOME/.local/bin}"
claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
codex_dir="${CODEX_HOME:-$HOME/.codex}"
# Codex discovers user skills in ~/.agents/skills.
agents_skills_dir="${PR_REVIEW_AGENTS_SKILLS_DIR:-$HOME/.agents/skills}"

say() { printf '%s\n' "$*"; }

# link <target> <link path>: create or refresh a symlink, never clobbering a
# real file or a link that points somewhere else.
link() {
  local target="$1" path="$2"
  if [ -L "$path" ]; then
    if [ "$(readlink "$path")" = "$target" ]; then return 0; fi
    case "$(readlink "$path")" in
      "$root"/*) rm "$path" ;;
      *) say "  skip $path: it links elsewhere ($(readlink "$path"))"; return 0 ;;
    esac
  elif [ -e "$path" ]; then
    say "  skip $path: a real file or folder is already there"
    return 0
  fi
  mkdir -p "$(dirname "$path")"
  ln -s "$target" "$path"
  say "  $path"
}

uninstall() {
  local n=0
  for dir in "$bin_dir" "$claude_dir/skills" "$claude_dir/agents" "$codex_dir/agents" "$agents_skills_dir"; do
    [ -d "$dir" ] || continue
    for path in "$dir"/*; do
      if [ -L "$path" ] && case "$(readlink "$path")" in "$root"/*) true ;; *) false ;; esac; then
        rm "$path"; say "  removed $path"; n=$((n + 1))
      fi
    done
  done
  say "removed $n link(s). Workspaces in reviewed repos stay; \`pr-review purge\` before uninstalling removes them."
}

if [ "${1:-}" = "--uninstall" ]; then uninstall; exit 0; fi

for tool in git gh node; do
  command -v "$tool" >/dev/null || { say "pr-review needs $tool on PATH"; exit 1; }
done
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 20 ] || { say "pr-review needs Node 20 or newer (found $(node --version))"; exit 1; }

say "→ dependencies"
if command -v pnpm >/dev/null; then (cd "$root" && pnpm install --silent)
else (cd "$root" && npm install --silent --no-audit --no-fund); fi

say "→ command"
link "$root/bin/pr-review" "$bin_dir/pr-review"

say "→ Claude Code"
for skill in "$root"/skills/*/; do link "${skill%/}" "$claude_dir/skills/$(basename "$skill")"; done
for agent in "$root"/agents/claude/*.md; do link "$agent" "$claude_dir/agents/$(basename "$agent")"; done

if command -v codex >/dev/null || [ -d "$codex_dir" ]; then
  say "→ Codex"
  for skill in "$root"/skills/*/; do link "${skill%/}" "$agents_skills_dir/$(basename "$skill")"; done
  for agent in "$root"/agents/codex/*.toml; do link "$agent" "$codex_dir/agents/$(basename "$agent")"; done
fi

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) say "" ; say "note: $bin_dir is not on your PATH. Add it, or the skills can't run \`pr-review\`." ;;
esac
say ""
say "done. In any repo: /review-pr <N> (Claude) or \$review-pr <N> (Codex)."
say "Optional per repo: .pr-review/config.json and .pr-review/project.md (see examples/)."
