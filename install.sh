#!/usr/bin/env bash
# Install or update reviewkit for the current user.
#
#   curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
#
# Run that way (or from anywhere outside a reviewkit checkout), it fetches
# reviewkit into ~/.reviewkit ($REVIEWKIT_HOME), checks out the newest release
# tag and runs that copy's install.sh. Running the same line again updates to
# the newest release; your settings and answers are kept. REVIEWKIT_REF pins a
# tag or branch instead.
#
# Run from a checkout, it checks the prerequisites, installs the tool's
# dependencies and starts the installer (scripts/install/main.ts), which asks
# what to install:
#
#   ./install.sh               ask, then install (a re-run starts from your last answers)
#   ./install.sh --yes         no questions: your last answers, or the defaults
#   ./install.sh --dry-run     show what would change, change nothing
#   ./install.sh --uninstall   remove manual links and keep shared settings
#   ./install.sh --update      move this checkout to the newest release first (`reviewkit update`)
#
# Nothing is written to the repositories you review: the first review in a
# repo adds `.review/` to that repo's .git/info/exclude.
#
# Everything runs from main, called on the last line, so a download cut short
# runs nothing.
set -euo pipefail

REVIEWKIT_REPO="${REVIEWKIT_REPO:-https://github.com/MBrunoS/reviewkit.git}"

# Fetch or update the checkout in $REVIEWKIT_HOME, move it to the newest
# release (or $REVIEWKIT_REF), and run its install.sh.
bootstrap() {
  local home="${REVIEWKIT_HOME:-$HOME/.reviewkit}"
  command -v git >/dev/null || { echo "reviewkit needs git on PATH"; exit 1; }

  local from=""
  if [ -d "$home/.git" ]; then
    from="$(git -C "$home" describe --tags --always 2>/dev/null || true)"
    echo "→ updating reviewkit in $home"
    git -C "$home" fetch --quiet --tags --force origin
  elif [ -e "$home" ] && [ -n "$(ls -A "$home" 2>/dev/null)" ]; then
    echo "$home exists and isn't a reviewkit checkout; move it or set REVIEWKIT_HOME"
    exit 1
  else
    echo "→ fetching reviewkit into $home"
    git clone --quiet "$REVIEWKIT_REPO" "$home"
  fi

  local ref="${REVIEWKIT_REF:-}"
  if [ -z "$ref" ]; then
    ref="$(git -C "$home" tag --list 'v*' --sort=-v:refname | head -n 1)"
  fi
  if [ -n "$ref" ]; then
    git -C "$home" -c advice.detachedHead=false checkout --quiet "$ref"
  else
    # No release yet: follow the default branch.
    local branch
    branch="$(git -C "$home" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)"
    git -C "$home" checkout --quiet --detach "$branch"
  fi
  local to
  to="$(git -C "$home" describe --tags --always 2>/dev/null || true)"
  if [ -n "$from" ] && [ "$from" != "$to" ]; then echo "→ reviewkit $from → $to"
  elif [ -n "$from" ]; then echo "→ reviewkit $to is the newest release"
  else echo "→ reviewkit $to"; fi

  # Piped into bash, stdin is this script: the installer's questions read the
  # terminal instead, and without one it takes your last answers.
  if [ -t 0 ]; then
    exec bash "$home/install.sh" "$@"
  elif ( : </dev/tty ) 2>/dev/null; then
    exec bash "$home/install.sh" "$@" </dev/tty
  else
    exec bash "$home/install.sh" --yes "$@"
  fi
}

# Check the prerequisites, install dependencies and start the installer.
install_from() {
  local root="$1"
  shift
  for tool in git gh node; do
    command -v "$tool" >/dev/null || { echo "reviewkit needs $tool on PATH"; exit 1; }
  done
  # node:sqlite, which holds the review runs, needs no flag from Node 22.13.
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' ||
    { echo "reviewkit needs Node 22.13 or newer (found $(node --version))"; exit 1; }

  if [ "${1:-}" != "--uninstall" ] || [ ! -x "$root/node_modules/.bin/tsx" ]; then
    echo "→ installing reviewkit's dependencies"
    if command -v pnpm >/dev/null; then (cd "$root" && pnpm install --silent --frozen-lockfile)
    else (cd "$root" && npm install --silent --no-audit --no-fund); fi
  fi

  exec "$root/node_modules/.bin/tsx" "$root/scripts/install/main.ts" "$@"
}

main() {
  local src="${BASH_SOURCE[0]:-}"
  local root=""
  if [ -n "$src" ] && [ -f "$src" ]; then
    root="$(cd -P "$(dirname "$src")" && pwd)"
  fi
  if [ "${1:-}" = "--update" ] && [ -n "$root" ]; then
    # `reviewkit update`: move this checkout to the newest release, then install it.
    shift
    REVIEWKIT_HOME="$root" bootstrap "$@"
  elif [ -n "$root" ] && [ -f "$root/scripts/install/main.ts" ]; then
    install_from "$root" "$@"
  else
    bootstrap "$@"
  fi
}

main "$@"
