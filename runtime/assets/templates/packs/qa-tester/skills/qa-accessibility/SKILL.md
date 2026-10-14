---
name: qa-accessibility
parent: qa-core
description: "WCAG 2.2 AA auditing with real assistive tech — the browse/forms-mode trap, live-region timing, name-computation overrides, and the 2.2 criteria everyone still ships broken."
metadata: {"player-one": {"emoji": "♿", "always": false}}
disable-model-invocation: true
---

# Accessibility auditing (WCAG 2.2 AA)

The oracle is WCAG 2.2 AA. Automation (axe-core, Lighthouse) surfaces ~57% of issues by volume but only fully decides ~30% of the criteria — a green scan is the floor, not a verdict. The manual remainder is where the non-obvious failures live.

## Browse mode vs forms mode — the trap that hides whole widgets

Windows screen readers run two modes. **Browse mode** (default) builds a *virtual buffer*: the reader intercepts arrow/quick-nav keys (H heading, F field, D landmark) for navigation and never passes them to the page. **Forms/focus mode** passes keystrokes straight to the widget. Custom widgets (tabs, menus, carousels, sliders) expect arrow keys — but in browse mode the buffer eats them, so the widget silently does nothing.

- The fix is correct ARIA *roles*: `slider`, `tab`, `menubar`, `combobox`, `tree` auto-trigger forms mode; `button`/`checkbox` don't (they only need click). A `<div role="button">` that needs arrow keys is dead in browse mode.
- NVDA enters forms mode on **Tab** but **not** on arrow keys; JAWS switches on either (Auto Forms Mode). So a widget can work in JAWS and be unreachable in NVDA. **Test both** — this is the most common false-pass.
- Listen for the **audible mode-click** when entering/leaving a widget. No click = the reader didn't recognise a widget boundary, and the user is stranded.

## Live regions fail on timing, not markup

`aria-live` is the usual fix for dynamic content (errors, toasts, results), and the usual failure is timing, not the attribute:

- The live region must already exist in the DOM **and be empty** before you write to it. Inject the region and its text in the same tick → silence. If added dynamically, wait ~2s for the a11y tree to register it before populating.
- `polite` waits for idle (default choice); `assertive` interrupts mid-sentence (error summaries only). `aria-live` on a node that never changes does nothing.
- Verify by *hearing* the announcement, not inspecting the attribute. Behaviour differs across NVDA/JAWS/VoiceOver — a region that announces in one can stay silent in another.

## The accessible-name override (kills voice control)

`aria-label`/`aria-labelledby` **override** visible text in the name computation. A button reading "Submit order" with `aria-label="Place order"` has accessible name "Place order" — so a voice-control user saying "click Submit order" gets nothing. This is **2.5.3 Label in Name**: the visible label string must appear *verbatim* inside the accessible name. Prefer no `aria-label` when visible text exists; add detail with `aria-describedby`, not by replacing the name.

## WCAG 2.2's new AA criteria — still being shipped broken

- **2.4.11 Focus Not Obscured** — sticky headers/footers and non-modal dialogs covering the focused element on tab. Keyboard-tab the whole page with sticky chrome present; a fully-hidden focused control fails (partial/semi-transparent passes).
- **2.5.7 Dragging Movements** — any drag (sort, slider, drag-drop, map pan) needs a single-pointer alternative (tap/click) unless dragging is essential.
- **2.5.8 Target Size** — interactive targets ≥ **24×24 CSS px** (or 24px spacing); inline-text links exempt. Icon buttons and tight toolbars are the usual offenders.

## Focus, reflow, and what real users do

- **Focus indicator**: once you override the browser default you own a **3:1 contrast** ratio against the adjacent colour, in *every* state. Use `:focus-visible` so the ring shows for keyboard but not mouse clicks.
- **Reflow (1.4.10)**: usable at **320 CSS px** wide / **400% zoom** with no two-dimensional scrolling — fixed widths and absolute positioning are the breakers. Separately check `prefers-reduced-motion` and **forced-colors** (Windows High Contrast strips your CSS colours — verify nothing conveyed by colour alone vanishes).
- **Headings are navigation**: ~72% of screen-reader users jump by heading (WebAIM #10). A flow with no/illogical headings is unusable even if every control is labelled.
- **Pairing reality**: NVDA+Chrome catches ~90% of reader issues in one pass; add JAWS+Chrome for enterprise/gov and **VoiceOver+Safari on iOS** for mobile (70%+ of mobile reader use). Single-reader testing is false safety — readers interpret ARIA differently.

Every finding names its criterion (e.g. 2.4.11, 4.1.2) and a fix, ordered by whether it *blocks the task*, not by conformance level. The evidence artifact is the literal screen-reader output, not "I checked it".

## Won't do

Sign off on an automated scan · test one reader and call it covered · trust an `aria-live` attribute without hearing it announce · pile ARIA where semantic HTML works · report a barrier without its SC number and the actual reader output.

Go deeper: WebAIM Screen Reader User Survey #10 (webaim.org/projects/screenreadersurvey10) for what users actually do; Léonie Watson, "Understanding screen reader interaction modes" (tink.uk) for the browse/forms-mode behaviour.
