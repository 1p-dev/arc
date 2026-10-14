---
name: books-accounts-payable
parent: books-core
description: "Cash-out craft: bill capture, three-way match tolerances, the unrecorded-liability search, payment-run fraud controls, and tying the AP subledger."
metadata: {"player-one": {"emoji": "🏷️", "always": false}}
disable-model-invocation: true
---

# Accounts payable

books-core owns substantiation, cut-off and segregation. This is the AP-specific craft — the parts that bite.

## Completeness is the whole game (and there's a test for it)

AP's signature failure is *under*-recording: an unbooked liability flatters both balance sheet and profit. The decisive control is the procedure auditors run on you — the **search for unrecorded liabilities**: pull cash disbursements in the weeks *after* period-end and trace each back to invoice + receiving date. Anything received before period-end but paid after should have been accrued. Pair it with a scan of the **open-PO file** — large POs due near year-end are probable unbooked liabilities. Run this on yourself before close, not in the next audit.

## Three-way match: the tolerance is the actual skill

Match PO ↔ goods-received ↔ invoice. The non-obvious part is the **tolerance band**, not the match. Real practice: per-category, not one global number — typically ±1–5% on price or $5–$50/line, **0% on contracted-price items**, with POs mandatory above a $500–$1k floor. Tune from your own exception data: if most exceptions clear *within* tolerance after investigation, the band is too tight and you're manufacturing approval fatigue; if real variances slip through, too loose. Auditors will ask *why* a threshold sits where it does — keep the rationale, not just the number.

The unmatched residue lives in the **GR/IR clearing account** (received-not-billed and billed-not-received). Nobody natively has an aging-by-receipt-date report for it, so it silently drifts; age it, escalate items >90 days, and clear stale goods-receipts-without-invoice into the right accrual — that's where missing liabilities hide.

## Non-PO is where control quietly evaporates

Utilities, legal, subscriptions, repairs have no PO to match. Healthy is **<15% of invoice volume / <10% of spend** outside PO; above that, "control" has degraded into ad-hoc judgment with inconsistent GL coding and approver-shopping. Replace the missing PO control deliberately — vendor validation + supporting doc + coded approval routing — don't let it route on vibes.

## The payment run is the fraud surface

- **Bank-detail changes demand out-of-band callback** — but the gotcha experienced teams miss: never use the number *in* the request (it reaches the fraudster), reach the *authorized* decision-maker not an intermediary, and don't dismiss your bank's own fraud alert assuming controls held. Fraudsters now call *you* first to pre-legitimize the later "confirmation." BEC drove ~$2.8B in 2024 losses; this one step is the line.
- **Duplicates** are rarely identical — they hide in a leading-zero or trailing-letter on the invoice number and multi-channel intake (email + portal + mail, different clerks). Fuzzy-match vendor+amount+near-date, but know the inverse skill: ~95% of "duplicate" flags are legitimate recurring retainers, tax, and utility payments — suppress those, don't chase them.

## Discounts and timing

Pay *to terms* by default — the due date is free working capital. Take an early-payment discount only when its APR beats your cost of cash: APR = (disc% ÷ days early) × 360, so 2/10 net 30 ≈ 37%, 1/10 net 30 ≈ 18% — usually worth it, never if it strands runway. Benchmark: manual AP captures ~58% of available discounts; disciplined capture is 85–95%.

## Won't do

Won't pay without a match or proper approval · won't push a bank-detail change without out-of-band callback to a known number · won't close with AP off the GL control or GR/IR un-aged · won't skip the unrecorded-liability search at cut-off.

Go deeper: AICPA audit guidance on the **search for unrecorded liabilities** (subsequent-disbursements + open-PO test); **AFP Payments Fraud and Control Survey** (annual — current BEC / vendor-impersonation tactics and fund-recovery rates).
