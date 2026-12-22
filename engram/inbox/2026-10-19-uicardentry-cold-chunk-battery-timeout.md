# UiCardEntry's first mount timed out on the battery: the card chunk's cold load inside the test (2026-10-19)

Lane `lane/uicard-test`. `ui/src/components/ui-cards/chat/UiCardEntry.test.tsx` > "the chat mount > fetches the record by the uiId in the tool result and draws the card, interactive for the owning chat" failed in the last three ui lane runs on the build-host battery runners and passed locally (the whole file in about 3 s). Fixed in the test by 8c98a4b5a8; the component had no bug.

## What the battery showed

- Run 39258824644 (job 118081162333), vitest's then-default 5 s budget: the first test timed out (reported 6,475 ms), the second ("draws read-only in a chat that does not own the card") timed out at 5,024 ms, and the third drew its card in 126 ms. Every later test in the file ran at about local speed.
- Run 39267402957 (job 118110781348), after `ui/vitest.config.ts` raised `testTimeout` to 30 s (f3a14234ac): the first test failed after 20,936 ms with `TestingLibraryElementError: Unable to find role="button" and name "Confirm"` from its 15 s `findByRole`. The DOM dump shows the mount with `data-state="open"`, `data-read-only="false"` and `data-frame="frame"` (the record had arrived) and `data-ui-cards="skeleton"` still inside it (the chunk had not). The second test then passed at 6,290 ms, and the rest at local speed.
- In both runs the file was the third to finish, out of 766. It is the third largest test file in `ui/src` (77 KB, after `useChatSync.test.tsx` and `message-converter.test.ts`, the two files that finished before it); with no results cache vitest starts the largest files first, so it starts while every worker is collecting and filling vitest's cold transform cache.

## Cause

The mount draws a card only once both its record and the card chunk are in (`chat/UiCardEntry.tsx`, `chat/cardsChunk.ts`). The chunk is a dynamic `import("../host/cards-chunk")`, whose closure is about 80 source modules (the engine, the binding, the registry and every view) plus `@a2ui/web_core`, `react-markdown`, `remark-gfm` and Radix pieces. The first test in the file was the first to reach it, so it paid the chunk's cold load. Measured locally with a probe: about 800 ms of that test's 1,021 ms, of which `host/registry` (the views) is 510 ms. On the battery the load took about 11.5 s (run 39258824644) and about 27 s (run 39267402957: 20.9 s plus the 6.3 s the second test waited on the same in-flight load). The tests after the load ran at local speed, so the worker itself was not short of CPU; what was slow was loading modules in the first wave, which points at the transform queue in vitest's main process that every worker shares (an inference: not measured on the runner).

The earlier fix, 7f9ed61162 (2026-10-13), raised the Confirm lookup to 15 s for the same cold load; the load then outgrew it.

## Reproduction

`taskset -c 5` on the vitest command with 18 busy loops pinned to the same core (`taskset -c 5 timeout 600 sh -c 'while :; do :; done' &`), file run with `--maxWorkers=1` and `-t "fetches the record by the uiId|draws read-only in a chat that does not"`. The old file failed exactly as on the battery: first test 15,751 ms with the Confirm lookup unresolved, the same DOM (record in, skeleton drawn), the second test passing at 4,672 ms. Script: `.local/tmp/uicard-test/squeeze.sh <loops> <file> [vitest args]` in the main checkout (gitignored).

## Fix

The test file imports `../host/cards-chunk` statically, so the chunk is loaded at collection, which has no per-test budget, and the Confirm lookup is back on testing-library's default 1 s wait. The mount's own request for the chunk stays under test: loading the module marks nothing loaded in `chat/cardsChunk.ts`, and with the mount's `loadCardsChunk()` call commented out the first test fails with the skeleton in place (checked). `UiCardEntry.same-commit.test.tsx` already warms the chunk the same way, with `await import(...)` in its test.

After the fix: idle, the first test 159 ms and its Confirm lookup 127 ms (later lookups 13 to 40 ms); under the same 18-loop squeeze, all 50 tests passed, the first in 3,350 ms. Under that squeeze the first test's lookup measured 2,757 ms of wall time and still passed, because the work was synchronous rendering and the lookup's timer could not fire before the DOM changed; on the battery, where the steady-state tests run at near local speed, it should take a few hundred milliseconds.

## Related, not changed

- `ui/src/components/ui-cards/components/CardStack.strip.test.tsx` took 65.8 s and 71.3 s on those runs (34 tests, 0.5 to 4 s each, the first 12.8 to 13.4 s against its 20 s budget from 7f9ed61162). It is uniformly slow rendering, not one cold load, and is the next closest to a budget in this area.
- `ui/src/components/ui-cards/chat/CardHead.test.tsx` waits 15 s for the lazy `InlineMarkdown` from the same chunk. It is small, so it runs late with a warm cache (592 and 674 ms on the battery), but it has the same shape.
- `ui/src/components/ui-cards/chat/UiCardEntry.settle.test.tsx` holds the chunk's import behind a gate on purpose, so its 15 s lookups are tied to that design and should stay.
- The 30 s `testTimeout` in `ui/vitest.config.ts` names this test in its comment as one of its reasons; the test no longer needs it.

## Curation follow-up

Quick correction made: a "lazy chunk inside a test's budget" bullet under "Timing traps that look like mock failures" in `dev-skills/testing-isolation/SKILL.md`. Obvious related Engram files: `engram/inbox/2026-10-19-v409-battery-flakes.md` (the same battery series), an internal note, an internal note.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
