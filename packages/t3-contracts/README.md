# @t3tools/contracts

A copy of `packages/contracts` from T3 Code, at the tag and commit in `VERSION`. T3 Code doesn't publish this package to npm, so t3modal keeps a copy. The proxy imports its types only, so nothing from `effect` reaches the `t3modal` binary.

Don't edit `src` by hand. To move to a new T3 version, run `packages/t3-contracts/scripts/sync.sh <tag> <commit>`. The commit is optional, and the script stops if the tag points elsewhere. It builds the copy in a stage folder and swaps it in only when the file count matches, so a failed run leaves the old copy. Then set `effect` in `package.json` to the version in T3's `pnpm-workspace.yaml` catalog and run `bun run typecheck`.

`bun run check:contracts`, part of `bun run test`, fails on any value import of `@t3tools/contracts` outside test files. Only `import type` and `export type` pass.

`LICENSE` is T3 Code's MIT license, which covers `src`.
