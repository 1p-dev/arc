> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Battery reds: the lint and format lanes do not name the file

{reds}, 2026-09-24, fixing the reds of battery run 35935206788 on `ac0af52be`.

## The trap

The battery's `runtime-lint` log ends with `##[error]Invalid type used in template literal expression.` four times and `Found 1138 warnings and 4 errors`, and never names a file: the GitHub annotation format drops the path. The `runtime-boundaries` log's `format:check` step is cut off by the "last 40 lines" tail before oxfmt's file list. Neither log alone says what to fix.

## What found them, in seconds

Run the same tool, scoped to the files changed since the last green battery, from `runtime/`:

```
git diff --name-only --diff-filter=AM <last-green>..HEAD -- runtime | sed 's#^runtime/##' | grep -E '\.(ts|mjs|js|jsonc|json|md)$' | xargs npx oxfmt --check
git diff --name-only --diff-filter=AM <last-green>..HEAD -- runtime | sed 's#^runtime/##' | grep -E '\.(ts|mjs|js)$' | xargs npx oxlint --type-aware
```

The lint covers `runtime/scripts/**/*.mjs` too, not only `src/`: all four errors were in `scripts/models-catalogue/{sign,check}.mjs`, where an untyped JSON parse makes any interpolated value `unknown` or `any` to the linter.

## Also seen

- `lint:paths:comparison-centralised` flags any `x.startsWith(\`${y}/\`)`, including a time zone name (`src/infra/iana-time-zone.ts`). Testing the first segment against a set says the rule directly and is not path-shaped; the inline `// path-comparison-allow:` marker is meant for real traversal guards.
- A file written by `JSON.stringify(…, null, 2)` into `runtime/src` fails `format:check` (oxfmt wants trailing commas in JSONC and packed short arrays). The generated `models.jsonc` did, until `b0311f9af` replaced it with hand-edited per-provider files that are formatted.
- `main` moved twice under the lane (`b0311f9af`, `8c426d353`), deleting the files two of the fixes had edited and bringing six new `no-unnecessary-type-assertion` errors. Check `git log HEAD..origin/main` before pushing a red-fixing branch, not only before starting it.

## Current retrieval

- an internal note
- an internal note
