> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards layout-3: an agent's grid keeps its columns, a revision draws in place, the fan under the reading surface, one head rule

Date: 2026-10-08. Lane: `cards-layout-3` (an internal plan), commits `4919e18a5`, `ec7321237`, `bcbf7adfe`, `f783960c4` on `lane/cards-layout-3`, not pushed, not deployed. Faults from the second live check on dev-host at `e09c68255` (an internal plan).

## What a future agent must know

- **Stat tiles are matched by shape, not by being a Card in a Grid.** `ui/src/components/ui-cards/styles/components.css`: a stat tile is a tile whose body opens with an overline (`.uc-grid:has(> .uc-card[data-tier="tile"] > .uc-column > .uc-text[data-variant="overline"]:first-child)`), which is what the status, stats and recipe templates draw: four to a row, two on a phone. Every other grid honours `columns` through `Grid.tsx`'s `--uc-grid-min`, built on the per-element `--uc-grid-floor` (180 px; 140 px for a grid of tiles, so picture tiles stay two-up on a phone). The canon has no prop to mark a stat tile; if one is ever added (a canon change), the shape rule can go.
- **A lazy view in a Suspense boundary that already shows content hides that content the first time it renders.** React.lazy throws on its first render even when the chunk is loaded, React then shows the boundary's fallback and React 18 holds it about 500 ms (`FALLBACK_THROTTLE_MS`). That was the 560 ms "96 px placeholder" on dev-host when the agent closed turn 1's card: the answered tag (`LazyAnsweredTag`) shared the mount's boundary with the surface, and the first tag of the page suspended it. The tag now has its own `<Suspense fallback={null}>` in `chat/UiCardEntry.tsx`. Any chrome added later beside a drawn card needs its own boundary for the same reason.
- **The answered or closed tag is only for a card that waited for input** (`chat/frame.ts` `asksForInput`: final actions, a wait, or an input component). The mount marks it with `data-tag`, and `chat.css`'s head-room rules key on `data-tag`, not `data-state`.
- **The runtime no longer closes a card that asks for nothing.** `runtime/src/ui-cards/build.ts` `planCardUpdate` closes only when `waitsForAnswer(card)` (`wait || finalActions.length > 0`); a bare close of a display card is `unchanged`: `ui_update` makes no transition and no revision and answers with `UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE`; the rebuild skips it. Patches sent with such a close still land.
- **The opened fan card hides the rest of the fan at every width** (`components/CardStack.tsx`): the others keep their fan places and fade to opacity 0, `aria-hidden`, `inert`, `tabindex -1`, `pointer-events: none`; the focus trap skips anything inert; the opened card's z-index is `20 + n`.
- **One head rule** (`chat/head.ts`): the record's title over its summary when it has one, else the template's own line, never both. A template card draws the summary through its own `Text#description` (on `/description`), injected under `Text#title` when the template has none (`withHeadLine`), so a status card's pill stays on the title's line. Confirm and choice-cards keep their body and prompt, which are what they ask.

## Verification recipes

- Gallery outside the entry graph: `ui/dev-cards/gallery-layout-3.html` plus `.tsx` and `gallery-layout-3.shoot.mjs` (writes the untracked `ui/dev-cards/layout-3-cases.json` from `.local/cards-shots/live-check-2/2026-10-08T10-56-48Z/card-records-deck.json` and the stats demo fixture). The `update` section moves records through a fake gateway that emits `ui.cards.changed` and records every frame's mount height, placeholder, hidden surface and tag in `window.__frames`.
- A before tree without a worktree: `git archive main ui runtime/src/canon runtime/src/flowdown/lib flowdown/runtime/js | tar -x -C <dir>`, then `<dir>/ui/node_modules` as a real directory of per-package links to a lane's `ui/node_modules`, and vite started as `node node_modules/vite/bin/vite.js --port <p> --strictPort` from `<dir>/ui` so a plain `kill` of its PID stops it.
- Live on dev-host with a local build: `.local/cards-shots/layout-3/tools/live-layout-3.mjs --dist <build> --out <dir>` under `scripts/lock.sh run browser-dev-host-live`, the paired profile, the live-test project; it records a requestAnimationFrame trace of every card through a turn (`frames-turn2.json`). Run on 2026-10-08 in chat `<tenant>`: the Grid two-up at 1280 and 390, and the agent's `ui_update { close: true }` left its card at 979 px in all 1,282 frames, with no placeholder and no tag.
- jsdom (nwsapi 2.2.23) matches `:has()`, so a test can inject a component's real rules and read `getComputedStyle(...).gridTemplateColumns` to see which rule won (`components/Grid.tiles.test.tsx`); it does not evaluate container queries.
- A red run against unfixed runtime code from a lane worktree: `git stash push -- <the fix's paths>`, record `git rev-parse stash@{0}`, run, then restore with `git checkout <hash> -- <paths>` and drop the stash found by that hash. The stash list is shared by every worktree, so never pop `stash@{0}` blindly.

## Open

- An agent's picture tile pads its first picture (12 by 14 px) where the demo's stay tile draws it flush at the top.
- A template refill that changes the spec gets a fresh engine in `UiSurface` (no placeholder, but the views are drawn again).
- A summary on confirm or choice-cards is not drawn in the chat.

## Current retrieval

- an internal note
- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
