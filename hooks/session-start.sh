#!/bin/sh
# Quiet on success. No context injection, installs, or network calls beyond gh auth status.
for tool in node git gh; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'ReviewKit needs %s on PATH.\n' "$tool"; exit 0; }
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1 ||
  { printf 'ReviewKit needs Node 22.13 or newer.\n'; exit 0; }
gh auth status >/dev/null 2>&1 || { printf 'ReviewKit needs GitHub CLI authentication: run gh auth login.\n'; exit 0; }
