> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# cards-ui-live: an open page follows the card, the change of mind in place, the reload, and the demo's answer bubble (2026-10-08)

Lane `cards-ui-live` of the UI cards build (an internal plan, status section of 2026-10-08), on `lane/cards-ui-live` from `sdui-stage1` at `7291b147b`, UI only (`ui/src/components/ui-cards/`). Commits `1a5e860d9`, `6a88ddd30`, `39c62bf09`, `992a69e51`, `f2c3968e5`, `12f0b2212`, `e7d5c4d9d`, `999ebaa1d`, `9439e054e`, `f27f5a288`. It wires the UI side of the runtime-fixes lane (`ui.cards.changed`, the reopen path, answers written into `card.data`) and closes live faults 2, 3 and 6 and divergence 2 from an internal plan

## How a card on an open page stays current now

- The runtime's `ui.cards.changed { uiId, sessionKey, state, round, revision }` is the only thing that moves a drawn card. `ui/src/components/ui-cards/chat/cardRecords.ts` keeps one record per `uiId` for the page and one gateway listener per page (`watchCardChanges`, reference-counted by the mounts). A move whose numbers differ from the record drawn reads `ui.cards.get` once; equal numbers, another card's id or a malformed payload read nothing. A move announced while a read is out is remembered, and the settled read is followed by at most one more, only when it is not that move.
- The transcript row about a card no longer triggers a read (it did before: the row count in `chat/transcript.ts`, now removed). It doubled the read of every answer and was only ever a stand-in for the push. An accepted press reads nothing either; a refused press reads once, because the card was found to have moved.
- Missed events are covered twice: after a reconnect (a `connected` status after any other) every card shown is read once; and when the last card leaves the page and none takes its place in the same tick (the person went to another chat), the cards held and shown nowhere are marked stale and read once when next drawn. A remount within one commit (a later turn redrawing the thread) takes the listener over and reads nothing. Known window: the reconnect read can run before useChatSync has re-subscribed the session, so a move in that gap is missed until the next one.

## The change of mind

- The cross on the answered tag sends `reopen` at the answered card's round and revision with no values, through the same doors as any press (`agent` idle, `chat.send` steer mid-run). The surface strips values from both reserved presses (`UiSurface.tsx`, `CARRIES_NO_VALUES`).
- A press is over when the record has moved past it: an answer once the card is not open, a reopen once it is open again, either once the revision moved. Before this lane a reopen was cleared on the render after the press (the card was not open from the start), so its refusal had nowhere to land.
- `not_answered` is a refusal reason like `not_open`: the card shows the door's sentence and reads itself again.
- On acceptance the card unlocks in place with the previous answer still chosen. This needed a renderer change: `UiSurface` made a new engine per revision, and `SurfaceView` creates its resolver in `subscribe`, so the first render with the new engine drew "Nothing to show yet." and every view mounted afresh (a flash, a height collapse, a form back on step 1). The engine now belongs to the card and its spec (no update changes the spec: `ui_update` patches data, resets or closes); a new revision replaces the data model wholesale in a layout effect (`cardData` in `host/cardRecord.ts`), so typing still never crosses a revision but the views stay mounted.
- The cross stays while the reopen is out (a second press is ignored), so a refusal keeps focus; on acceptance the unlocked card takes focus on its chosen option, only when focus was lost with the cross.

## Reload

The host already seeded the data model from `card.data` (`cardMessages`), so once the runtime wrote answers into `card.data` a reload showed the chosen option and the form values with no UI change; pinned in the mount tests. What the data model cannot hold is FormFlow's step: an answered form now opens on its last step (`components/FormFlow.tsx`, initial page).

## The answer bubble

`chat/UiResponseCard.tsx` draws the demo's AnswerBubble: a white chip on the chip tier, the user's tail corner (18 18 6 18), an 18 px green tick, one line led by the pressed control's own label and then the values ("Shortlist · Harbour House, The Old Mill · Your name: Ada"). A later reopen or revision dims it through colour, mutes the tick and adds the small "changed" mark; a reopen row reads "Changed the answer" with a muted undo glyph and is never itself "changed"; a dismiss reads by its button label, else "Dismissed", with a muted cross; empty fields are left out of the line. The card's title is an `sr-only` prefix; the bubble is not a live region (a chat mounts many historic answers at once). Styles live in the existing `styles/chat.css` and `styles/surfaces.css` (the bubble joins the chip tier and the square backing).

## The canon's action names and the eager graph

`DISMISS_ACTION` and `REOPEN_ACTION` come from the canon in the cards chunk (`AnsweredTag`, `UiSurface`, through `host/canon.ts`). The chat's eager files (the bubble, the transcript readers) cannot import the canon: `runtime/src/canon/a2ui-chat-catalogue.mjs` is about 35.9 KB minified, 11.3 KB gzip (measured with esbuild; importing only the two names still keeps 6 KB because the top level is `Object.freeze` calls), Rollup puts a module wholly in one chunk, so every chat's first load would carry the catalogue, and `host/eager-graph.test.ts` keeps everything of ui-cards but `chat/` out of the chat page. `chat/reservedActions.ts` holds the two names typed from the canon by an erased `import type`, so a rename fails the UI typecheck; `chat/reservedActions.test.ts` compares the values and fails if either name is spelt anywhere else under ui-cards. The clean end state is a light canon module for the action vocabulary that both the catalogue and the chat import; that is the canon lane's file and the coordinator's call (seam S1 says zero imports).

## What the live run on dev-host found (local build of the lane against runtime 6ede02135)

- Verified: hotels and confirm round trips (one read per `ui.cards.changed`), the reopen through the cross (open in 245 ms, same DOM nodes, the previous choice kept), a revision answer at the record's numbers (round 2 revision 3 after an agent patch), a reload (the choice, the form's last step and its value, at rest), and the agent's `ui_update` reset reaching the open page with no reload. Shots and the socket logs are under `.local/cards-shots/ui-live/run-{1,2,4}/`; the route is `.local/cards-shots/ui-live/ui-live.mjs`.
- A `ui_show` right after a failed tool call was never drawn: the runtime prepends `TOOL_SUCCESS_AFTER_FAILURE_HINT` (`runtime/src/agents/memory/turn-failures.ts`, applied in `runtime/src/sessions/assistant-images-hooks.ts`) to the first successful result after a failure, a paragraph ending in a `---` line, and the mount parsed the result as whole JSON. `readUiId` now reads the JSON after such a note (`9439e054e`). Other UI readers still parse results whole: `assistant-ui/thread/AssistantMessage.tsx:106` (a spawn's `childSessionKey`), `thread/activity.tsx:284`, `chat/TeamChatMessageCard.tsx:94`, `chat/SubagentInline.tsx:601`. The clean fix is in the runtime: the hint in its own content block, or JSON results left alone.
- The thread remounts every card on each new turn: a plain message removed all six card mounts 301 ms after it was sent and drew them again (`.local/cards-shots/ui-live/remount-probe.mjs`, `run-4/remount-probe.json`). The page cache and the entrance memory hide it (no reads, no replayed entrance), but component state goes: half-typed values in an open card, a form's step. It breaks DECISIONS 41; the cause is the thread's message identity or grouping, outside ui-cards.
- The agent built a form as a FormFlow holding a Tabs of two required TextFields, and FormFlow let it submit with both empty.
- The live-test lane's `cards-live.mjs` selects the old `.uicb-*` classes and finds no cards on the current UI.

## Gotchas found on the way

- A `findByRole` inside `act(async () => ...)` never resolves in these tests; find first, then act.
- A test that holds a read open must capture the response when the read reaches the fake runtime, not when it is released, or the "slow" read returns the latest card and the follow-up logic is never exercised.
- An effect that resets its own trigger state re-runs and its cleanup cancels the `requestAnimationFrame` it just scheduled; use an epoch counter.
- The vault mount test asserted "Stored in the vault" synchronously and only passed because the extra read after an accepted press re-rendered the card; Motion's `mode="wait"` exit needs time in jsdom.

## Current retrieval

- an internal note
- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
