---
date: 2026-11-14
kind: decision
tags: [providers, ui, modal, provider-detail, rename, billing-phrase, surfaces, responsive, radix, gallery]
topic: The provider account detail modal, redesigned (4.0.29)
---

# The provider account detail modal, redesigned (2026-11-14)

Frank asked for the Providers page's account modal to have "the name thing more prominent, and a better design", two columns on a desktop and one on a phone, and then (via the coordinator) for it to drop the old bordered boxes ("they use the old border design, check dev-skills").

What it is now (`ui/src/components/ProviderDetailModal.tsx`, the pieces in `ui/src/components/provider-detail/`):

- **The connection's name is the title** (`ConnectionTitle.tsx`): `text-xl`, renamed in place. A transparent button laid over the heading (with the pencil inside its area) opens an `Input` holding the name; Enter or Save saves, Escape or Cancel leaves it as it was (the two buttons are words, not a tick and a cross, since a cross beside the dialog's own close read as two closes; on a phone they wrap under the field), an empty name removes the operator's own. The default name is the page's (ProvidersSection passes `defaultName`, the row's "OpenAI API key"), and the field shows it as its placeholder. The heading stays a plain `h2` so the dialog keeps the name as its accessible name; the button is named "Rename connection". Focus goes back to that button when the field closes. Beneath the title: the provider's name (only when the title is the operator's own name), the email or key preview, the kind tag and the plan chip. The small "Connection name" row in the Account table is gone.
- **Two columns** decided by a size container on the scrolling body (`[container-name:provider-detail]`, two columns from 44rem of it), not by the viewport (ui-responsive). Left: what the account does (Usage, then Billing). Right: what it is (Account, Organisation, Identifiers, Region, Credential, Other, then "About <provider>": terms note, service status, the provider's pages; then "last synced"). The dialog is 54rem wide when it has both columns and 34rem when it has only facts, so a key with nothing to meter is not a wide empty frame. Whether there is usage is known before layout because `WithAccountUsage` hands the snapshot to a render function (the usage hook still runs only when a caller passes a profile id).
- **Surfaces:** every section is `SubsectionHeader` over one `SECTION_LIST_CLASS` card (surface tier, `divide-border` rows), facts as `dl` rows. The dialog is the floating tier with 20px corners, no border, on the page tone, with its own 32px round close (`PANEL_BAND_BUTTON` + `ShellTouchReach`). No `border-b` under the header.
- **Billing:** the shared `BillingChip` and phrase replace the catalogue's free-text "Billing:" note wherever the page has the account's Used for answer (`providers.usedFor`): ProvidersSection passes `uses={usedFor[id]?.rows}` and `billing-lines.ts` groups the rows by phrase. One phrase shows the chip with its meaning (`BILLING_MEANINGS`); several show a chip per phrase naming its uses ("Chat and reading PDFs"). Without an answer (an environment key, a keyless endpoint, the header's usage chips) the catalogue note leads the Billing card instead. Claude's rate tier, extra usage, billing type and application moved from the old "Usage & billing" table into this card, with "On a plan".
- A keyless endpoint's credential now says "No key (a keyless endpoint)" instead of "API key".
- The modal never had Test, Refresh, Sign in or Remove: those live on the Providers row (`accountRowParts` in ProvidersSection), and this change did not add them.

## Gotcha: Escape in a field inside a Radix dialog

Radix's `DismissableLayer` listens for Escape on the document in the capture phase, so `onEscapeKeyDown` on `DialogContent` runs before the field's own `onKeyDown`, and `stopPropagation` in the field cannot stop the dialog closing. An inline editor in a dialog claims Escape there: the modal holds the editing state and its `onEscapeKeyDown` calls `preventDefault()` and closes the editor (`ProviderDetailModal.tsx`; pinned by `provider-detail-account-name.test.tsx`, "Escape leaves the field as it was and keeps the dialog open").

## Checking it

`ui/dev-cards/gallery-provider-detail.html` renders the real ProvidersSection over a fake gateway (Claude Max named "Work" with three meters, ChatGPT Plus with extra usage, an OpenAI API key, SuperGrok, a keyless Ollama endpoint); `gallery-provider-detail.shoot.mjs` opens each row's details at 1280 and 390 px in both themes, shoots the rename field, checks Escape, and logs the dialog's width, column count, sideways scroll and touch targets under 44 px.

## Follow-up the same day: a line under every heading, and a refresh on Usage

- Frank: "add some minor subtitle to account so it balances out with the panel on the left". Every section now carries one quiet line under its heading (`GROUP_LINES` and the Account and Credential lines in `account-facts.ts`, Billing's and About's in their components, Usage's in `AccountUsage.tsx`), so the two columns' heading blocks are the same height and their first cards start level; `DetailSection` requires the `description`. The shooter logs each column's first card top (`firstCardTops`).
- Frank: "and can we have a refresh button on the usage panel". A 32px round "Refresh usage" button stands at the right end of the Usage heading's line, laid over it so it adds no height. It is the header provider panel's usage refresh, `useProviderUsage().refetch` (a forced `usage.status`), passed down by `WithAccountUsage`; it spins and is disabled while a read is in flight (the store's `refreshing` or the account snapshot's own). The Providers row's Refresh is a different thing (`onboard.oauth.refresh`, the sign-in's token), so it was not reused. When the read fails, the Usage line stays "Last known figures: the latest refresh did not get through", now with the runtime's reason (the snapshot's `refreshIssue.message`, else the store's error). An account with no usage has no Usage section, so no button.
