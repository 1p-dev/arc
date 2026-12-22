---
created: 2026-04-10
updated: 2026-04-10
---

# @flowdown Vite + tsconfig alias

## Decision

The UI imports shared Flowdown lib code via a `@flowdown/*` Vite + tsconfig path alias. The alias points at `../flowdown/lib` but the tsconfig `include` list is deliberately narrow -- only the files the UI actually needs are exposed to the typechecker.

## Motivation

The shared lib at `flowdown/lib/` is used by three consumers:

1. The CLI linter (`flowdown/lint.ts`)
2. The plugin integration (`plugin/src/tools/flowdown-lint.ts`)
3. The UI visualiser (via the new alias)

The UI only needs four of the lib files:

- `types.ts`
- `parser.ts`
- `parseBlocks.ts` (new, block parser + `buildFlowView`)
- `diffFlow.ts` (new, AST diff for change animation)

It does not need pass1/pass2/rules/format/graph -- those are linter-only.

## The trap

First attempt added `../flowdown/lib` as a single entry to `tsconfig.app.json` `include`. That pulled in every file in the directory, which exposed a pre-existing `pass2.ts(122)` error where `parseInt()` was being assigned to a `string | null` field. That error was fine for the linter build but broke the UI strict typecheck.

## The fix

Narrow the `include` list to exactly the four files the UI imports. `pass1/pass2/rules/format/graph` remain in the filesystem, get bundled and used by the linter's own build, but never enter the UI's typecheck graph. This isolates the UI from linter-side typing issues without needing to fix unrelated code.

## Vite config

`ui/vite.config.ts` gets a matching alias entry so resolution works at build time. The shared lib uses `.js` import suffixes (ESM-ready, resolves to `.ts` under `moduleResolution: "bundler"`). Kept this convention in the new `parseBlocks.ts` and `diffFlow.ts` for consistency.

## Pattern notes

- **Alias + narrow include** is the pattern when sharing code across workspaces with different strictness budgets.
- Keep the pure, side-effect-free files in the shared lib; keep the impure / environment-specific ones behind the consumer wall.
- When adding new shared files, add them to the include list explicitly. A broad glob will eventually import something that does not typecheck in the consumer.

## Related

- [Flowdown visualiser right-panel](flowdown-visualiser-right-panel.md)
- [Flowdown project](../projects/flowdown.md)
