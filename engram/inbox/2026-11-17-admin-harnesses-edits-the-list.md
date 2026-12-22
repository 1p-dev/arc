---
date: 2026-11-17
kind: decision
tags: [ui, admin, admin-harnesses, harnesses, harness-pool, harness_pools, add-account, remove, reorder, billing-yes, ask-once-dialog, joined-by-itself, needs-ok, permission-card, harness-pool-card, ui-harnesses, gallery]
topic: Admin > Harnesses edits each harness's own list of accounts, and the chat draws the harness-pool card
---

# Admin > Harnesses edits the list (2026-11-17)

Frank: accounts get into a harness's list by the operator ("anything can be put if the user decides to", the provider family's plan accounts by themselves), and an agent tool manages them too. The runtime half landed in `51a88ce0a1..34bf65232a` (`harnesses.pool.get` with `list` and `addable`, `.add`, `.remove`, `.order`, the `harness_pools` tool and the `harness-pool` card kind). This is the page half, on Sonnet at extra-high effort, to `.local/arc-build/harnesses-pool-ui-brief.md`. Design skills used: router-design, ui-design, ui-tokens, ui-components, ui-surfaces, ui-responsive, ui-motion and accessibility.

## What the page does now

- **One list, in try order** (`HarnessAccountsSection`, from `view.list`), drawn by the shared `RoutingList` with `line={false}` and `plainWhenAlone`: the grip drags (Pointer Events) or opens the menu (Move earlier or later in the order, Alt with the arrows), exactly as the routing lists do. A move is optimistic, sent as the whole order (`harnesses.pool.order`), and put back with a toast when refused; the pool is read again after every write (`use-pool-edits.ts`). The one line over the list says accounts are tried in this order and a cooling one last; a cooling row keeps its place and says "Tried last until it is back".
- **A row** (`pool-rows.tsx`, `PoolRowParts.tsx`): logo, name (the account's own, else the provider's, the provider under it when it has its own name), the billing chip, a state chip (red Cooling 2h 44m with Clear cooldown only for a usage limit's reason, Turned off, Signed out, Needs your OK) and one status line: Ready, why it is cooling, Joined by itself (a family plan account, in the list without being added), "You allowed it on 17 Nov" for a billing account with its yes, sessions on it. A row whose provider no model of the harness names says its models do not come from that provider. Parked, signed-out and needs-ok rows are greyed with what mends them.
- **Add account** (`AddPoolAccount.tsx`, `ResponsivePopover`: a popover, a sheet on a phone): every `addable`, any provider's, plan accounts first, each with its chip. A plan account goes in at once at the end; one that can bill (`needsYes`: `canBill` or a phrase that can cost) opens `BillingConfirmDialog` and is added only on **Add to Claude Code**. The page's own `harnesses.pool.add` IS the operator's yes (the runtime records `via: "page"`), so nothing is sent before the confirm, Escape or Not now sends nothing, and `phrase` rides every add. A `changed` refusal reads the pool again and opens the dialog again with the phrase the runtime named. **Allow** on a Needs your OK row opens the same dialog and adds it where it stands.
- **Remove** is in a row's menu, no confirm; the toast says it stays out until added back, and it shows in Add account again.
- **Connect or rename accounts** (was Manage accounts) links to Accounts: it connects, renames and turns off; it does not decide this list.
- **The shared dialog** got an optional `copy` (title, first and last paragraph, No button). Its defaults are unchanged for every other caller; the words for this use live in `lib/harness-pool-copy.ts`, which the card reads too, so the page's dialog and the chat card say the same sentence.
- **The chat card** (`harness-pool-change.ts`, `HarnessPoolTerms.tsx`, `PermissionRequestCard.tsx`): the provider's logo, the account with its chip, where it goes, the dialog's billing sentence, **Allow** and **Not now**. The biller is `providerDisplayName` (Claude, ChatGPT), as the page's dialog names it. A change the build cannot read falls back to the plain question with Approve and No.

## Things that bit

- `useHarnessPool` kept one read counter for all harnesses: a list edit finishing on the tab the page had just left read that tab's pool again, which made the new tab's first read stale (up to 15 s of skeleton). The ids are per harness now, and `reload` resolves true when the runtime answered, so a write knows whether to drop its held order.
- The held order after a successful write stays on screen when the read after it fails, and goes at the next read (`use-pool-edits.ts`), so a failed read never snaps the list back.
- The runtime answers a refused edit with an error frame whose **payload** is `{ code, phrase }` (the message is in `error`): `editPool` reads both and throws `HarnessPoolEditError`.
- The routing list's rows wrap their right-hand cluster under the name on a phone; a long status line under it is the house behaviour, not a bug. An inline text link under 44 px fails the gallery's touch check: the "Open Accounts" mend on a parked or signed-out row is a button.
- jsdom needs `PointerEvent` stubbed as `MouseEvent` for Radix menus to open on a press (`vi.stubGlobal`), and the test runtime has to be stateful for the order test (an order or a remove changes what the next `harnesses.pool.get` answers).

## Checks

Tests: `harness-pool.test.ts` (the writes and their refusals), `harness-pool-hook.test.tsx` (per-harness reads), `admin-harnesses-page.test.tsx` (rows, Add, the dialog before any write, Allow, Remove, reorder and rollback), `HarnessPoolTerms.test.tsx` and `permission-request-card-harness-pool.test.tsx`, `routing-shared-pieces.test.tsx` (the dialog's `copy`). Gallery: `ui/dev-cards/gallery-admin-harnesses.{tsx,shoot.mjs}` with a fake gateway that refuses what the runtime refuses; the shooter presses every control at 1280 and 390 (coarse pointer) in both themes and checks the writes received, 44 px targets and sideways scroll. Shots: `.local/arc-build/harnesses-pool-ui-shots/`.
