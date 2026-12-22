> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The picture viewer opened a small picture smaller than the card showed it (lane cards-viewer-min, 2026-10-11)

Ruling 80 in an internal plan: a small picture drawn large in a card (a 160 px source filling the product tile's 355 px square box, ruling 70) opened in the full-screen viewer (ruling 56) at its own 160 px, so the click zoomed it smaller. The operator: it should open at least at the size it was shown. Lane file: an internal plan (the numbers, the evidence paths, open items). Branch `lane/cards-viewer-min`, commits `21d245a92` (gallery) and `dc4aa6c9f` (fix).

## The rule as built

- The viewer's size for a picture is its natural size scaled by `max(1, drawn width / natural width, drawn height / natural height)`, at the picture's own aspect, then capped by the room as before (`fitRect(natural, viewport, shown)` in `ui/src/components/ui-cards/components/lightbox-geometry.ts`).
- "Drawn" is the whole picture as the card draws it, not the thumbnail's box: the img's bounding rect (so a transform such as a scaled deck face counts) through its object-fit and object-position on its natural size, which is `readThumbnail(el, natural).frame.picture`. For a `cover` thumbnail the whole picture is larger than the box, so the crop the person saw keeps its scale in the viewer; taking the box instead would still shrink a non-square small picture.
- Each picture of the set carries the img the card draws it in (`LightboxPicture.thumb`, filled by `collectPictures`), so a picture reached with the arrows is sized from its own drawing. A caller giving no `thumb` falls back to the opener for the first picture.
- In `Lightbox.tsx` the fit is a `useMemo` over the natural size, the window size and that img: it is read in the same render that first places the figure, so the open's start pose (viewer-fit's `fromThumbnail(frame, fit)`) and the resting size come from one fit and nothing jumps. A render-time read on every render would read layout on every pinch-zoom event.
- A picture larger than its drawing keeps the fit it had; the viewer-fit recorder's numbers are unchanged.

## Gotchas

- The cards chunk was at 76,736 B gzip on `main` at `6545f3114` (budget 76,800 B, `host/gates/measure-chunk.mjs`); this adds 45 B, leaving 19 B. The next lane adding to the card views must make room first. No `VITE_*` value reaches the cards chunk, so a plain `vite build` of a worktree measures it honestly.
- `scripts/lock.sh run` takes `--for <minutes>` before the resource name: `scripts/lock.sh run --for 8 test-runner "reason" -- cmd`. After the reason it is read as the command.
- A script that swaps source files for a bite check must restore by absolute path: a trap with relative paths fails once the script has changed directory, and leaves the old source in the worktree.

## Recipe

- Gallery: `ui/dev-cards/gallery-viewer-min.html` (vite from `ui/`); `node ui/dev-cards/gallery-viewer-min.shoot.mjs <base> <out> [cases]` shoots each case at 1280 and 390, the card and the viewer at rest, and records every frame of the open and the close under a paused clock. It prints per case the natural size, the card's drawn size, the viewer's size and their ratio (under 1 is this fault), and the moving picture's distance from the thumbnail at the open's first frame and the close's last, and from the rest at the end of the open.

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
