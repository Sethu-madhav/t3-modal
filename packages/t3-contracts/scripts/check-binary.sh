#!/usr/bin/env bash
# Fails when Effect or the contracts' sources reach the t3modal binary (implementation.md §10.1).
# It compiles the binary as `bun run build:service` does, and also bundles the proxy on its own,
# then looks for two signs of them. The first is the module path comments Bun leaves for every
# bundled file. Those exist only in an unminified build, which both builds below are. The second is
# Effect's own "~effect/" type keys, which a minified build keeps too.
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

bun build "$root/apps/service/src/main.ts" --compile --outfile "$out/t3modal" >/dev/null
bun build "$root/apps/service/src/proxy/index.ts" --target=bun --outfile "$out/proxy.js" >/dev/null

found=0
for file in "$out/t3modal" "$out/proxy.js"; do
  if grep -aqE 'node_modules/effect/|t3-contracts/src/|~effect/' "$file"; then
    echo "$(basename "$file") contains Effect or the contracts' sources. Import them with \"import type\" only." >&2
    found=1
  fi
done
exit "$found"
