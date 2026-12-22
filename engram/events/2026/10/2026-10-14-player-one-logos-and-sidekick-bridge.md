> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Player One logos and the Sidekick bridge

Date: 2026-10-14. Topic: rename to Player One, logos and the Sidekick bridge. Related: an internal note.

Learnings from the logo fixes and Phase B batch 5c.

## The app's own words are screen strings, bold or quoted

The UI skills for the Sidekick app say "the words in bold are the app's own". The sweep tool reads bold as prose, so Phase B batch 3 shipped **About Sidekick**, **Set up Sidekick...** and **Relaunch Sidekick**, none of which the app has ever shown. Batch 5c put them back to Sidekick (66d8dc41fa).

- A bold label in a ui-* skill is an emitted string, like a quoted one. It renames with the code that draws it.
- The eight person-facing Sidekick skills carry a `sidekick-bridge` frontmatter comment and a paragraph saying the app still shows Sidekick. Both change with the Sidekick release (Phase D, since the strings live in the Sidekick repo). Until then, prose firings exclude those files.

## The ™ and the dark-mode ring

- The ™ is a smudge below 32px. The icon has two forms, built from the same pieces in `runtime/src/branding/defaults.ts` and `ui/src/lib/player-one-mark.ts`, and pinned by `platform-tests/unit/product-icon-parity.test.ts`:
  - `PRODUCT_ICON_SVG` keeps the ™, for 32px and up;
  - `PRODUCT_FAVICON_SVG` leaves it out, and so do the in-app marks.
  - `fallbackIconSvg(name, "favicon")` serves the favicon form for favicon.svg, .ico and .png.
- In dark mode the navy square vanishes on #242422. The border token (#2E2D2B) is too close to show as a ring. `--brand-mark-ring` (#3A4A6E, a lighter navy) reads.
- An `<img>` of an SVG cannot see the page's class-based dark mode. A `prefers-color-scheme` query inside the SVG does not follow next-themes, and headless Chromium gave the same answer whatever the settings. Instead, the padded data URI carries `class="brand-mark"`. Then `.dark img[src^="data:image/svg+xml"][src*="brand-mark"]` traces the square with four 1px zero-blur drop-shadows, with no change to any caller. If the img itself has a background, the shadows trace that instead.

## Validators read files when they start, not when they are queued

A validator queued behind the test-runner lock runs against whatever is on disk when it gets the lock. Do not queue it before the edits are finished. If more edits come while it waits, stop it and queue it again.

## Current retrieval

- an internal note
