> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-10-07: cards-templates lane, the first three card template expanders

Lane `cards-templates` of the UI cards build (an internal plan), branch `lane/cards-templates`, commits `94c7efee1` and `80564b22f`. Full status with file:line references in an internal plan

## What exists now

`runtime/src/ui-cards/templates/index.ts` is the expander: `expandTemplate(name, data, ctx)`, `listTemplates()`, `getTemplateSchema(name)`. Built-in templates are JSON assets under `runtime/assets/ui-templates/<name>.json` (`confirm`, `choice-cards`, `user-prompt`), each with a draft 2020-12 JSON Schema for its data, top-level `defaults`, the A2UI spec with `{ path }` bindings, `finalActions` and `wait`. The loader finds the directory through the canon's `resolvePlayerOneBundledContentDir("ui-templates")` and refuses a malformed file by name. A fixture corpus of 22 `<template>.<case>.json` files with `input` and `expected` sits in `runtime/src/ui-cards/templates/fixtures/`; refresh it with `PLAYER_ONE_UPDATE_UI_FIXTURES=1 pnpm test -- src/ui-cards/templates/fixtures.test.ts` and read the diff.

## Things a future agent must know

- The limits are injected. `ExpandContext` is `{ limits }` and the expander never imports `runtime/src/canon/a2ui-chat-catalogue.mjs`, so the canon stays the one owner of `LIMITS` and this module loads in a worktree where the catalogue has not merged. The doors lane passes the canon's `LIMITS` through `createUiTools`. The tests use `templates/testing/s1-limits.ts`, a pinned copy of seam S1's numbers that becomes a re-export of the canon module once it lands.
- `templates/testing/card-structure.ts` is a stand-in for `validateCardStructure`, used only by the lane's tests. Delete it when the canon validator merges and run every fixture through the real one. Its `ID_PATTERN` and `ACTION_NAME_PATTERN` are guesses.
- The component prop vocabulary (Text.usageHint, Row.distribution, TextField.textFieldType, Button label shorthand with `action.event.name`, ChoiceCards options and value bound with `choose: true`, ChoicePicker.multiple, `required: true` as a prop) was chosen where DESIGN section 2 is silent. Each name is one line in an expander or an asset; the canon's `COMPONENTS` table is the authority.
- Two tightenings over today's `user_prompt`: field ids must be unique, and a secret field's id must be a slug (`VAULT_NAME_PATTERN`) because it names the vault capture at `/__vault/<id>`. Form field labels are capped as text (`maxTextChars`), not at 80 characters, by coordinator ruling after the merge; buttons, chips and option titles keep the label cap. The expander emits the flat v0.9.1 wire shape `{ id, component: "Text", ...props }` since the spike ruling of 2026-10-07.
- ajv for draft 2020-12 is `import Ajv2020Pkg from "ajv/dist/2020.js"` with the same default-or-`.default` unwrap `gateway/protocol/index.ts` uses for the main entry; `verbose: true` is what puts `parentSchema` on an error, which the nearest-known-key hint needs. The nearest-name helper is a small copy over `utils/bounded-levenshtein.ts`, not `agents/tools/tool-arguments.ts`'s, because that module imports `@earendil-works/pi-ai` and the import-graph budget would pay for it.
- The repo's secret-scan commit hook blocks email-shaped strings in test fixtures: a made-up gmail address and an address at the reserved example.test domain were refused as PII, while an address at example.com passed (that domain is allow-listed). Use `address` or a name in example data rather than an email.
- oxlint rules met here: `unicorn/no-array-sort` (use `toSorted`, ES2023 is the target) and `typescript/no-base-to-string` (type an ajv `params` field before interpolating it). Run `npx oxlint --type-aware src/ui-cards` under the test-runner lock; the whole-tree `pnpm lint` is not needed for a scoped change.
- The mutation audit recipe that worked: a shell script that `sed`s one line, runs `pnpm test -- src/ui-cards/templates`, prints the FAIL lines, and `git checkout -- <file>` restores, three times in one lock run. It showed a corpus case that could not tell two auto-submit rules apart; one rule per case now.
- The whole `runtime/assets` tree reaches the image (root `Dockerfile`, `COPY --from=runtime-assets /app/assets ./assets`) and the npm package (`files` lists `assets/`), so a new assets directory needs no registration.

## Current retrieval

- an internal note
- an internal note
