> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# cards-design-align: the live cards brought to the agreed design, and the rules a future agent needs (2026-10-08)

Lane `cards-design-align` of the UI cards build (an internal plan, status section of 2026-10-08), on `lane/cards-design-align` from `sdui-stage1` at `185f27ebc`. Commits `0c424390e`, `8a255ef10`, `fe7a086e8`, `4a367d5c2`, `2be21fc54`, `7d56e7f11`, `280d36b68`, `3a0947f42`. Screenshots under `.local/cards-shots/design-align/`.

## What the cards look like now, and where each fact lives

- The page tone and the tiers belong to the app: `ui/src/index.css` has `--page` (light `220 14% 96%`, dark the background) and `--shadow-surface`, `--shadow-raised`, `--shadow-floating` with Family's values in both themes. Tailwind has `bg-page`. Only the chat page wears the tone (`ui/src/pages/Index.tsx`, one class), so a card reads as a white surface lifted off an off-tone page. The card tokens read the tiers (`--uc-sh-surface: var(--shadow-surface)`) instead of restating them. dev-skills ui-surfaces and ui-motion now describe the Family recipe; they used to describe a ring plus a tight shadow, which contradicted the operator's pick (DECISIONS 29).
- The answered tag is the chat frame's, drawn top right in the card's head (`styles/chat.css`), never by a component. FormFlow and ChoiceCards no longer draw one. A settled card's heading keeps 112 px of room; a card without a heading gives the tag its own line.
- The host tells components how a card was settled through the S8 contract: `answered` (the action that answered it, `true` when no thread row names it) and `sending` (the action on its way, then the pending answer). The mount reads the answering action from the thread (`chat/transcript.ts`, `lastCardAction`). A Button whose action answered shows the tick and "Done" in the success fill; every other Button fades out and is not drawn at all on a card answered at load; FormFlow's Back and Skip leave. With `answered: true` no button stays.
- The mount's footer row is gone unless a press is refused; the pressed button carries the spinner. The footer div stays as an empty `role="status"` region (no class, no height) so the press and a refusal are announced.
- The entrance plays once per page: `chat/arrival.ts` remembers the cards drawn (by tool call id and card id); any later mount is at rest. Before, any card created after page load replayed its 240 ms entrance on every remount (seen on dev-host when coming back to a chat inside the app).
- One field design, `components/field.tsx` (`FieldShell`): label with a brand asterisk, the control, the help line under it, failing checks in the danger tone with the circle alert inside an always-present `role="status"` region that is absolutely placed while empty. ConfirmField, KeyValueField and VaultField use it; the word "Required" and the warning-toned check are gone.
- Icons: `components/icons.ts` owns the catalogue glyphs (`iconFor`, allow-listed by the canon) and the chrome-only ones (lock, grip, audio controls, image-off) behind `ChromeIcon`. A name a card chose must go through `iconFor` or the catalogue `Icon` component, never `ChromeIcon` (ChoiceCards' option icon used the chrome map and could have drawn the reserved lock). Roving focus is `roving.ts` only, the tick is Button's `SuccessTick`, the springs are `motion.ts`'s. `shared-b.tsx` keeps only the measured box, the media source check, the audio clock and the live region; `components/imports-b.test.ts` pins that.
- The soft tones are opaque (`color-mix(in srgb, <hue> N%, var(--uc-surface))`), because the inset square ClearType backing under a translucent fill doubles the tint: every toned badge drew a darker rectangle in its middle (measured 231,240,254 at the ends against 210,226,253). The vault badge and the bubble's chip now carry the backing too.
- Dark `--uc-brand` is `hsl(var(--primary))` (cyan), as the demo.
- Every template seeds a single choice as `""` and several as `[]` (option-list was `[]` for one); ChoicePicker answers in the seeded shape.

## How to see a UI change on dev-host without deploying

`.local/cards-shots/design-align/shoot-dev-host.mjs --dist <vite build>` serves a local build for `https://<dev-host-host>` through Playwright routes (documents and `/assets/` only, service workers blocked) in the live lane's paired profile, under the `browser-dev-host-live` lock. Build with the host's variables (`VITE_AUTH_MODE=sidecar`, `VITE_PLAYER_ONE_AUTH_URL`, `VITE_SIDECAR_URL`, `VITE_SITE_URL` = `https://<dev-host-host>`; `npx vite build --outDir <dir>` takes about 70 s). Chrome must run with `--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights`: dev-host resolves to a private address, and without the flag the fulfilled page's WebSocket fails with `ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS` and the app shows "Your installation is briefly away". A local build of the deployed sha reproduces dev-host's exact bundle hash, a quick check that the route is honest.

## Gotchas

- jsdom never completes a Motion exit animation inside the chat mount (`chat/UiCardEntry.test.tsx`), although the same exit completes in a bare render and in Chrome. Leaving and crossfading copies are now `aria-hidden` and out of the tab order from the moment they start leaving (`useIsPresent` in `components/Button.tsx`), which is correct for assistive technology and keeps role queries honest; test removal itself in a bare component test.
- `git stash` is one list for every worktree of the repo, and other lanes' stashes sit on it; a `stash pop` can take another lane's work. Copy files aside instead.
- A kill loop over `pgrep -f '<pattern>'` killed its own shell because the pattern was in the shell's command line (AGENTS.md warns of exactly this). Match with `ps -eo pid,args | grep '[v]ite --port 3313'`.

## Open

The answer bubble's design (live divergence 2), a reload forgetting the answer (live fault 3) and the runtime refusing "Change answer" (live fault 2) were not on this lane's list. The replay "when a later turn starts" did not reproduce today in a two-turn chat; the remount on returning to a chat did, and the fix covers every remount. ClearType on the new backings needs a headed Windows check.

## Current retrieval

- an internal note
- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
