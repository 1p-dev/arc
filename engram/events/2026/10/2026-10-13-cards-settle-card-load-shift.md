> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A card settles into the chat without moving anything (ruling 41, lane cards-settle)

Date: 2026-10-13. Lane file: an internal plan. Branch `lane/cards-settle`, pushed to origin, not merged, not deployed. The operator's report: chat `<tenant>` on dev-host "is all over the place, big shift of px" as it loads; a shell session recorded it frame by frame (`.local/shell-shots/card-settle/`).

## What exists now

- `ui/src/components/ui-cards/chat/cardsChunk.ts`: one store per page over `import("../host/cards-chunk")` (through `loadWithRetry`). The chat mount (`UiCardEntry.tsx`) starts it as it first mounts, beside `ensureCardRecord`, and draws `<chunk.UiSurface>` and `<chunk.AnsweredTag>` from the module directly in the commit the later of record and chunk arrives. There is no `React.lazy` or `Suspense` around the card any more. `CardHead` takes `InlineMarkdown` from the same store once it is in.
- The place a card holds until it draws is `min-height` on the mount itself (border box, frame padding inside), let go in the drawing commit. The placeholder `[data-ui-cards="skeleton"]` is still there while the record or the chunk loads, laid over the mount's place (`absolute inset-0`) with no height of its own. 96 px when nothing is remembered.
- `chat/heights.ts`: heights stored to 1/64 px (Chrome's layout unit), keyed `<uiId>@<mount width>`, read in a layout effect at the laid-out width before the first paint; a width not seen falls back to the nearest width's entry, then to an entry from before the widths (`<uiId>` alone, dropped when the card is next remembered). API: `rememberedHeight(uiId, width)`, `rememberHeight(uiId, width, height)`.
- `host/binding.tsx` `SurfaceView`: the resolver is made by the first read in render (`box.resolver ??= createResolver(surface)`), subscribe only watches and disposes it. With no root, a live (chat) surface draws nothing; outside a chat it keeps "Nothing to show yet.".

## Measured (lane gallery `ui/dev-cards/gallery-settle.*`, production build, 1440 and 390, bare and framed, 24 warm loads)

Before: every warm load had frames off the card's final box; the swap moved the transcript 0.375 or 0.437 px (bare) and 36.219 px (framed); 3 of 12 loads at 6x CPU painted the empty line (the card collapsed by 545 and 663 px); the chunk started 0 to 44 ms after the record. After: 0 frames off the final box, 0 transcript movement, no empty line, no placeholder put back, chunk started 160 to 251 ms before the record. Cold loads (nothing remembered) still grow from 96 px after the thread's reveal: the thread has to hold its reveal for a card in view (shell session's change, `useThreadReveal.ts`).

Cards chunk: 75,544 B gzip before, 75,554 after, 1,246 B left under the 76,800 B gate.

## Gotchas a future agent needs

- Anything made in `useSyncExternalStore`'s subscribe is missing from the first commit: subscribe runs in a passive effect, which for a non-sync render can flush after a paint. Make it on the first read in render; keep subscribe for watching and cleanup (and expect StrictMode to dispose and remake it).
- `React.lazy` suspends its first render even when the module is in the browser cache (its factory returns a promise), and the Suspense retry lands a task later, maybe after a paint. For a view that must appear in the commit its data arrives, render from the module held in a store.
- A reserved height has to sit on the box it was measured on and be kept at layout precision; a `min-height` on an inner placeholder plus padding that arrives later grows the reserve by the padding.
- jsdom lays nothing out: `getBoundingClientRect().width` is 0, so the mount reads heights at width 0 (the nearest-width fallback answers). The settle test stubs the mount's rect and a `ResizeObserver` that reports only the mount.
- The gallery recorder must take the thread's pin before sampling in `requestAnimationFrame`: the real pin runs in a ResizeObserver later in the same frame, so a sample taken before it records a state that is never painted.

## Current retrieval

- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
