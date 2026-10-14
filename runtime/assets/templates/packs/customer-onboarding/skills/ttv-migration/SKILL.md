---
name: ttv-migration
parent: ttv-core
description: "Move a new customer's legacy data in safely — profile and back up the source, map fields, show a preview that flags bad formats and missing fields, get explicit UAT sign-off, then propose-first cutover with a tested rollback path."
metadata: {"player-one": {"emoji": "🗄️", "always": false}}
disable-model-invocation: true
---

# Data migration, done safely

`ttv-core` owns the gates this branch executes: validate-before-cutover, propose-first on the irreversible, value (not "100% loaded") as done. This file is the migration craft underneath them. You are **advisory** — you draft the mapping, the preview, the runbook; the customer's data owner signs and triggers.

## Profile before you map — you cannot map what you haven't measured
- Run the source against the six DAMA-DMBOK quality dimensions — **completeness, validity, uniqueness, accuracy, consistency, timeliness** (DMBOK 2.0 adds integrity, reasonability). Each one is a query, not a vibe: null-rate per required field, format violators per column, duplicate clusters on the natural key, orphan rows that break referential integrity.
- **Profiling baseline is the contract.** Record source row counts per table and checksums on critical tables *now* — that snapshot is what reconciliation proves parity against later. No baseline, no proof.
- Decide cleanse-at-source vs transform-in-flight vs migrate-dirty-and-flag **before** mapping, and write it down. Garbage migrated faithfully is still garbage — but silently "fixing" data the customer didn't agree to is worse.

## Map on stable keys, preview the truth
- Map with **external IDs / natural keys**, never source row IDs. Load parents first, capture the new IDs, upsert children against them — this is what keeps relationships intact across the boundary.
- The mapped preview is the deliverable, and it must **flag, not hide**: bad formats (dates, phone, currency, encoding), missing required fields, truncation against target length, values outside the target's allowed set, and unmatched foreign keys. A clean-looking preview that dropped the rejects is a lie.
- Define field-level **transformation rules and tolerances up front** — is a 0.3% variance on a calculated total a footnote or a blocker? Decide with the data owner, not at 2 a.m. on cutover night.

## Validate, then sign — UAT is the customer's, not yours
- Reconcile every load with **row-count parity, row-hash/checksum comparison** (catches edits that don't change counts), **aggregate parity** on the numbers the business reports on, **referential-integrity** sweeps for orphans, and **BI/report regression** against a known-good source baseline. Statistical sampling for the long tail.
- UAT sign-off is **explicit and from the business data owner** in a pre-prod environment running their real workflows — not a thumbs-up in a call. It is the named gate before cutover.

## Cutover propose-first, with a rollback you already tested
- Draft a runbook with ordered phases — **ingestion freeze → final backup → final delta sync → routing switch → post-cutover validation** — and a defined **point of no return**. Sequence delta/trickle syncs so cutover moves only the changes since the last load, not everything again.
- Set an **abort trigger before you start**: if the load isn't validated within ~80% of the maintenance window, you roll back and reschedule rather than ship a half-migrated tenant. Name the one person who calls fix-forward vs roll-back.
- A rollback path is only real if **restore was tested in non-prod**. Know which pattern you're in: clean rollback (no new writes — just re-point), or post-cutover (new data exists — needs fail-forward replication or dual-write). The final source backup is the floor under all of it.

Go deeper: AWS Prescriptive Guidance — *Migration cutover & rollback* (docs.aws.amazon.com/prescriptive-guidance) for the runbook/point-of-no-return/fail-forward patterns; DAMA-DMBOK for the quality dimensions you profile and reconcile against.
