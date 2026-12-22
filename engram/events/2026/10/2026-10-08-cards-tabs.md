> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Card Tabs drawn as the segmented track, locked cards readable, step titles whole (lane cards-tabs, 2026-10-08)

The operator's verdict on the live build of 2026-10-08 was "visually this is bad, tabbing": an agent's form drawn as a FormFlow holding a Tabs (one tab per step, "1. Your name", "2. Favourite city") showed the tabs as two large white boxes filling the card, the right one past its edge, the selected one with a heavy outline (the selection ring plus the focus outline), over a grey inset panel. That look was a faithful port of the demo's rich week tabs (an internal plan, `.tab` and `.panel`), which suit week cards with badges but not plain titles. Lane cards-tabs (branch `lane/cards-tabs`, commits `8ca0d7097`, `0381847b9`, `c83464a11`, `43a76c9fb`; status in an internal plan) replaced it.

## What the Tabs component is now

- The tab list is the segmented track Segmented draws (DECISIONS 28a; the motion.dev smooth tabs): a muted pill sized to its titles, never wider than the card, one thumb owned by the track sliding with the bounce-0 spring below the labels, labels that change only colour, one tab stop, arrow keys. The panel below is flat on the card.
- The track is one shared piece: `ui/src/components/ui-cards/components/track.tsx` (`useTrack(keys, chosen)`: the measured thumb, the fades, the chosen item scrolled clear of a fade, the tooltip on a cut label) and one block of rules in `ui/src/components/ui-cards/styles/surfaces.css` (`.uc-track`, `.uc-track-row`, `.uc-track-thumb`, `.uc-track-item`, `.uc-track-label`). Segmented and Tabs both draw `div.uc-track > [Radix root].uc-track-row > thumb + items`. The old `.uc-seg-thumb`, `.uc-seg-item` and `.uc-tab` classes are gone; `.uc-seg` stays on Segmented's pill for the scrim variant (`.uc-overlay-bar .uc-seg`).
- When the titles do not fit, the row scrolls sideways and the pill fades the side that holds more: a 28 px gradient in the pill's own fill over the row, shown by `data-fade-left` and `data-fade-right`, which the hook sets from the items' rects (physical, so right-to-left works).
- Tabs are built on `@radix-ui/react-tabs` directly, not the shadcn wrapper, whose trigger base classes carry a filled pill, `focus-visible:ring-2 ring-offset-2` and `transition-all`. Slider set the precedent of composing Radix directly.
- Radix gives a roving group's root `tabIndex=0` and the items -1 until one is focused. Setting the root to -1 (as Segmented did, so CardStack's focus trap would not count it) leaves no tab stop at all unless the items get explicit `tabIndex` (0 on the chosen one): a child prop wins over the roving item's through Radix's Slot merge.

## Focus, kept apart from selection

- The thumb is the selection. Keyboard focus is the site's soft ring (`--uc-focus`, 2 px) round the whole track, via `.ui-card .uc-track:has(.uc-track-item:focus-visible)`, never on the item: with automatic activation the focused tab is always the chosen one, so a ring on the item would read as a second selection mark. A pointer press draws no ring.
- A FormFlow's measured body (`.uc-measured`, `overflow: hidden`) clips any ring drawn outside an element flush with its edge: the first shots showed the track's ring cut on the left and an answered panel's ring reduced to a stray line along its top. The track's ring is drawn inside its edge (`outline-offset: -2px`, in the 3 px gutter clear of the thumb); a panel's only inside `.uc-measured` or `.uc-disc-body`. Gotcha found on the way: the shared focus rule's `:is(...)` took the specificity of its heaviest argument (`.uc-slider [role="slider"]`), so a later `.ui-card .uc-tabpanel:focus-visible` override lost; the panel had to leave the `:is()` list.

## Locked cards and step titles

- In an answered or read-only card the tabs still switch (pointer and arrows) and stay one tab stop, so each answer can be read; the fields are locked by their form. A panel is a tab stop only while nothing in it takes focus (the APG tabs pattern), read after each render: a live form's Tab goes from the tab to the field, an answered form's panel takes focus for reading. A locked field drops its required mark (`.uc-field:has(:is(:disabled, [aria-disabled="true"])) .uc-field-req`).
- A tab title is one nowrap label with tabular numerals, capped at 16em and cut at its end, so a step number at its start always shows; a cut title carries the whole title as its tooltip, and the accessible name is always whole.
- The ui-cards skill (prose template, regenerated) now says: a multi-step form is a FormFlow with one child per step; Tabs switch between views of one thing (weeks, sections), never a form's steps.

## Verification recipe

- Gallery A (`ui/dev-cards/gallery-a.tsx`) has "Form in tabs" (the live card's spec through `UiSurface`, open and answered) and "Tabs, many" (six steps, one long title, a read-only Tabs). Shots: `.local/cards-shots/tabs/shoot-gallery.mjs <vite url> <dir>` against `VITE_NO_HTTPS=1 npx vite --port <free> --strictPort --host 127.0.0.1` from `ui/`.
- Live on dev-host with nothing deployed: `.local/cards-shots/tabs/tabs-live.mjs --dist <build> --out <dir>` under `scripts/lock.sh run --for 30 browser-dev-host-live ...`. It asks the agent for the exact card in the test project, shoots dev-host's deployed UI (before) and a local build (after) on the same card by adding and removing the Playwright route on one persistent context, answers it in the local build, and shoots the answered card both ways. Build the dist with dev-host's `VITE_*` values: `VITE_AUTH_MODE=sidecar VITE_PLAYER_ONE_AUTH_URL=https://<dev-host> VITE_SIDECAR_URL=https://<dev-host> VITE_SITE_URL=https://<dev-host> npx vite build --outDir <dir>` (about 40 s). Before, the tab list spanned the card (684 of 720 px; 83 px high at 390 px); after, 232 px wide and 34 px high at both widths.
- jsdom: the panel brought forward fades in from opacity 0 over 160 ms, so `toBeVisible()` on its content needs `waitFor`.

## Left open

- `dev-skills/ui-surfaces/SKILL.md` still says a travelling indicator is "rendered inside the selected item", which DECISIONS 28a overrules.
- A locked text field keeps the muted disabled well, so the answer reads low-contrast; plain-text answered values would be one rule but a design call.
- FormFlow's `Measured` box clips focus rings at its edges for every field, not only Tabs; releasing the clip once the height settles would fix them all.
- The channels lane's Telegram sentence on `ui_unsupported_channel` was written into `runtime/assets/skills/ui-cards/SKILL.md` by hand (`1b1d322e8`) and not into the prose template, so every regeneration drops it (sdui-stage1's `6e5b1ef9e` did too).

## Current retrieval

- an internal note
- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
