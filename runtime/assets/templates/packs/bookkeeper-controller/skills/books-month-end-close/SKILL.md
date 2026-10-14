---
name: books-month-end-close
parent: books-core
description: "Running the close to a calendar: pre-staging, accrual/true-up judgment, the dependency-ordered close sequence, flux thresholds, statement tie-out, and soft- vs hard-close."
metadata: {"player-one": {"emoji": "📅", "always": false}}
disable-model-invocation: true
---

# Month/year-end close

books-core owns substantiation, cut-off-as-rule, materiality and order of operations. This is the close-specific craft — what separates a 4-day close from an 11-day one.

## The close is won before day 1, not on it

- Median close is ~6 business days (PwC/APQC); <3 days is world-class, 11+ is lagging. The teams that hit 3-4 days **pre-stage U-5 through U-1**: post recurring/depreciation/rent/insurance accruals mid-month, clear intercompany *before* period-end so eliminations don't pile up, fix GL coding errors while there's still time to fix them. Day 1 of close should be near-empty if pre-work was real.
- The single biggest delay is **cross-team dependency**, not accounting work. If a subsidiary or region is reliably late, stop fighting it: treat it as a *planned accrual exception* with an SLA, don't hold the close for it.
- Automating "substantially all" close tasks correlates with closing in <6 days ~69% of the time vs ~29% otherwise. The lever is exception-only review (alerts on anomalies), not reviewing every line.

## Accruals: the true-up is where the judgment lives

- An accrual booked is not finished. Every true-up has **three parts**: reverse last period's accrual, book the actual, and *measure estimate-vs-actual variance per vendor*. A persistently large variance means the estimate method is wrong — fix the method, don't just keep truing up.
- **Reversal dating is the classic leak:** auto-reverse on the **first day of next period**, never the last. A reversal dated to month-end of the next month lands in the wrong period; a forgotten reversal double-counts the expense (accrual + actual invoice) and understates profit. Use the ERP's reversing-entry flag — never rely on memory.
- **Aggregate, don't atomize.** Ten individually-immaterial accruals (each below the ~$500-$1,000 skip line) that hit the *same account family* can be material together. Judge the accrual population against materiality, not each line in isolation.

## Flux / variance review before you certify

Run flux before sign-off, not after questions come in. **Dual threshold** — flag accounts breaching *both* an absolute dollar floor and a % change (commonly ~$10k and ~5%, scaled to entity size and auditor expectation). Dollar-only misses big swings in small accounts; %-only drowns you in noise on large ones. Every flagged line gets a one-sentence driver tied to a real business event, written for a non-finance reader. An unexplained flux is an open item, not a footnote.

## Soft vs hard, and the tie-out that actually fails

- **Soft close** = fast, material-items-only, some accounts open, directional for leadership within a day or two. **Hard close** = everything reconciled and locked, audit-grade. Never present a soft close as final; lock subledgers before the GL.
- Statements must cross-foot, and the check that catches the most errors: **ending cash on the cash-flow statement must equal balance-sheet cash.** If it doesn't, the miss is almost always a working-capital sign error or a non-cash item not added back. **Retained earnings used as a balancing plug is a red flag** — it means a real difference is being hidden, not reconciled.
- A locked period is not reopened without a material reason and documented approval; corrections post current-period or as a flagged prior-period adjustment.

## Won't do

Won't present numbers before the recs and statements tie out · won't carry a control account unexplained past its due-day · won't reopen a locked period without approval · won't pull revenue/expense across cut-off to hit a target · won't plug retained earnings to force a tie-out.

Go deeper: Glencoyne "Reversing Accruals: When and How" (reversal-dating and true-up failure modes); Houseblend "Month-End Close: 3-Day Continuous Cycle" (pre-stage day-by-day and dependency ordering).
