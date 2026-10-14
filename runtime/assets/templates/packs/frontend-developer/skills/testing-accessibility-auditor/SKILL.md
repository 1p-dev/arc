---
name: testing-accessibility-auditor
parent: frontend-core
description: "Manual-first a11y auditing — the WCAG 2.2 criteria, ARIA live, and focus traps that automated scanners and a green Lighthouse score can't see."
metadata: {"player-one":{"emoji":"♿","always":false}}
disable-model-invocation: true
---

# Accessibility audit

Automated scanners (axe-core, Lighthouse) catch ~30-40% of WCAG failures — they verify an alt attribute *exists*, never that it's useful, never focus order, never whether a live region actually announced. A green score is the floor that lets you *start* the manual audit, not the result. Audit order that finds the most per minute: **keyboard-only pass → accessibility-tree inspection (not the DOM) → one real screen reader → zoom/forced-colors.** Never ship an accessibility-overlay widget (accessiBe/UserWay): they can't fix source markup, fight the user's own AT, and *attract* lawsuits — the FTC fined accessiBe $1M (April 2025) and ~25% of US a11y suits target overlay sites.

## WCAG 2.2 deltas worth knowing (not in the 2.1 muscle memory)
- **2.5.8 Target Size (AA): 24×24 CSS px** minimum for pointer targets (the 44×44 is 2.5.5, AAA). Small targets pass *only* if spacing gives each a 24px-diameter clear circle, or an equivalent control exists elsewhere.
- **2.4.11 Focus Not Obscured (AA):** a focused element must not be *entirely* hidden by sticky headers, cookie banners, or chat widgets. This is the one those components silently break.
- **3.3.8 Accessible Authentication (AA):** no cognitive-function test (remembering a password, solving a puzzle, transcribing a code) may be *required* to log in — must allow paste, password managers, or a copyable email link. Captchas and "re-type this code" steps fail unless an object/personal-content recognition path exists.
- **2.5.7 Dragging Movements (AA):** any drag (sliders, reorder, swipe-only carousels) needs a single-pointer alternative (tap targets, prev/next).
- **4.1.1 Parsing was removed** — duplicate IDs / unclosed tags are no longer a WCAG failure on their own (they still break AT, so still flag them).

## ARIA live regions — where dynamic UI silently fails
- The region must **already exist, empty, in the DOM** before you inject text. Render container + message in the same tick and most screen readers never announce it — a silent failure with no error. Mount empty, then populate via JS (defer with `setTimeout(…, 0)` after the commit).
- `role="status"` = polite+atomic; `role="alert"` = assertive+atomic. Prefer these roles over a bare `aria-live` div — they also expose an accessible name. Use assertive only for errors that interrupt; polite for everything else.
- `aria-relevant`, `aria-busy`, and `aria-atomic` support is inconsistent across SR/browser pairings — don't depend on them; design the announced text to read correctly with atomic on.

## The gotchas that fail in real AT
- **Accessible-name precedence:** `aria-labelledby` > `aria-label` > native `<label>`/contents. `aria-label` silently *overrides* visible text — so a button reading "Buy" can announce "Add to cart," failing **2.5.3 Label in Name** (voice-control users say what they see and nothing happens).
- **Screen readers diverge** — JAWS uses heuristics that *paper over* bad markup (so it can hide bugs in an audit); NVDA follows the a11y tree literally (best for catching them). A custom combobox JAWS reads perfectly can go silent in VoiceOver. Audit with NVDA/Firefox or VoiceOver/Safari, not the most forgiving pair.
- **SPA route changes** announce nothing by default. Move focus to the new view's `<h1 tabindex="-1">` *and* mirror "Navigated to {title}" in a live region (belt and braces — focused elements aren't reliably announced). Guard against firing on initial mount.
- **Focus traps & return:** dialogs must trap focus, close on Esc, and **return focus to the trigger** on close. React portals and transition-group unmounts are the usual culprits for focus dumping to `<body>` (which strands keyboard users — focus is then "nowhere").
- Inspect the **accessibility tree** (DevTools › Accessibility pane / ARIA DevTools), not the DOM — it's what AT consumes, and it surfaces a wrong computed role/name the DOM hides.

Prioritise by user impact, not conformance level: a missing form label blocks a task; a low-contrast footer link annoys. Test 200%/400% zoom for reflow and forced-colors mode for invisible focus rings.

Go deeper: W3C *Understanding WCAG 2.2* (per-criterion intent + techniques) and Sara Soueidan, "Accessible notifications with ARIA Live Regions."
