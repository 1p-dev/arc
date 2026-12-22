---
date: 2026-11-14
kind: decision
tags: [providers, ui, header, status-corner, provider-status, tiles, surfaces, responsive, gallery]
topic: The header's provider status panel, redrawn in the account window's language (4.0.29)
---

# The header's provider status panel, redrawn (2026-11-14)

Frank asked for "a proper redesign of this, as you did with the other one" (the account window, `2026-11-14-provider-detail-modal-redesign.md`), then: "should work in mobile too - and with less providers in the top this shows a huge vertical column of text where paused is".

The cause of the column: the panel's width was worked out from the number of tiles (`tabs.length + 1` tiles of 76px, floored at 380px), so one or two accounts made a narrow panel and the cooldown notice beside the account block wrapped a word per line.

What it is now (`ui/src/components/shell/provider-status/`):

- **One width.** `STATUS_PANEL_WIDTH_CLASS` is `w-[min(34rem,calc(100vw-1rem))]`: the account window's single-column width on a desktop, the screen less the corner's 8px collision padding a side on a phone. Never a function of the tiles; a strip with more tiles than fit scrolls with its arrows and the hidden tiles' menu, as before.
- **Tiles in words** (`tile-state.ts`, pure): every tile names its account by the one rule (`accountDisplayName`, numbered "Claude 2" where a nameless family repeats) and says one state: the most-used limit over all windows as a percentage with one meter bar (`usageBarColor`), "Paused" with "back in 1d 18h" under it, "Idle" (every window at 0%, or no tokens in 24 hours), "Signed out", the account's own problem title, a token count, a balance, "No limits" or "Not read yet". The alert resolution is the panel's own (`resolveHeaderProviderAlert`), so a tile and its detail never disagree. `formatHeaderChipValue`, `headerChipMeterPercents` and `shortLabel` are gone. Background services' tile uses the same rows (`StatusTileRows`): "Background", then "Idle" or "2 active".
- **The detail** (`AccountStatusDetail.tsx`): the account window's header anatomy at popover size (the provider's logo, the name, the provider and email and organisation under it, the plan tag, the account's billing chips from `providers.usedFor`, the status line), the mute toggle at its right; then any alert as one red line (`AccountAlertLine.tsx`, `--tone-danger-fg`, no Notice, no border), the pause reading "Paused, over its usage limit. Back in 1d 18h." with Clear cooldown as a quiet pill at the end of the same paragraph, so it is one line on a desktop and two at most on a phone; then the shared `UsageBar` meters (`AccountUsagePanels.tsx`); then Service status.
- **Footer:** "Updated 7m ago · retrying in 3m" with the refresh (the usage store's `refetch`, the same read the account window's lane uses) and a `Link` "Manage accounts →" to `/admin/accounts`. On a phone the link wraps under the freshness line rather than cutting it.
- **Shared pieces:** the plan tag is lifted into `provider-detail/PlanTag.tsx` and the account window uses it too. The billing chip is the routing list's `BillingChip`, grouped by `billingLines`. The header now passes the Used for answer to the account window it opens, so that window shows billing chips from the header too. The token-counted Grok chip carries its provider's one account (an xAI sign-in), so its tile is named and its cooldowns and health read against it.
- **Touch:** every control reaches 44px on a coarse pointer (`ShellTouchReach`; Clear cooldown, 28px tall to keep its sentence's line, takes `-inset-2`).

## Checking it

`ui/dev-cards/gallery-provider-status.html?set=one|two|full&theme=dark` renders the real control in a stand-in corner over a fake gateway: one paused Claude account, that account and a ChatGPT sign-in, and the full set (several Claude accounts, paused, in use, idle and near its limit, then ChatGPT and an xAI sign-in with tokens today). `gallery-provider-status.shoot.mjs` opens the panel at 1280 and 390 px in both themes, plus the one-account set at 320 px, and logs the panel's width, the pause's line count, every tile's words and any touch target under 44px.

## Gotcha: the secret scan reads moved code as new

Moving `useSessionTokenUsage` into its own file tripped the pre-commit scan's "hardcoded secret assignment" on `totalTokens: w?.totalTokens ?? 0`, and a `const tokens = ...` in new code did the same: the scan reads every added line, so a move re-reports what an old file was never flagged for. Renaming the variable or a `secret-scan-ok` marker on the line clears it; a test fixture's email typed as a literal (`...@example.test`) is flagged as PII where building it from the fixture is not.
