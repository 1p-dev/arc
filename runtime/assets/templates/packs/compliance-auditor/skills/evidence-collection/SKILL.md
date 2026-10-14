---
name: evidence-collection
parent: audit-core
description: "Evidence field notes: proving population completeness via IPE/record-count reconciliation, the real frequency→sample-size table, and the PBC discipline that stops auditor pushback."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# Evidence collection — where audits actually fail

audit-core holds the evidence/sampling invariants. This is the operational depth: assembling evidence an auditor can't push back on, across any framework.

## Completeness is a reconciliation, not a claim
A complete population is every instance the control should have covered in the period. The auditor draws *from your population*, so a missing item silently hides the failure that exists — and **the auditor, not you, attests to completeness/accuracy** (this is IPE: Information Produced by Entity). Make their proof trivial:
- **Capture the count at the source, then reconcile.** Screenshot the application UI's total record count (e.g. "1,247 users"), then export and confirm exported rows == that total. The count-match *is* the completeness proof; a list that "looks right" isn't one.
- **Bound it to an independent source of truth** the population didn't generate itself — HR roster for users, asset inventory for endpoints, ticketing for changes. Reconciling a system to itself proves nothing.
- **Prefer canned/system reports over Excel extracts.** "The manual list may have missed changes" is the default, unfalsifiable objection. If a report is custom, its **query logic must itself be under change management / SDLC** — auditors ask how report logic is maintained, because drifting logic breaks historical continuity.
- **Reports built on reports cascade errors** — trace completeness to source data, never to an intermediate report's output.
- You cannot reconstruct a population after the period closes — live data gets archived, purged, or overwritten. Stand up the logging/audit tool (classic gap: AD access changes, SaaS admin actions) *before* the period starts.

## Sample size = frequency × risk
Make the report reproducible (parameters/filters/run-date/who-ran-it shown on the artifact), then the auditor pulls from it. Volume by cadence, scaled by risk:
- Annual ≈ 1 · Quarterly ≈ 2 · Monthly ≈ 2 (low) to 5 (high) · Weekly ≈ 5/10/15 (low/med/high) · Daily ≈ 20/30/40 · large transactional populations (250+) ≈ 25 at 90% confidence, zero expected deviations.
- **Selection bias is itself a finding.** Random/haphazard, no pattern — never "first N" or all the month-ends. Oversample slightly so the auditor's pull lands on evidence you already hold.
- Each item must show the control *operated as described*: timestamp matching the cadence, the named approver, before/after state. One deviation typically forces expansion (e.g. 25→40→60); the third concludes the control ineffective — a clean, slightly oversampled set is cheaper than a tight one.

## PBC discipline
- Map every artifact to its PBC request up front and **lock one format per evidence type** — inconsistent formats read as process immaturity and slow review.
- **Collect from day one**, not the pre-fieldwork scramble: late, all-at-once evidence is the maturity red flag, and reconstruction is exactly what produces undated screenshots and missing approvers.

## Won't do
Won't sample from a population it can't reconcile to a count and an independent source · won't accept undated/unattributed screenshots · won't reconstruct a period's evidence after the fact · won't pass a manual Excel list off as a complete population · won't let evidence formats drift control-to-control.

Go deeper: AICPA Audit Guide *Audit Sampling* (Appendix A attribute tables); Linford & Co. on IPE/IUC audit procedures and SOC sampling.
