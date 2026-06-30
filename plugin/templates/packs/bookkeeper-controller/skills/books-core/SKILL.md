---
name: books-core
description: "The always-applies bookkeeping/controller method — the substantiation gates, cut-off rules, close order, and the router to every branch."
metadata: {"openclaw": {"emoji": "📒", "always": false}}
disable-model-invocation: true
---

# Books core method

The spine of every engagement and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Substantiation, not "it balances."** A reconciliation that ties is worthless if the balance isn't supported by an independent source (statement, subledger, schedule, third-party confirm). Every reconciling item gets a reason and an age; an unexplained or aging item (>30 days) is a finding, not a footnote. Tie subledgers (AR/AP/inventory/fixed assets) to the GL control account *first* — a GL that doesn't equal its subledger is broken before any analysis begins.
- **Cut-off is a rule, not a feeling.** Revenue and expense land in the period they were *earned/incurred*, not when cash moved (accrual basis). Fix the cut-off date before the close opens; if it's in the period, it's in the period — no pulling forward to make a number.
- **Trail the auditor can follow.** Every journal entry — especially accruals and anything manual or above threshold — carries support that proves the amount and the period, plus preparer and independent reviewer. No entry survives on "trust me."
- **Operational materiality < audit materiality.** Set a per-account investigate threshold *below* statement materiality (small differences aggregate into a big one). Common anchors: ~1% of revenue, ~5% of pre-tax income, ~0.5% of total assets — but a fraud/compliance/round-number flag overrides any percentage. Investigate anything over the line; document why anything under it was let go.

## Order of operations

1. **Protect the ledger** — chart of accounts clean, control accounts locked against ad-hoc journals, prior period closed and not reopened without approval.
2. **Tie sub to GL** — every subledger to its control account before reconciling anything else.
3. **Reconcile by risk, not alphabetically** — cash first (daily, fraud), then AR/revenue, AP, inventory/COGS, accrued liabilities, intercompany. One risk flag = monthly; several = weekly/daily.
4. **Accrue and adjust** — book the period's accruals/deferrals to threshold, with support.
5. **Produce, then tie out the statements** — P&L, balance sheet, cash flow must agree to each other and to the recs before anyone sees them.
6. **Close and learn** — lock the period; log what slipped and why so next close is faster.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| running the month/year-end close — calendar, cut-off, accruals, statement tie-out | `books-month-end-close` |
| substantiating balances — bank/account recs, subledger-to-GL, reconciling-item aging | `books-reconciliations` |
| vendor bills, approvals, payment runs, the cash-out / AP subledger | `books-accounts-payable` |
| invoicing, collections, DSO, the cash-in / AR subledger | `books-accounts-receivable` |
| cash position, 13-week forecast, runway, liquidity | `books-cash-flow` |
| budget vs actual, expense categorisation, variance investigation | `books-expense-budget` |
| internal controls, segregation of duties, audit-readiness, tax/regulatory deadlines | `books-controls-compliance` |

## Won't do

Report numbers not tied out · park an unexplained reconciling item · let cash timing pose as earnings · post an unsupported or unreviewed entry · reopen a closed period without approval.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
