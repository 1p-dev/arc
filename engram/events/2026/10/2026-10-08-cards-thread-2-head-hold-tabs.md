> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: a composed card's head, a tall card that keeps the reply's start in view, tabs that hold their height (lane cards-thread-2, 2026-10-08)

Three faults from the live hotels check (an internal plan), fixed on `lane/cards-thread-2` (`92acd09bf`, `b85c5e039`, `6dac62612`); the full record, measurements and open items are in an internal plan.

## What a future agent must know

- **A composed card's head is drawn by the mount, not the spec.** `ui_show`'s `title` and `summary` are in the record; a template draws them through its `heading` part (`runtime/src/ui-cards/templates/catalogue/parts.ts`), a card built from components did not draw them at all. `ui/src/components/ui-cards/chat/head.ts` (`cardHead`) decides and `chat/CardHead.tsx` draws them over the surface, styled in `styles/chat.css` (`.uc-head`, `.uc-head-title`, `.uc-head-sub`) as the demo's stays head. The card's own head wins: nothing over a template, a titled `FormFlow` root, a root column opening with an h1 to h3, or one whose first lines repeat the title. Search terms: card head, record title summary, composed card heading.
- **The thread's follow has one exception: a block marked `data-hold-reply-start` that grows so tall that following the bottom would carry the reply's start off the view holds the view instead.** The seam is `ui/src/components/assistant-ui/thread/reply-start-hold.ts` (`HOLD_REPLY_START`, `createBlockGrowthTracker`, `holdsReplyStart`), called from the content `ResizeObserver` in `Thread.tsx` (the streaming follow). Holding is not moving: the callback runs after layout and before paint with `scrollTop` unchanged (`overflow-anchor: none`), then the follow is released like a scroll up and the reader anchor taken. The card mount (`UiCardEntry.tsx`) carries the attribute; any other block that arrives at once and can be tall (a big tool result, an image gallery) can opt in with the same attribute. A block seen for the first time never counts as grown, and nothing is held before the thread is revealed (the reveal pins the bottom itself). Live proof on dev-host: reply start y 282 to y -1,571 on main, held at y 282 on the lane.
- **Tabs stack every panel in one grid cell** (`styles/components.css`, Tabs section): the cell is as tall as the tallest panel, hidden panels stay laid out with `visibility: hidden` and `opacity: 0` (a deck's cards set `visibility: visible` inline, which would show through visibility alone), and `Tabs.tsx` makes hidden panels `inert` and `aria-hidden`. Consequence to remember: a short tab sits over the tallest tab's empty space (up to 1,224 px at 320 on the live card); flagged to the coordinator as a design call.

## Test and harness gotchas found on the way

- jsdom 20 (the UI's vitest environment) has no `DOMRect` constructor; stub `getBoundingClientRect` with a plain object.
- jsdom cannot parse the card stylesheet family ("Could not parse CSS stylesheet"; modern syntax), so a test that needs computed style injects only the section it tests (`Tabs.height.test.tsx` slices the Tabs section out of `components.css`). jsdom's `getComputedStyle` does compute `display`, `grid-row`, `grid-column`, `visibility`, `opacity` and `align-items` from an injected sheet.
- `Thread.tsx` has no render harness; test its scroll decisions as DOM helpers with stubbed geometry, and prove the real thread with the chat-jerk lane's `jerk-probe.mjs` against a local build served for dev-host (`--dist`).
- A "before" tree without a worktree: `git archive main ui runtime/src/canon runtime/src/flowdown/lib flowdown/runtime/js | tar -x -C <dir>`. Its `node_modules` must be a real directory of per-package links, not a symlink to another tree's: two vite servers sharing one `node_modules/.vite` answer each other with "504 Outdated Optimize Dep" and the cards chunk fails to load.
- `pgrep -f` and `pkill -f` match the calling shell when the pattern appears anywhere in the same command line, including a later `npx vite --port ...` started in the same call; the `[v]ite` bracket trick does not save you then. It killed this session's shell three times. Kill in a call of its own, and start servers from a script file.
- A UI build for a live check against dev-host: `VITE_AUTH_MODE=sidecar VITE_PLAYER_ONE_AUTH_URL=https://<dev-host> VITE_SIDECAR_URL=https://<dev-host> VITE_SITE_URL=https://<dev-host> VITE_ENABLE_DEVELOPMENT=1 npx vite build --outDir <dir>` under the test-runner lock (the values `.local/scripts/lib/build-ui-staged.sh` sets).

## Current retrieval

- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
- an internal note
