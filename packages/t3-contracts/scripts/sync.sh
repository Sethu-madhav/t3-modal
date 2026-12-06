#!/usr/bin/env bash
# Copies T3 Code's packages/contracts sources at a tag into packages/t3-contracts.
# Usage: packages/t3-contracts/scripts/sync.sh <tag> [expected-commit]
#   For example: packages/t3-contracts/scripts/sync.sh v0.1.10 7d32075e3757ded707914e2450c3e392a9665765
# It clones the tag shallowly into a temporary directory and runs nothing from it.
# T3's own tests are left out, since they need T3's test tooling.
# It builds the new copy in a stage folder and swaps it in only after every check passes,
# so a failed run leaves the old copy as it was.
set -euo pipefail

tag="${1:?usage: sync.sh <tag> [expected-commit]}"
expected="${2:-}"
repo="${T3_REPO_URL:-https://github.com/pingdotgg/t3code.git}"
pkg="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repo" "$tmp/t3code"
commit="$(git -C "$tmp/t3code" rev-parse HEAD)"
if [ -n "$expected" ] && [ "$commit" != "$expected" ]; then
  echo "tag $tag is at commit $commit, not the expected $expected" >&2
  exit 1
fi

src="$tmp/t3code/packages/contracts/src"
[ -d "$src" ] || { echo "no packages/contracts/src at $tag" >&2; exit 1; }
if find "$src" -mindepth 1 -type d | grep -q .; then
  echo "packages/contracts/src at $tag has subdirectories, which this script doesn't copy" >&2
  exit 1
fi

stage="$tmp/stage"
mkdir -p "$stage/src"
find "$src" -maxdepth 1 -type f -name '*.ts' ! -name '*.test.ts' -exec cp {} "$stage/src/" \;
want="$(find "$src" -maxdepth 1 -type f -name '*.ts' ! -name '*.test.ts' | wc -l | tr -d ' ')"
got="$(find "$stage/src" -type f | wc -l | tr -d ' ')"
if [ "$want" = 0 ] || [ "$got" != "$want" ]; then
  echo "copied $got of $want source files, so the copy stays as it was" >&2
  exit 1
fi
[ -f "$stage/src/index.ts" ] || { echo "no index.ts at $tag, so the copy stays as it was" >&2; exit 1; }
cp "$tmp/t3code/LICENSE" "$stage/LICENSE"
printf 'tag %s\ncommit %s\n' "$tag" "$commit" > "$stage/VERSION"

# Every check passed. Swap the stage into place.
rm -rf "$pkg/src.old"
mv "$pkg/src" "$pkg/src.old" 2>/dev/null || true
mv "$stage/src" "$pkg/src"
rm -rf "$pkg/src.old"
mv "$stage/LICENSE" "$pkg/LICENSE"
mv "$stage/VERSION" "$pkg/VERSION"

echo "Copied $got files from T3 Code $tag, commit $commit."
echo "Check that effect in packages/t3-contracts/package.json matches T3's catalog, then run: bun run typecheck"
