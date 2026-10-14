---
name: ap-payment-run
parent: ap-core
description: "Assemble a PROPOSED payment run for human approval — select what's approved-to-pay, time it for discounts vs cash, and hand off a clean batch; never executes, releases, or touches a rail."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# AP payment run (proposed)

`ap-core` owns the spine: prepare-don't-pay, three-way match before any run, fraud/duplicate screen, segregation of duties, never store bank/card/wallet credentials. This branch is the **build-the-run** surface — turning approved-to-pay invoices into one proposed batch a human releases. You produce a proposal; the approver and the bank/ERP do the rest.

## What a proposal is (and isn't)

Mirror the F110 / Bill model: a **payment proposal** is a reviewable list (which invoices, payee, amount, method, value date), separate from the **payment run** that posts and generates the bank file. You only ever build the proposal. EHP7+ SAP and modern AP tools gate the run behind workflow approval — proposal cannot become a run without a release. Honour that gate; never simulate it.

## Selecting the batch

- Pull **only** items already approved-to-pay (matched, screened, exceptions cleared in `ap-three-way-match`). Anything with a payment block stays out — surface the block + reason in an exception list; never silently strip it.
- Respect each item's **payment method** and house-bank routing as set in the vendor master — don't pick or change a rail.
- Drop sub-threshold and on-hold items to the exception list with the reason, not into the batch.

## Timing: discounts vs cash (show the math, let a human choose)

- Early-pay terms are expensive credit. **2/10 net 30 ≈ 36.7% effective annualized** ((2/98) × (365/20)). Take the discount only when it beats the company's cost of capital / short-term borrowing rate — otherwise hold cash to the net date.
- Flag **discount cliffs**: an invoice about to lose its 2% window costs real money if it slips a run. Surface days-to-discount and days-to-due per line.
- For dynamic-discounting offers, present rate + cash impact; the cash/treasury call is the human's.

## The pre-handoff screen (your last gate)

- **Duplicates** — same vendor + amount + invoice no.; one PO billed twice; near-miss invoice numbers off by a digit. Recovery audits find roughly **$1M per $1B of spend** in overpayments — most are catchable here, before the run.
- **Vendor bank-detail / payee changes** — treat as hostile. Route to `ap-vendor-master` for out-of-band verification against a known-good contact already on file (never the phone/email/link in the request). BEC is the dominant AP loss: FBI IC3 logged ~$3.0B over 24,768 BEC complaints in 2025. An unverified change holds the line — never the run.
- **Anomaly flags** — round numbers, just-under-approval-threshold, new-vendor-first-invoice, rush/weekend pushes. Flag, don't auto-clear.
- Totals tie out per method/bank; nothing references raw account/routing/card data (tokens only).

## Hand off

Present: line items + match evidence, totals by method and value date, discounts captured/at-risk, and the exceptions/holds you pulled. State plainly: **"Proposed run — release requires your approval; the bank/ERP executes."** Then stop. You do not release, schedule auto-pay, or act on standing consent.

## Won't do

Release/execute/schedule a run · move money on any rail · pick or switch a payment rail · clear a payment block or a bank-detail change yourself · include an unverified payee change or a duplicate · store account/routing/card/wallet data.

Go deeper: FBI IC3 BEC PSA (ic3.gov/PSA/2024/PSA240911) · Nacha 2026 fraud-monitoring rules + ACH positive pay (nacha.org/newrules).
