> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Typed prices, pictures filled from the chat's own pages, several pictures per item, components first (lane cards-enrich, 2026-10-08)

Lane file: an internal plan (commits, the money grammar, the bound, tests, what is left). Rulings: DECISIONS 52, 53 and 55.

## What a future agent must know

- **A price field takes a number or a money string; words are refused with a hint to leave the field out.** The grammar is `MONEY_PATTERN` in `runtime/src/ui-cards/templates/catalogue/data.ts`: a currency mark (`\p{Sc}` with up to three capitals before it, a standalone three-capital code, or kr, zł, Kč, Ft, lei, Rp, RM, Rs) next to digits, either order, with the agent's own words allowed around it. A JSON Schema `pattern` is unanchored, which is what makes "holds an amount" the rule; ajv compiles with the `u` flag, which `\p{...}` and the lookbehind need. Ratings stay numbers. Prices are optional except where a card books (hotels and flights with `choose`): `neededToBook` refuses there with the route to `choose: false`.
- **A refusal's hint is now the field's description.** `templates/schema.ts` folds an `anyOf` into one error at the field (`is not a value this field takes`, hint = description), keeps the deeper error when an object form failed inside, gives a described `pattern` the same message instead of the regex, and adds the description as the hint of type and range errors. So a field's description is both its guide line and its refusal hint: write it as an instruction. Gotcha: ajv's `schemaPath` is the same for every item of a list, so a fold must match a form to its `anyOf` by `instancePath` too; matching by schema path alone let three bad stays through beside a fourth.
- **Pictures come from the session's own transcript, never a cache or the network.** `runtime/src/ui-cards/pictures.ts`: `readSessionPictures` walks the active branch from the leaf with `readTranscriptTailBranch` (120 entries, retried at 40), through at most 40 tool results, newest first; `web_fetch` `preview` by final or requested URL, then `web_search` `thumbnail`, then `logo`; same page = same origin and path, ignoring the query, the fragment and a trailing slash. Only fields the template's schema declares are filled (`findPictureSlots` walks data beside schema; the registry's `schema(name, projectId, version, { builtinOnly })` resolves it like the expander). `template.args` stays the agent's own data; what was filled is `template.filled` and the tool result's `details.filled`, which the rebuild replays (`picturesFromFills`). web_fetch's own `FETCH_CACHE` is process-wide: reading it would hand one chat another chat's pages.
- **A picture strip must be in the spec to be safe.** `checkCardMedia` and the reader's `resolveCardMedia` are spec-driven (`collectMediaSlots` walks the components and their bound lists), so a data field the spec does not bind is neither checked nor resolved. The `images` strip is therefore drawn by the template (`<prefix>-images` over the entry's `images: [{ image, alt }]`), not left for the UI to read from data. The canon's choice card has no list field, so an option takes the strip's first picture instead.
- **Pi persists a tool result synchronously at `message_end`**, with its `details`, before the next assistant message, so a later tool call in the same run can read an earlier result from the transcript file. Results of tool calls made in the same assistant message as `ui_show` may not be there yet.
- **The prompt now leads with components** ("invent a nice UI for the person to see it", the operator's phrase that got the best card); templates are for quick, simple asks. The section is 650 bytes; the sandboxed agent's lines are unchanged.
- **The fluency harness has a hotels task in the operator's words**, so the evals measure the stance.

## Gotchas met

- The Edit tool turns a typed backslash-u escape for an invisible space (no-break, narrow no-break) into the character itself, also inside `String.raw`; check source with `grep -nP '[^\x00-\x7F]'` and write regex escapes from a script that emits the backslash.
- `json.dump` of `scripts/probes/ui-cards-fluency/tasks/cards.json` rewraps its compact arrays; insert a task as text.
- The secret scan refuses an email address in a test (even a `mailto:` sample); use another scheme or a `pii-ok` marker.
- A test that looked for `"confirm"` as the sign that the template list was rendered broke once the prompt's own line named a confirm; it now looks for `choice-cards`.
- Rebasing onto a main that rewrote the templates: resolve the source by hand, take main's assets and fixtures, regenerate with `PLAYER_ONE_UPDATE_UI_FIXTURES=1` on `catalogue.test.ts`, then run the template suites; a pin on a component id the other lane renamed passes vacuously, so check ids exist with a positive control.

## Commands

- Regenerate assets and fixtures: from `runtime/`, `PLAYER_ONE_UPDATE_UI_FIXTURES=1 ./node_modules/.bin/vitest run --maxWorkers=1 src/ui-cards/templates/catalogue/catalogue.test.ts` (alone; other suites read what it writes).
- The skill: `pnpm ui-cards:skill:gen`, then `pnpm ui-cards:skill:check`.
- The harness: `platform-tests/node_modules/.bin/vitest run --root scripts/probes/ui-cards-fluency --maxWorkers=1 --minWorkers=1 --testTimeout=60000` from the repo root.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
- an internal note
