#!/bin/sh
# Check local prerequisites. SessionStart stdout is reserved for host context.
for tool in node git gh; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'ReviewKit needs %s on PATH.\n' "$tool" >&2; exit 0; }
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1 ||
  { printf 'ReviewKit needs Node 22.13 or newer.\n' >&2; exit 0; }
