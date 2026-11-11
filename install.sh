#!/usr/bin/env bash
# Install reviewkit for the current user. This script only checks the
# prerequisites and installs the tool's dependencies; the installer itself
# (scripts/install/main.ts) asks what to install.
#
#   ./install.sh               ask, then install (a re-run starts from your last answers)
#   ./install.sh --yes         no questions: your last answers, or the defaults
#   ./install.sh --dry-run     show what would change, change nothing
#   ./install.sh --uninstall   remove manual links and keep shared settings
#
# Nothing is written to the repositories you review: the first review in a
# repo adds `.review/` to that repo's .git/info/exclude.
set -euo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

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
