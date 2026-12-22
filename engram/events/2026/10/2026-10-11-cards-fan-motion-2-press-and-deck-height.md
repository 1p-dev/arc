> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards fan motion 2: chunk room, the fan built on the press, the deck's height followed

Lane cards-fan-motion-2 (an internal plan (an internal plan, no longer in the tree)), branch `lane/cards-fan-motion-2`, three items lane cards-fan-motion left open (ruling 83).

## The cards chunk without zod-to-json-schema

- `main` at `7c69dbc50` measured 76,820 B gzip, 20 B over the 76,800 B gate (two lanes each measured +28 and +45 B from the same 76,736 B base and both merged).
- `@a2ui/web_core` imports `zod-to-json-schema` only in `catalog/schema_generator.js`, reached by `Catalog.catalogSchema` and the message processor's capabilities; the cards' lean applier asks for neither. A build-only Vite plugin (`ui/src/components/ui-cards/host/gates/json-schema-stub-plugin.ts`, wired in `ui/vite.config.ts`) resolves that one import to a stub that throws (`host/json-schema-stub.ts`): 70,728 B gzip, 6,072 B of room; 70,998 B after the lane's other changes.
- vitest does not load the build's plugins, so tests keep the real package (gate 5 still checks the generated catalogue schema). `host/json-schema-stub.test.tsx` holds the cards to the build: the swap is scoped to that importer, and every stored fixture draws without reading `catalogSchema` (spied on the catalogue's prototype, reached through `new Engine(...).catalogue` so only `engine.ts` imports the package). Anything that starts calling `catalogSchema` at run time breaks that test, and would throw in production.
- Recipe parity on production gallery builds: 162 of 168 shots identical, the other 6 the fanned-cards deck within its run-to-run noise.

## The fan built on the press

- The open's cost was building every fan face in the click. Built on the deck's pointer-down instead, hidden (`visibility: hidden` on the overlay: laid out, not drawn, not hit, not in the accessibility tree), the click only shows it. Fresh page, first open, click to first frame: desktop 42, 45, 63 ms to 10, 10, 15 at 8, 12, 20 cards; slowed phone 172, 199, 269 to 38, 45, 69. From the press (80 ms mouse, 100 ms tap): desktop 122, 126, 143 to 90, 90, 96; phone 275, 300, 352 to 206, 247, 360.
- A press that does not end in the click drops the build: `pointercancel`, a release off the deck, or no click within a second of a release on it. Enter and Space build in the click as before.
- Keeping the fan mounted after the first open leaves every first open unchanged; on a slow phone it is the bigger win for repeat opens (12 cards: 226 to 140 ms from the press combined with the pointer-down build). Left to the coordinator.
- A React transition does not work for building ahead of a click: the click's synchronous update discards the unfinished transition and builds again in the click.
- The fan's anchor now jumps (duration 0) to a re-measured deck position unless it is travelling to the centre or back, so a deck that moved during the press is not slid to.

## The deck's height

- Cause: a face's favicon (`Image` with `variant: "icon"`) failing after the deck's first measure. `Image` returns null on error, the row loses the icon's 16 px box and the face's 6 px figure margin (22 to 19 px), the face goes 247 to 244, and nothing re-measured until the press. Not the fonts (loaded by then).
- Fix: a `ResizeObserver` on each face's content and the card's other children, re-measuring inside `flushSync` so the deck takes the new height before that frame paints; off while the fan is open; replaces the `fonts.ready` re-measure. Shots: the four decks at rest 3 CSS px shorter, the other 16 shots pixel-identical.
- Testing the same-frame update in jsdom: stand in for `ResizeObserver` and `offsetHeight`, inject the face padding as a `<style>` (jsdom's `getComputedStyle` reads it), then call the observer's callback with `IS_REACT_ACT_ENVIRONMENT` set to false and assert synchronously; without `flushSync` the assertion fails.

## Recipes and gotchas

- `ui/dev-cards/gallery-fan-motion.measure.mjs --starts --press-ms <ms>`: the open's start on a fresh page per run, a held press (mouse on desktop, touch on the phone profile), first and second open, from the pointer-down and from the click.
- Release a CDP press on the clock: `Input.dispatchMouseEvent` and `Input.dispatchTouchEvent` resolve once the page has handled the event, so awaiting the press before sleeping holds the button down for as long as the handler runs. Playwright's `page.click` is a zero-length press for this purpose: work moved to the pointer-down cannot overlap it.
- Interleave before and after run by run on this shared box and record the load average; a single burst of other lanes' work tripled a phone number.
- `pgrep -f '<pattern>'` piped into `kill` killed the calling shell because the pattern was in its own command line; find a preview server by its port with `ss -ltnp`.

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
