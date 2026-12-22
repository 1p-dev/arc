> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# ui_show: a recipe named with data wins in execute, the rebuild and the record (lane cards-show-fill, 2026-10-13)

Closes the inconsistency the docs lane recorded in `engram/inbox/2026-10-12-cards-docs-technical-page.md`. Lane file: an internal plan, section "Lane cards-show-fill".

## What a future agent must know

- **One test decides a fill: `isRecipeFill` (`runtime/src/ui-cards/recipes/fill.ts`), `recipe` is a string and `data` is present.** `ui_show`'s `execute` (`runtime/src/agents/tools/ui-show.ts`), the transcript rebuild (`rebuild.ts`) and the fluency harness (`scripts/probes/ui-cards-fluency/runtime.mjs`) all branch on it. With `components` beside the recipe and data, the components are ignored (ruling 71): the recipe is drawn and stored `recipe: { name, filled: true }`, and the result carries `hint: UI_FILL_COMPONENTS_IGNORED_HINT` ("Your components were ignored: recipe with data draws the recipe. For your own layout, send components without recipe."). A refused fill with components beside it leads its hint with the same sentence. Before 2026-10-13 `execute` filled only when `components === undefined`, so the card shown and the card a rebuild drew could differ.
- **The other call shapes:** `{ recipe }` without data or components returns the recipe and stores nothing; `{ title, components }` without recipe is the agent's own card; `{ recipe, components }` without data is the adapt path (the coordinator, 2026-10-13: the agent fetched the recipe and sends its components back changed): the components are drawn with the recipe dropped, pinned by "the adapt path" in `recipe-wins.wiring.test.ts`.
- **A retired recipe's name with data is a fill too**, so `{ recipe: "fanned-cards", components, data }` is refused (retired) with the ignored-components sentence first; a composed deck goes without `recipe`.
- **Tests:** `runtime/src/ui-cards/recipe-wins.wiring.test.ts` drives the real `ui_show`, canon, schemas, store and rebuild. Three of its seven tests fail on the old `execute`.
- **The `ui-cards` skill teaches the same:** its "The tools" section (`runtime/scripts/ui-cards-skill.prose.md.tmpl` line 18, generated into `runtime/assets/skills/ui-cards/SKILL.md` by `pnpm ui-cards:skill:gen`) says a recipe with data shows the recipe whatever else is sent, and a card of your own is `title` and `components` without `recipe`.

## Documentation generators (an internal plan)

- `generate-tools.py` now reads a description chosen by a condition (`description: ctx.sandboxed ? A : B`) from its last branch and says on the page which condition it depends on, and it counts the registry-only tools in words ("Seven native tools ...") rather than hard-coding "Five". A regeneration at `14956fb13` equals the hand-edited `docs/technical/reference/tools.md` apart from the commit stamp and that note.
- `generate-rpc-methods.py` refuses to write against current code: it finds no registration site for the 29 `a2a.*` methods, `permission.request.list` and `resolve`, or `session.participants.get`, has `chat.redactCredentials` extra in its derived advertised set, leaves the six `phoneLine.*` methods unclassified, and parses two comment fragments as scope entries. It also writes to `.local/docs/player-one/technical/reference/rpc-methods.md`, not `docs/` (so does `generate-environment.py`), against its own docstring. Until it is brought up to date, rows go into `docs/technical/reference/rpc-methods.md` by hand in its format; `ui.cards.get` and `ui.cards.list` were added that way. To see what it would render without writing anything, import it and call `collect(root)` and `render(data, commit)`.
- The fluency harness smoke is 15 cells (five sets: brief, player-one-sheet, player-one-sheet-rules, recipe, quiz; one task each on three models); the full matrix is 240.

## Current retrieval

- an internal note
- an internal note
