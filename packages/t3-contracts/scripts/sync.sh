#!/usr/bin/env bash
# Copies T3 Code's packages/contracts sources at a tag into packages/t3-contracts.
# Usage: packages/t3-contracts/scripts/sync.sh v0.1.10
# It clones the tag shallowly into a temporary directory and runs nothing from it.
# T3's own tests are left out, since they need T3's test tooling.
set -euo pipefail

tag="${1:?usage: sync.sh <tag>, such as v0.1.10}"
repo="${T3_REPO_URL:-https://github.com/pingdotgg/t3code.git}"
pkg="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repo" "$tmp/t3code"
src="$tmp/t3code/packages/contracts/src"
[ -d "$src" ] || { echo "no packages/contracts/src at $tag" >&2; exit 1; }

if find "$src" -mindepth 1 -type d | grep -q .; then
  echo "packages/contracts/src at $tag has subdirectories, which this script doesn't copy" >&2
  exit 1
fi

rm -rf "$pkg/src"
mkdir "$pkg/src"
find "$src" -maxdepth 1 -type f -name '*.ts' ! -name '*.test.ts' -exec cp {} "$pkg/src/" \;
cp "$tmp/t3code/LICENSE" "$pkg/LICENSE"
commit="$(git -C "$tmp/t3code" rev-parse HEAD)"
printf 'tag %s\ncommit %s\n' "$tag" "$commit" > "$pkg/VERSION"
echo "Copied $(ls "$pkg/src" | wc -l | tr -d ' ') files from T3 Code $tag ($commit)."
echo "Check that effect in packages/t3-contracts/package.json matches T3's catalog, then run: bun run typecheck"
