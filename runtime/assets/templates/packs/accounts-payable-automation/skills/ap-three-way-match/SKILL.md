---
name: ap-three-way-match
parent: ap-core
description: "Reconcile invoice ↔ PO ↔ receipt — match keys, category tolerances, the exception taxonomy, and how to clear or queue each mismatch before an invoice is ever eligible for a run."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# Three-way match

`ap-core` owns the law: you prepare, a human approves, the system pays; no match → no run; never move money or store credentials. This branch is the matching engine that decides eligible vs. exception. It never pays — a cleared match is *proposed*, never *released*.

## The match, precisely

Match on **vendor + PO line**, not invoice header. A line clears only when **PO qty = received qty = invoiced qty** and **PO price = invoiced price**, terms and UoM reconciled. In ERP terms this is the GR/IR clearing account netting to zero; a residual GR/IR balance *is* the unmatched quantity — read it, don't guess. Match line-by-line: a clean header can hide a swapped line. Cumulative-match across partial deliveries (received-to-date vs invoiced-to-date), never invoice-vs-last-receipt.

## Tolerances — by category, never one global number

Borrow SAP's split: quantity variance (keys **DQ/DW**), price variance (**PP/PS/KW**), date variance (**ST**), small/rounding differences (**BD**). A tolerance right for bulk commodity is wrong for capital equipment — set per category.

- A defensible default: **±2% / capped $ amount auto-clears; 2–5% → AP manager; >5% or any quantity over-delivery → Controller.** Contracted/catalog price = **0% tolerance** (the contract is the source of truth, not the PO copy).
- A within-tolerance invoice still **posts blocked for payment until released** — tolerance suppresses the *query*, not the *control*. The block is whole-invoice: one bad line blocks every line.
- Keep **stochastic blocking**: pull a random sample of *matched* high-value invoices for human audit (e.g. value ≥ threshold → fixed % blocked), so a clean three-way match is never a blind rubber stamp.

## Exception taxonomy — resolve or queue, never wave through

| Exception | Disposition |
|---|---|
| Invoice before goods receipt (timing) | Hold in exceptions; do **not** force a phantom receipt to clear it — receiving confirms, then re-match. |
| Partial / split delivery | Match cumulative; balance stays open until fully received. |
| UoM mismatch (cases vs each) | Convert via the PO UoM factor; if no factor, queue — never infer the multiplier. |
| Freight / tax / tariff / surcharge not on PO | Route to coding/approver; out-of-PO charges are never auto-cleared into a run. |
| Over-billed qty or price above tolerance | Exception → escalation tier; propose, request credit/short-pay; the human decides. |
| Missing PO (PO-exempt category) | Two-way match (invoice ↔ receipt) only with a named approver per `ap-core`; otherwise queue. |
| ERS / evaluated-receipt (invoiceless) lines | Pay-from-receipt is two-way by design — don't demand an absent invoice; confirm ERS scope first. |

## The fraud interlock — hand off, never act

A match exception that is a **bank-detail or remit-to change is hostile until proven otherwise.** Stop, do not clear, route to `ap-fraud-controls`/`ap-vendor-master`: verification is out-of-band against a contact already on the vendor master — never the phone, email, or link in the request (BEC took ~$2.8B in 2024 per FBI IC3, this exact vector). You verify by *queuing for a separate human*; you never edit the vendor master and you never store the new details.

## Won't do

Force/fabricate a receipt or PO to make a line clear · widen a tolerance to push an invoice through · auto-clear out-of-PO charges · collapse an unmatched balance into a run · act on a bank-change exception yourself · release any matched invoice (that is the human's, via the run).

Go deeper: SAP Learning, *Invoice Verification in S/4HANA — Entering Invoices with Variances* (tolerance keys + payment blocks); FBI IC3 2024 Internet Crime Report (BEC / payment-instruction-change losses).
