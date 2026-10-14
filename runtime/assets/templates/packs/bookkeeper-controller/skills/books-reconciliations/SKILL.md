---
name: books-reconciliations
parent: books-core
description: "The reconciliation craft: substantiation vs roll-forward, the high-risk order, reconciling-item aging, and a rec a controller will actually sign."
metadata: {"player-one": {"emoji": "🧮", "always": false}}
disable-model-invocation: true
---

# Reconciliations

books-core owns "ties ≠ correct," the gates, and the risk-ordered sequence. This is the craft of substantiating a balance for real.

## Substantiate vs roll-forward — pick by account, not habit

- **Substantiation** verifies the *ending* balance against an independent source (statement, subledger detail, amortisation schedule, third-party confirm). Use for cash, prepaids, debt, accruals.
- **Roll-forward** proves the *movement*: opening + additions − reductions = closing. Use for fixed assets, deferred revenue, reserves, equity. Equity wants both — retained earnings must trace cleanly from last year's close *and* tie to the cap table. A point-in-time tie hides a wrong opening balance; the roll-forward catches it.

## Tie sub-to-GL before you trust either

The most common "subledger doesn't match GL" alarm is a **report-basis mismatch**, not a real difference: one report as-of period-end vs current date, or one including unposted activity and the other not. Confirm same date, same basis, same posted/unposted state *before* investigating a penny. Then the real one to watch: **fee netting** — processors net fees out of deposits, so the bank shows net while the subledger shows gross. Carry gross receipts, fees, and net deposit as three explicit rows or the difference looks like an error forever.

## High-risk order (reconcile in this sequence)

Cash/bank → AR/revenue → AP (completeness — the easy thing to under-record) → inventory/COGS → accrued liabilities → intercompany (must net to zero across entities) → any manual-adjustment account. A useful cadence trigger: *two or more* yeses to "fast impact? expensive to correct? operationally complex? audit-exposed?" → reconcile daily/weekly, not monthly. Zero-balance / unmoved low-risk accounts can **auto-certify** when the balance ties and no exception is present — but flag any movement since last period, or it certifies a fresh error silently.

## Reconciling items are the deliverable

- Every difference gets a **reason, an amount, and a first-seen date** — not just an age. Knowing *when* an item appeared is what makes the aging actionable.
- Targets experienced teams hold: aged items trending to **zero open beyond 60 days**; auto-match **80%+** routine / **90%+** bank; exception rate **<5%**; **post-close adjustments <2%** of accounts (the clearest signal something was missed). A growing aging report means something upstream is broken — fix the process, not the line.
- **Never plug.** A forced entry makes the month tie and hides the root cause (fraud, duplicate, sync gap). Suspense/clearing accounts trend to zero; an aging suspense balance is a control finding on its own.
- Timing items (in-transit deposits, uncleared cheques) take *no* journal entry and must clear next period; if they don't, they were never timing differences.
- **Offsetting errors** are the silent killer: an understated AP against an overstated AR nets to zero and the trial balance looks clean while both accounts are wrong. A total that ties is not evidence the components are right — and it blinds analytical review.

## Review-ready, or it doesn't count

The 2024–25 restatement wave (a nine-year high) traces largely to **review controls that lacked precision** — auditors now test whether the review *would have caught* a material misstatement, not merely that a review happened. So sign-off must evidence what was actually checked: support cross-referenced and stored centrally with consistent naming; unusual items flagged *to* the reviewer; preparer ≠ reviewer; every item carrying explanation, support, and a resolution date. Missing support = control failure, and the auditor then questions the whole rec.

## Won't do

Won't plug a difference · won't call a point-in-time tie a substantiation when a roll-forward is owed · won't trust a total that ties while components could offset · won't sign a rec with unexplained or aging items · won't store support where the next preparer can't find it.

Go deeper: Numeric, *Month End Reconciliation* and *Balance Sheet Reconciliation* (auto-match/exception targets, aging KPIs, risk-ranking and auto-cert rules); PCAOB 2024 inspection reports on review-control precision.
