> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The UI and the wire say recipe (lane cards-ui-rename, 2026-10-08)

Ruling 60's last step, built on `lane/cards-ui-rename`. The lane file an internal plan has the commits, the tests, the live proof and the open items.

## What changed

- `ui.cards.get` and `ui.cards.list` send the stored `CardRecord` as it is: a card shown before recipes carries `recipe: { name }` (the name the migration kept, such as `choice-cards`, `status`, `items`), a card an agent sends carries neither `recipe` nor `template`. `withWireTemplate` is gone from `runtime/src/ui-cards/rpc.ts`.
- The UI's record type has `recipe?: { name }` (`ui/src/components/ui-cards/host/cardRecord.ts`). `chat/frame.ts` frames by `FRAMED_RECIPES` (`choice-cards`, `confirm`, `form`) and `chat/head.ts` lets a card with a recipe head itself.
- The key `ui_show` took a card's name under before recipes is one constant, `RETIRED_CARD_KEY` in `runtime/src/ui-cards/types.ts`, read by the rebuild and by `ui_show`'s refusal (`retiredKeyRefusal`), and used by the guards that keep the word out of the prompt and the skill.
- The card fixtures the UI tests read live in `runtime/src/ui-cards/recipes/fixtures/<recipe>.<variant>.json` (90 files; `choice-cards` became `question`, `hotels` `stays`, `recipe` `cooking`, `items` and `people` `results.<kind>-<variant>`, `events` and `restaurants` `places.<kind>-<variant>`, the item decks `deck.*`). Each is a card shown before recipes as the store keeps it; `input.name` is the name its `recipe` carries. The expander's 27 refusal fixtures were deleted.

## Gotchas

- The rebuild's read of `RETIRED_CARD_KEY` is not a one-release shim. Old transcripts keep those `ui_show` calls, and a stale session's rows are replaced by the rebuild, so without the read a migrated card would fail to build and vanish from the store. Only `template_json` can go a release after the migration.
- `FRAMED_RECIPES` holds the old name `choice-cards` on purpose: it is what the migrated rows carry. A card an agent sends never has a recipe, so its frame comes from its shape.
- One chat (the operator's preferred accommodation card) holds one composed card and no migrated one. Migrated cards on dev-host, by chat: `sqlite3 -readonly ~/.1p/1p.db "SELECT session_key, json_extract(recipe_json,'$.name'), COUNT(*) FROM ui_instances WHERE recipe_json IS NOT NULL GROUP BY 1, 2"` over ssh. In the live-test project, four chats hold framed and bare ones in the loaded window (ids omitted).
- To see a wire change against dev-host's live runtime without a deploy: `context.routeWebSocket(/^wss:\/\/<dev-host>/, ...)` with `connectToServer()`, rewriting the server's frames for the methods you care about (`.local/cards-shots/ui-rename/tools/live.mjs`, `--wire new`), beside the usual route that serves a local `dist`.
- Most frame fixtures draw the same with or without a recipe; a test that proves the UI reads the field needs a card whose shape and recipe disagree.

## Current retrieval

- an internal note
- an internal note
