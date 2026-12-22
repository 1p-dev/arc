> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Card runtime fixes: the change of mind, answers kept in the data model, ui.cards.changed (lane cards-runtime-fixes, 2026-10-08)

Three runtime faults from the first live card run on dev-host (an internal plan, faults 2, 3 and 6), plus three items the coordinator added: a rebuild that dropped a pending answer's lock (found by the vault-field lane), the card tools missing before boot (found by the registry lane), and the backup census. Branch `lane/cards-runtime-fixes`; the lane file an internal plan carries every `file:line`, the commands and the shapes the UI lane needs.

## How a card moves now

- `ui_show` stores it open at round 1, revision 1. A final press takes the lock (`open -> pending`) at the door; the append watcher answers it (`pending -> answered`) from the row carrying the press key and, on the same move, writes the values of that row's own marker into the data model at their bound paths (`ui-cards/build.ts` `answerData`). The rebuild reads the same marker the same way, so the stored card and a rebuilt one agree byte for byte.
- The operator's x is the reserved action `reopen` (the canon's `REOPEN_ACTION`, in `RESERVED_ACTIONS`), sent like any press through the `agent` door or the `chat.send` steer, bound to the answered card's round and revision, with no values. The door moves the card `answered -> open` at round + 1 and revision + 1, keeps the data model (the old answer stays chosen), and the turn carries the server-composed note `<title>: reopen` plus a marker with action `reopen` and the withdrawn answer's numbers. The renderer draws it as "Changed the answer". The next answer is a press at the new numbers. Refused with `not_answered` when the card has no answer to change. A dropped turn puts the answer back as it was.
- The agent's `ui_update { reset }` reaches the same numbers through the same helper (`reopenedNumbers`).
- Every move the store's `transition` makes is published as `ui.cards.changed { uiId, sessionKey, state, round, revision }` to the connections subscribed to that chat's messages (READ-guarded, in the hello frame). Not on `create` and not on a rebuild.

## Gotchas for the next agent

- A press accepted at a door is in flight until its row lands. A final answer shows it as `pending`; a dismiss and a reopen move the card at once and mark `pending_since`, which the watcher clears when their row lands. `store.replaceSession` keeps a row with a press in flight while the rebuilt record still shows the card as it was before that press, and lets the transcript win once the press landed, after `PENDING_PRESS_TTL_MS`, or when the history moved under it. Any new door move that is applied before its row lands needs the same mark, or a rebuild in between undoes it.
- The store keeps one press key per card, so it cannot say which older rows were presses. The model-context neutraliser now keeps the one marker a user row's persisted `uiResponse` stamp names (only the runtime writes that stamp) and escapes any other. Without that, every earlier answer of a reopened or rebuilt card read as forged.
- The reopen is a real agent turn, on purpose: a mid-run agent hears through the steer that the answer it is acting on is withdrawn, and the note keeps its place in the session's ordered input. A row appended outside that path could land after a steered re-answer and break the rebuild's order. Neither the `ui-cards` skill nor the nano prompt says yet what `reopen` means.
- The vault's ticket store watches the card store's `transition`, so the reopen and its release discard staged captures without a call of their own.
- The core registrar names a tool by probing its factory with a stub context, and the platform inventory reads names statically: a registration must call an imported `create*` factory that returns a named tool even before boot. `ui_show` and `ui_update` now do (`createUiShowTool(ctx, uiCardsTools)`), refusing as `ui_unavailable` until the install.
- `backup/census.test.ts` only saw tables player-one-db's own schema creates; tables a boot migration makes were invisible, which is how `ui_instances` and the five registry tables went uncensused. The test now runs the schema migrations first. Saved templates travel; built-ins do not (each build seeds them under its own ids, and a restore's `INSERT OR REPLACE` would displace the target's). A restore inserts row dumps in census order, one transaction per table, with foreign keys on: list parents first.
- Open for the registry lane: a restored template's `use_for` is not in the search index (the insert trigger reads a version the restore inserts after the item).

## Verification recipe

Mutation runs that put the old behaviour back are what proved these pins; each failed only its own: the watcher without the data write, the rebuild without reopen, the neutraliser without the stamp, the acceptor without the reserved reopen, the store without its change hook, the old `replaceSession`, the null-before-boot factories (`expected 172 to be 170` in `core-tools-install.second-graph.test.ts`, the inventory's load error), the census without its six lines. The closing battery is in the lane file (64 runtime files, 1270 tests; the platform inventory, 5). Not verified live on dev-host or in a browser.

## Current retrieval

- an internal note
- an internal note
