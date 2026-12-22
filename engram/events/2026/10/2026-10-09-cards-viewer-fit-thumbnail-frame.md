> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The picture viewer landed on a cover crop of a contain thumbnail, then flicked (lane cards-viewer-fit, 2026-10-09)

Operator on dev-host (UI `9d1e9f15d`): after the full-screen picture viewer closes, the picture lands back in its place with the wrong fit and then flicks. Lane file: an internal plan (numbers, evidence paths, open items). Branch `lane/cards-viewer-fit`, commit `5d3a0db5e`.

## What it was

- `ui/src/components/ui-cards/components/lightbox-geometry.ts` built the move's thumbnail end as a centred cover crop of the thumbnail's box, whatever the thumbnail drew. A card picture with `fit: "contain"` (the products recipe, `runtime/assets/ui-cards/recipes/products.json`, and the agent's product cards: chat `<chat-id>` in the live-test project, a 700 by 700 picture in a 692 by 389 well) draws the whole picture inside a muted well. The close landed the moving picture 299 to 303 px off it (zoomed in and cut to the well), and the viewer's unmount revealed the whole picture: the flick ran from the cover crop to the thumbnail's contain, the other way round from the brief's wording.
- Every picture also showed twice during the move: the thumbnail stayed visible under the translucent, blurred scrim while the moving picture flew over it. The moving picture's corners were 10 px against the well's 12 (8 for the strip).
- The open's scrim sat at full opacity from the click until the picture's size was known (a dark frame with no picture), and the move's clock started in a layout effect, so a slow first frame skipped the start (40% of the way on dev-host's first painted frame).

## The fix

- The thumbnail's frame is read from the page (`readThumbnail`: the img's box, computed object-fit and object-position, natural size, the nearest clipping ancestor and its corner radii) and the pose maps the fitted picture onto it (`thumbnailFrame`, `fromThumbnail`, `poseAt`: a move and a scale onto the drawn rect, the clip onto the window that shows, per-corner radii only where the window meets the well's corners).
- `Lightbox.tsx` hides the thumbnail's own picture from the first frame the moving one draws to the frame it lands, and swaps them inside one frame at each end. The move starts inside `frame.read` after `img.decode()`, so its clock starts with the first frame drawn. A close during the open runs back from where it had got to. The scrim and the chrome follow the move through `--uc-lightbox-in` (no dark frame before the picture).
- This is the usual pattern for zoom viewers: medium-zoom hides the original picture while its zoomed copy stands in, and PhotoSwipe animates from a cropped thumbnail by moving the picture and its clip together.

## Gotchas worth keeping

- Motion's `animate(from, to, { onComplete })` on a number calls onComplete in a microtask after the frame (`frameData.isProcessing` is false there), not in the update step. A swap there still lands before the paint, but a postRender sampler reads the frame before the swap. The spring also holds the value at the target for up to three frames before onComplete.
- A move started from a layout effect takes its start time from `performance.now()` at that moment; start it inside `frame.read` to take the frame's timestamp.
- What is left at the swap is resampling: the moving picture is the fitted picture scaled down, the thumbnail is drawn at its size, so thin lines differ slightly (161 to 369 px on dev-host's photographs, up to 7,142 px on a synthetic grid at threshold 0.05). Un-promoting the zoom layer (`react-zoom-pan-pinch` puts `translate3d` on its wrapper) during the move did not change it.

## Recipes

- Gallery frame recording: `ui/dev-cards/gallery-viewer-fit.html` (vite from `ui/`), `node ui/dev-cards/gallery-viewer-fit.frames.mjs <base> <out> [cases]`. Paused Playwright clock, 16 ms steps, every frame measured in Motion's postRender step through `window.__ucFrame`; writes `frames.txt` (every frame's drawn rect, shown window, radius, object-fit and visibility for both pictures) and per-step shots compared with rest.
- Live on a production build: `.local/cards-shots/viewer-fit/live-viewer-fit.mjs --out <dir> --profile <copy of the paired profile> [--dist <build>] --chat <url> [--nth N | --fit contain] [--width 390 --height 844]`. It wraps `requestAnimationFrame` in an init script and measures after every callback (the last measurement with a frame's timestamp is what the frame paints), and records a CDP screencast of every painted frame, diffed against the thumbnail at rest.
- Measuring a drawn picture: the whole picture's rect is the img's bounding rect run through object-fit and object-position on its natural size; the window is that cut by every `overflow: hidden` box and `clip-path: inset()` up the tree (scaled by bounding width over `offsetWidth`).

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
