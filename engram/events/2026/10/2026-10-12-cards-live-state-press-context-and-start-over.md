> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: a press's context reaches the agent, and a deck's Start over lives in the record (lane cards-live-state, 2026-10-12)

The live check on dev-host of 12 October (an internal plan) found the state faults this lane fixed. Lane file: an internal plan. Branch `lane/cards-live-state`.

## What a future agent must know

- **Seam S5 carries `context` now** (the coordinator's ruling). A press is `{ uiId, round, revision, action, values?, context?, idempotencyKey }`. `context` is the pressed control's declared `event.context` as the surface resolved it in its own row: which row's Shortlist was pressed. The acceptor (`runtime/src/ui-cards/accept.ts` `checkContext`, over `spec-fields.ts` `collectActionContexts`) takes only the keys the card declared on that action, each a text, number, boolean or a list of them, a literal key only with the value the card wrote, a function call (`{ call }`) taken as computed like a binding, sized as values are (each text `maxTextChars` characters, the whole `maxDataBytes` bytes: a context may mirror a field, so it is as large as the field); a dismiss and a reopen carry none. The agent reads it as `key: value` lines after the values, and the marker gains `"context"` after `"values"` only when there is one, so every other press's bytes are unchanged. Before this, the agent got `values: {}` and could not tell which product had been shortlisted.
- **The chat sends only declared keys** (`ui/src/components/ui-cards/chat/pressContext.ts`): a component's own `value`, `values` and `skipped` already travel as values, and a key that resolved to a record is left out, so no press that worked before is refused now.
- **Done on one row only**: `UiSurface`'s `pressContext` (the press on its way, else the answer's) lets the binding (`host/binding.tsx` `pressedElsewhere`) give `answered: true` and no `sending` to a control raising the same action whose declared context resolves to other values. Every row's button showing Done after one press was this. An answer row from before this change has no context, and every row shows Done, as it did.
- **A reopen may carry values only as a deck's Start over**: `{ <the deck's marks field>: {} }` (`build.ts` `startOverData`). The acceptor writes them in the reopen's one transition and the rebuild replays them, so the record is the new round's. The answered tag's round x carries nothing and keeps the answer chosen (DECISIONS 27). Before this, the deck cleared its marks only in the tab that pressed, and every reload showed the old result with a live go-again that would resend the old round.
- **A component's reopen names its own value**: `reopen?: (value?: unknown) => void` in the S8 contract; the binding keys it by the component's own `value` binding (`/marks` to `marks`). The transcript row of a reopen with values reads "Started over".
- **A recipe fill drops the person's answer the agent seeded** (`recipes/fill.ts` `withoutAnswers`, also called by the rebuild's kept-details path): a key the card's components write as the person's value (`value`, `selections`, `selected`) where the sample has none (time-slots' `/selection`, a deck's `/marks`, a question's `/pick`) is taken out, and the card starts unpicked. Refused, it cost each such fill a round trip (fault 12); let through unchecked (the lane's first fix), a seed of the wrong kind locked the card, because the acceptor holds every answer to the type of what the data starts with (`accept.ts` `checkValues`). Anything that seeds an answer key can lock a card.
- **A fill refused for a list past its cap** carries `UI_FILL_LIST_HINT`, built on `FILL_LIST_WAY_OUT`, the words every such error's hint ends with. The old result hint said to call again with recipe and data while the errors said to send components; the agent followed one.
- **The flashcards fan on a phone** keeps the counts as a tally after the cards' own dots, the words hidden for the eye only, and drops the deck's name from the bar (it was cut to one letter); under 375 px the tally goes under the place, or the close runs off a 320 px screen. After a mark, focus moves to the next card.

## Verification recipes that worked

- Bite check across the whole lane: `.local/cards-shots/live-state/bite.sh runtime|ui` swaps main's versions of the lane's changed source files (not its tests) into the worktree, runs the lane's tests against them and puts the sources back on exit. 11 runtime and 11 UI tests failed there, every one of the new or changed ones.
- Before shots from the same worktree: `.local/cards-shots/live-state/swap.sh <command>` runs any command (a gallery build, the chunk measure) with main's ui sources swapped in and restores them on exit; `serve.sh <build> <port> [seconds]` stops itself, so nothing needs a kill.
- A "reload" in a runtime test: a second `createUiInstancesStore` over the same `DatabaseSync`, or `ui.cards.get` after `store.markStaleBySession` for the transcript rebuild (`e2e.gateway.test.ts`).

## Gotchas

- Measure a phone bar at 320, as BUILD.md S8 asks, and with the widest numbers it can show (write them into the page in the probe): the 390 shots of round 1 fitted and 320 did not.

- `expect(x).toMatchObject({ data: { marks: {} } })` passes whatever the marks are: an empty object pattern matches any object. Use `toEqual({})` on the field. The first fault 1 test passed on main for this reason.
- A test card id must match `ui_[a-z2-7]{20}`: a 19-character id is refused as a malformed press (`invalid_request`) before any check you meant to test.
- `media.routes.test.ts` does not load in a lane worktree (`Cannot find module '<worktree>/runtime/stream'`) and passes in the main checkout; it is the worktree's linked `node_modules`, not a lane's change.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
