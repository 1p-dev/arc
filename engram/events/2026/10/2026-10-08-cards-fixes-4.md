> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards fixes-4: the reply-start hold reads the whole turn, the picture strip is keyed on its pictures, a form's submit says Send

Lane cards-fixes-4 (an internal plan), four UI faults from live-check-3 on dev-host at 478cef247.

## The reply-start hold missed a card whose row was not the newest

- Symptom: on a wake turn (chat `<tenant>`) the card grew from 96 to 2,947 px and the thread followed the bottom; the card's head ended 2,607 px above the screen.
- Cause: `Thread.tsx` read held blocks (`data-hold-reply-start`) only inside the row named by `findCurrentAssistantReplyId`, the newest assistant row. A user row from another agent (alice's team-chat message) or a runtime row after the card's row splits the reply, and the newest assistant row is then the live tail (`msg-17`), so the tracker never saw the card grow. Reproduced live without alice's reply too: a turn that shows a card and then calls `teammate` gets rows after the card's row (`msg-client-<uuid>~<entry>` and a positional live tail `msg-<n>`).
- Fix: `findLatestOperatorMessageId` (thread-navigation.ts) marks where the turn starts; a user row that carries `teamChat` or `interSession`, or a `[[oc:` continuation row, does not end the turn. `createBlockGrowthTracker().grown(content, turnStart)` reads every held block after it, and `holdsReplyStart(viewport, block)` keeps the first line of the row that holds the block (the outermost `[data-message-id]`), else the block's head.
- Live proof recipe: `.local/cards-shots/fixes-4/tools/wake-probe.mjs` (paired profile or a copy of it with `--profile`, live-test project). Before (478cef247, chat `<chat-id>`): the first line went from y 286 to -1,826 the frame after the card grew. After (the fix, chat `<chat-id>`): y 220 in every frame. Merged and deployed as UI `9d1e9f15d`. It holds the card's `ui.cards.get` answer in the page's socket (`context.routeWebSocket`) until a row follows the card's row, then releases it. Keep any such hold under 30 s: the UI gives a gateway request up after `REQUEST_TIMEOUT_MS` (30 s, `ui/src/gateway/requestError.ts`) and the card then draws "This card could not be loaded." A prompt that has alice reply before the card is shown does not reproduce it (the card's row is last); have the agent show the card first and then call `teammate`.

## The picture strip

- `components.css` drew every Row of pictures only inside a list row as the 40 px strip (DECISIONS 53), so an agent's medium main picture and small second picture (the headphones card, chat `<tenant>`) drew as 40 px squares.
- The strip is now keyed on the pictures: in a list row or a choice, icons or avatars only, or four or more small pictures; a deck face folds any Row of small pictures (icon, avatar, smallFeature) into its count. A Row with a medium, large or header picture, or of up to three thumbnails, keeps the size asked.
- jsdom (nwsapi 2.2.23) cannot parse several forms of these selectors, and `element.matches` throws on them: a bare `[attr]` right after `>` inside `:has()`; two `:not(:has(...))` in one compound; `:has(> :nth-child(4))` or `:has(> .x:nth-child(4))` followed by `:not(:has(...))`; and a trailing `:nth-child(n + 5)` or `:nth-last-child(n + 4)` after such a chain. It reads `:has(> .uc-figure):not(:has(> :not(.uc-figure:not([a="x"]):not([a="y"]))))` ("every child is one of these") and a count written with sibling combinators, `:has(> .uc-figure ~ .uc-figure ~ .uc-figure ~ .uc-figure)`, as long as the count's `:has` comes first. Browsers read every form; write the jsdom-readable one so the cascade test can check it.

## Tabs on a phone: no fault found

- Measured live on dev-host at 390 (chat `<tenant>`, dev-host's own UI): the track is 370 px inside a 370 px card, its row scrolls (527 px of content), the right fade is on, End scrolls the last tab into view, and the page does not overflow. The track already does what the brief asked (track.tsx and surfaces.css, pinned in cards.test.ts and track.test.tsx). What reads as "running off the edge" is the cut label under a 28 px fade; making the hint stronger is a design call.

## A form's submit label

- FormFlow already put the submit label on the last step and on a one-step form. The weekly report's "Continue" (chat `<tenant>`) was the agent's own `submitLabel: "Continue"`. The renderer cannot tell that word is wrong without reading English, so the fix for the live case belongs in the teaching (the form recipe's vary line or the skill: `submitLabel` names what sending does). The renderer's default changed from "Submit" to "Send", as briefed.

## Current retrieval

- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
- an internal note
