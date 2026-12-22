> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# UI cards have a technical page; one ui_show inconsistency found writing it (lane cards-docs, 2026-10-12)

The engineer-facing documentation for UI cards is an internal note, indexed in `docs/technical/README.md`. Read it before working on cards: it covers the canon catalogue, the Cards prompt section and its byte pins, `ui_show` and `ui_update`, recipes and the fill, the skills, the stored record and its states, the rebuild, the press envelope and the acceptor's checks, media and the fetched-picture store, the renderer, the Telegram projection, security, the test suites and a where-to-change-what table. When the code changes, change the page. Lane file: an internal plan.

## What a future agent must know

- **`ui_show` with `recipe`, `data` and `components` together is inconsistent.** `execute` in `runtime/src/agents/tools/ui-show.ts` fills a recipe only when `components === undefined`, so the call shows the agent's own components. The `recipe` parameter's description says components beside a recipe and data are ignored (ruling 71: a recipe named with data wins), and the transcript rebuild treats the call as a fill (`isRecipeFill` in `recipes/fill.ts`, used by `rebuild.ts`): with no `fill` details in the result it fills the recipe again, so a rebuilt card can differ from what was shown, or vanish when the data does not fit the recipe's sample. No test covers it. Open for a ruling and a fix.
- **Docs conventions for `docs/technical/`:** planning and engram files are cited as backticked paths, never linked (`docs/technical/develop/contributing.md`; `node docs/_check.mjs` errors on a link that leaves the docs root). No host names, chat or project ids, or machine paths. Run `node docs/_check.mjs docs/technical` before committing.
- **Generated reference pages drift.** `docs/technical/reference/tools.md` was regenerated at `896947a55` (it lacked both card tools) with two hand edits the generator would undo: `ui_show`'s purpose (the generator cannot read a description joined from constants) and "Seven" (the generator hard-codes "Five"). `reference/rpc-methods.md` still lacks `ui.cards.get` and `ui.cards.list`.

## Current retrieval

- an internal note
