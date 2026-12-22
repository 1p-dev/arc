> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# cards-css-tidy: the card stylesheet family, and what a card's CSS must not do (2026-10-08)

Lane `cards-css-tidy` of the UI cards build (an internal plan, status section of 2026-10-08), on `lane/cards-css-tidy` from `sdui-stage1`. Commits `2de0abc51`, `0cc0eb28f`, `f55878367`, `554231ac4`. What a future agent must know before touching a card's styles.

## Where card CSS lives now

- One family under `ui/src/components/ui-cards/styles/`: `tokens.css` (every `--uc-*` token, one light and one dark block, the `.ui-card` root), `surfaces.css` (tiers, selection ring, focus outline, the inset square backing, the one-cell state grid, round corners), `chat.css` (the chat mount's frame and the answer bubble), `components.css` (one section per component), `motion.css` (every transition, the two loops, reduced motion). `styles/index.ts` loads them in cascade order for the surface; the chat mount and the answer bubble import `tokens.css`, `surfaces.css` and `chat.css` themselves, so those three are in the chat page's eager CSS and the rest loads with the card chunk.
- `components/cards-b.css`, `styles/cards.css` and `chat/response-card.css` are gone, and with them the `--ucb-` tokens, the `uicb-` and `uic-` classes and the gallery-only token copy in `ui/dev-cards/gallery-b.html`. Both galleries now wear the app's `index.css` and the family.
- `styles/cards.test.ts` is the guard: one token block per theme, no raw hue, un-prefixed app tokens read only in the token blocks, every rule under `.ui-card` (except `html[data-uc-lock]`), each selector once per file, every styled class drawn by a component (no class built from a template string), each shared rule written once, no repeated block of five or more declarations, transitions only in `motion.css`, and the live faults below. Adding a rule that restates another, or a class nothing draws, fails it.

## Rules that bite (each cost a real fault)

- Two classes deep, always. A one-class lane rule (`.uicb-chip`) lost silently to the root's `.ui-card button { font: inherit }` (class plus element) and to Tailwind utilities on equal specificity, so components-b's chips, inputs and buttons were drawn at sizes their own rules did not say, in the merged app, while the lane's own gallery (which never loaded `cards.css`) looked right.
- Never let a `.ui-card` root be an inline-level size container. The answer bubble carried `.ui-card`, whose `container-type: inline-size` sizes an inline box as if empty: 28 px wide, one character per line, in the right-aligned user column on dev-host. `.ui-card.uc-response` sets `container-type: normal`; forcing the old value back in the browser reproduces 28 px exactly.
- A hover rule must not reach a selected item: hover selectors carry `:not([aria-checked="true"])` (tabs `:not([aria-selected="true"])`). The ring vanishing on hover was in DEMO-LOG and came back in the merged components-b CSS because hover had the selected rule's specificity and came later.
- In the dark theme a surface is only visible by its hairline, so a state must never drop the tier's shadow: answered options now dim their text and keep their edge. In the chat the mount's frame is the card's only surface (template roots are Column or FormFlow, never Card), so it sits on the card tier (`ui-card uc-frame`); it was Tailwind `bg-card shadow-sm`, with no hairline in dark.
- The inset square ClearType backing only works under an opaque fill: a translucent thumb (the fan's chooser on the scrim, 92% white) showed it as a lighter rectangle. `--uc-scrim-thumb` is solid white.
- `ui/scripts/eager-graph.mjs` drops CSS (empty loader), so `host/eager-graph.test.ts` cannot see which stylesheets a page loads; the chat's stylesheet imports are pinned in `styles/cards.test.ts` instead.
- Dark `--uc-brand` is the app's indigo accent (`--brand-icon` is not redefined under `.dark`); the demo's dark brand was cyan (the app's dark `--primary`). Open for a design call; brand text and links read low on the dark surface.

## ChoicePicker's answer shape

`components/ChoicePicker.tsx` answers `multipleSelection` with a list and one choice with a string, the type the user-prompt template seeds (`answers.<id>: ""`), so the door's seeded-type check (`runtime/src/ui-cards/accept.ts`) takes the press; it had answered a list for one choice too, which the acceptor refused. A single choice bound to a list keeps answering with a list, because A2UI v0.9.1's ChoicePicker value is a string list and the option-list template seeds its single-choice `selection` as `[]` (`runtime/src/ui-cards/templates/catalogue/option-list.ts:103`): a blanket "string for mutuallyExclusive" would have broken that template's presses the same way. The picker also reads a seeded string, so a user-prompt `default` shows as picked.

## Verifying a visual change to the cards

Shoot both galleries before and after with the lanes' scripts (`ui/dev-cards/gallery-a.shoot.mjs`, and `.local/cards-shots/css-tidy/shoot-b.mjs`, which takes an out directory and must run from the worktree root because it resolves `ui/` from the working directory), keyring-free Chrome, vite from the worktree. Compare pixel by pixel and look at every region that differs, and take a second after-run: `form-step3-*` and `sortable-locked-*` differ between identical runs (captured mid-animation), and the busy spinner's phase always differs. The chat chrome is in neither gallery; render it on gallery A's page (it has the real stylesheets) by injecting the bubble and frame markup, as `.local/cards-shots/css-tidy/after/chat/` shows.

## Duplication left in TypeScript

`shared-b.tsx` still has its own icon map (beside `icons.ts`), its own `useRovingGroup` (beside `roving.ts`) and a second `SuccessTick`; the two field chromes (`FieldShell` in `field.tsx`, `FieldHead` and `FieldChecks` in `shared-b.tsx`) differ in design (a brand asterisk against the word "Required", a danger failing check against a warning one). The stylesheet states their shared parts once; the TypeScript is a follow-up.

## Current retrieval

- an internal note
