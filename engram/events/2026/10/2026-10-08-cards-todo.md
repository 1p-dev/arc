> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The todo list redrawn in the card style, as a part of the reply (lane cards-todo, 2026-10-08)

The operator's ask: "visually update the todo list, it's in the old css". The chat's drawing of the `todo` tool (`ui/src/components/chat/TodoCard.tsx`, engram `conversation-todos`) was a bordered grey `Card` with a header rule, a tinted full-width band behind the current row, struck-through done items and a status pill on every row. Branch `lane/cards-todo`, commits `dd0429004`, `524ba6651`, `0e8c5f636`; the lane file an internal plan has the detail, the shots and the live run.

## What it is now

- No box (DECISIONS 46 and 47): the list keeps the reply text's left edge and width with a 12 px margin and nothing else, a title line at the reply's size (`text-base`, 600) with the count muted under it, rows 8 px apart with no hairlines, as the demo's status list (an internal plan).
- The marks are the ones the list always had, same icons and 16 px size, recoloured from the card tokens: done `--uc-success` with the text dimmed to `--uc-muted-fg` through colour, current `--uc-brand` (the demo stepper's "current") with the text at 600, pending `--uc-muted-fg`, failed `--uc-danger-fg`. The operator's note during the lane: keep the spinner and the round marks (shapes, motion, sizes); only the colours and shading were wrong.
- The stylesheet is `ui/src/components/chat/todo-list.css`. The `--uc-*` tokens live under the `.ui-card` root, so the list's root carries `ui-card`, and `TodoCard.tsx` imports `ui-cards/styles/tokens.css` and `surfaces.css` before it; both were already eager in the chat through `UiCardEntry`. `ui/src/test/todo-list-css.test.ts` pins it: tokens only, no `--uc-*` defined, no selector copied from the cards family, no box, no loop, transitions of colour and opacity within 200 ms.
- A change of state crossfades in CSS: all four marks share one grid cell and the row's `data-status` shows one, so the marks fade on opacity and the text colour transitions in 200 ms; no element is swapped and nothing runs on first paint.
- Nothing loops at idle: the current mark turns (its old 6 s spin) only while the thread runs. `AssistantMessage` passes `threadIsRunning` as the new `live` prop, because the latest list often sits in an earlier message than the running reply. The rotation is on a wrapper span, not the SVG. Live on dev-host: one animation while main worked, zero once it settled and ten seconds later.
- Screen readers: `ul role="list"` named by the title; each row reads "<text>, <Active|Done|Pending|Failed>" through a visually hidden suffix; `aria-current="step"` on the current row.

## Gotchas for the next agent

- Safari drops a list's role from VoiceOver once `list-style: none` styles its markers away; a styled list needs an explicit `role="list"`. The cards' own `.uc-list` may have the same gap.
- `--uc-danger` in the dark theme is the app's dark `--destructive` fill (`0 62% 30%`), too dim for an icon stroke; use `--uc-danger-fg` for a stroke (the stepper's error ring does). Even that is a muted rose in the dark, not the demo's `#f87171`: a `tokens.css` value, raised to the coordinator.
- A real tick usually arrives as a new `todo` call in a newer message, so the latest list mounts afresh there (at rest) and the earlier one hides through `LatestTodoCallContext`; the crossfade plays when the same call's list changes.
- Centring an icon on the first line of wrapping text: give the mark box `height: 1lh` with the row's text class on the row, and a pixel height first for WebKit before iOS 16.4.
- Killing a background server with `for p in $(pgrep -f "<pattern>"); do kill $p; done` killed the issuing shell, because the pattern was in its own command line (exit 144). Kill by the PIDs printed by an earlier `pgrep -af`.
- A component harness without the app shell: a Vite dev server with its own config under `ui/<name>.local/` (gitignored by `*.local`), `root` set to `ui/`, `optimizeDeps.entries` narrowed to the harness entry (the default scan reads every HTML file in `ui/` and fails on the stub's missing exports), and `resolve.alias` entries for `@/gateway/hooks` and `@/components/assistant-ui/AgentRuntimeProvider` placed before `@`. The todo lane's copy, with the old component rendered from git for befores, is at `.local/cards-shots/todo/harness/`.

## Current retrieval

- an internal note
- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
