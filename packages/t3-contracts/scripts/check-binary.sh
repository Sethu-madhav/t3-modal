#!/usr/bin/env bash
# Fails when Effect or the contracts' sources reach the t3modal binary (implementation.md §10.1).
# It compiles the binary as `bun run build:service` does, and also bundles the proxy on its own,
# then looks for the module paths Bun leaves in its output for every bundled file.
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

bun build "$root/apps/service/src/main.ts" --compile --outfile "$out/t3modal" >/dev/null
bun build "$root/apps/service/src/proxy/index.ts" --target=bun --outfile "$out/proxy.js" >/dev/null

found=0
for file in "$out/t3modal" "$out/proxy.js"; do
  if grep -aqE 'node_modules/effect/|t3-contracts/src/' "$file"; then
    echo "$(basename "$file") contains Effect or the contracts' sources. Import them with \"import type\" only." >&2
    found=1
  fi
done
exit "$found"
