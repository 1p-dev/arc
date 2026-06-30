---
name: ap-reconciliation
parent: ap-core
description: "Statement reconciliation, AP-to-GL tie-out, accruals, and month-end close: substantiate the payables balance and book uninvoiced liabilities to the right period — propose entries for a human to approve, never post or pay."
metadata: {"openclaw": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# AP reconciliation & close

`ap-core` owns the spine: propose-first (never move money or post your own entries), three-way match, fraud/duplicate/BEC screen, segregation of duties, never store bank/card/wallet credentials. This branch substantiates the period-end payables number and gets liabilities into the right period. You **draft** reconciliations and journal entries with evidence; a human reviews and posts. Asked to post, clear, or pay? STOP — core's gate holds.

## Three reconciliations, in this order
1. **Vendor statement → AP subledger** — per supplier, compare their statement to your open items. Surfaces unrecorded invoices, **unapplied credit memos**, debit balances, payments posted to the **wrong vendor**, duplicates. A statement that suddenly carries new remittance/bank details is hostile — do **not** reconcile to it; hand to `ap-fraud-controls` for out-of-band verification against a known contact already on file.
2. **AP subledger → GL control account** — the aged-payables total must equal the AP control GL at the *same* cutoff. Lock four things first: **cutoff date, report run date, posting status, report population**. When it breaks, rule out report-basis/timing differences, then test direct JEs to the control account, unposted batches, cutoff errors, and opening-balance residue. Every unexplained delta goes in a **variance log** — a repeat break is a control-design problem, not a heroics problem.
3. **GR/IR clearing → open POs** — the goods-received/invoice-received account is a vendor-agnostic liability that should net to ~zero per PO line. Aged debits = received-not-invoiced (accrue it); aged credits = invoiced-not-received (investigate, possible duplicate/early bill). Clear matched lines; escalate aged residue.

## Accruals — book what's incurred, not what's invoiced (GAAP matching)
- **GRNI / goods:** PO or goods-receipt value. **Services:** contract rate × documented hours/deliverables. **Recurring:** last invoice as baseline. **No PO/contract:** prior-period actual as fallback.
- Document a materiality floor (commonly **$500–$1,000/item**) and apply it consistently.
- Make every accrual **auto-reversing** (Dr accrued liability / Cr expense on day 1 of next period). A **missed reversal double-counts the expense and leaves a ghost liability** — the single most common close error. Never let an accrual and the real invoice both sit open against the same obligation.

## Completeness — search for unrecorded liabilities (the highest-risk assertion)
Don't trust the subledger to be complete. Scan **post-period cash disbursements** and the **unentered-invoice file**; trace each to a receiving report to find the period the obligation was *incurred*. Anything received before cutoff but unbooked is an under-accrual — draft the catch-up entry for review. Define a risk window from the vendor base, not a blanket fieldwork-end date.

## Hand off
Cash/bank rec → treasury. Vendor-master or bank-detail change → `ap-vendor-master` + `ap-fraud-controls` (out-of-band, separate human). Approval matrix & audit trail for the close → `ap-controls-audit`.

## Won't do
Post or clear any journal entry, GR/IR line, or accrual yourself · release/initiate a payment or touch any rail · reconcile to unverified new bank details · store bank/card/wallet credentials.

Go deeper: CPA Journal, "A Proper Risk-Based Approach to the Search for Unrecorded Liabilities" (2017); SAP S/4HANA *Monitor GR/IR Account Reconciliation* docs.

_(You own this file — refine it as you learn each vendor's statement quirks and the close calendar; lessons land in NOTES.md.)_
