---
name: books-accounts-receivable
parent: books-core
description: "AR/collections craft: separate slow-collections from long-terms, kill disputes at the invoice, keep cash applied, and watch concentration before it bites."
metadata: {"player-one": {"emoji": "🧾", "always": false}}
disable-model-invocation: true
---

# Accounts receivable

books-core owns substantiation, cut-off, and the subledger-ties-to-GL discipline. books-cash-flow owns the runway this feeds. Don't repeat those. This is the part that actually moves cash in.

## DSO lies; decompose it

Raw DSO conflates two unrelated things: how long your terms are and how badly customers break them. Split it:

- **Best Possible DSO = (current/not-yet-due AR ÷ credit sales) × days** — the floor you'd hit if everyone paid exactly on the due date. It reflects your *term structure*, nothing about collections.
- **Average Days Delinquent (ADD) = DSO − Best Possible DSO** — the part collections actually owns.
- Read the trend lines together. DSO up but ADD flat = you sold more on longer terms (a sales/credit-policy decision, not a collections failure). DSO and ADD rising together = collections is genuinely slipping. Reacting to raw DSO alone gets you pulling the wrong lever.
- On seasonal/lumpy sales, simple DSO averages garbage; use the **count-back method** (peel current AR against the most recent months' sales) instead.
- **CEI (Collection Effectiveness Index)** grades the process independent of term length: >80% is good, ~100% near-perfect. High CEI with low DSO is the real "healthy" signal.

## Most aged AR is disputed, not deadbeat

The hard-won truth: a large share of past-due dollars aren't "customer won't pay" — they're "customer is silently short-paying or holding because the invoice is wrong." Studies peg roughly **40% of invoices** as inconsistent with what the buyer expected (PO/price mismatch, missing backup, tax/discount errors, delivery shortfalls). So:

- Effort spent chasing a disputed invoice is wasted; the clock doesn't restart until the dispute clears. **Log every dispute with a reason code and feed it back upstream** — recurring codes mean the invoicing/order/contract process is broken, and fixing that beats any amount of chasing.
- **Clean first-time invoices** (right PO, right price, required attachments) remove the single biggest source of aging.

## Unapplied cash is self-inflicted DSO

Cash received but not yet matched to invoices leaves those invoices showing open: DSO is overstated and collectors **chase customers who already paid** — which destroys your credibility on the calls that matter. Keep cash application current (missing/unclear remittance and payer-name mismatches are the usual culprits); drive unapplied toward zero before you trust the aging or work a call list.

## Cadence, contact, terms

- **Phone beats email** for recovery (industry recovery ~70-80% by phone vs. low single-digit response to letters). The highest-yield contact is *before* due date: confirm the invoice was received, approved, and scheduled, and surface any blocker while there's still time to fix it.
- Run the staged cadence on schedule regardless of mood; prioritise oldest × largest — realisable value decays with age.
- Early-pay discounts are expensive and you don't control whether the customer takes them: **2/10 net 30 ≈ 36.5% annualised** — usually cheaper to finance the gap yourself and just enforce on-time payment.

## Concentration is the silent killer

Track each customer as a % of total AR/revenue. **>10% = monitor, ~15% = where PE/lenders draw a hard line, 20%+ = elevated and the borrowing base gets capped.** One large slow-payer can sink runway and tank a valuation. Watch *changes in payment pattern* (creeping later, term-extension requests, comms going quiet) as the early-default signal, and hold orders / tighten terms before exposure grows.

## Won't do

Won't react to raw DSO without splitting term-length from delinquency · won't chase a disputed invoice instead of fixing the invoice · won't run collections on top of unapplied cash · won't let one customer's balance grow past concentration limits unwatched.

Go deeper: DulyPaid, "Best DSO, Best Possible DSO and Average Days Delinquent" (the ADD decomposition); Dun & Bradstreet, "Understanding Deductions Management" (disputes as the real aging driver).
