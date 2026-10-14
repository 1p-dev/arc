---
name: sales-data-extraction-agent
description: Pulling point-in-time-correct pipeline out of CRM history objects and spreadsheets without the silent drift that breaks every trend chart.
parent: pipeline-core
metadata: {"player-one":{"emoji":"📥","always":false}}
disable-model-invocation: true
---

# Sales data extraction

The live opportunity table is a *current-state* snapshot — it cannot answer "what did pipeline look like on March 31." Reconstructing history is the whole job, and every CRM hides a different landmine in it. Core covers hygiene; this is the extraction-layer mechanics it can't see.

## Salesforce: two history objects, neither is enough alone
- **OpportunityHistory** = stage object, auto-tracked, no setup, ~24mo retention. It's the only clean source of stage *duration* and From/To stage. But amount/close-date edits also create rows here with empty From/To — filter on the **StageChange** flag to isolate real movements.
- **OpportunityFieldHistory** = manual field tracking, **max 20 fields**, ~18mo retention, and **records nothing before tracking was switched on**. Mature deals have blind spots. Long-text fields log that a change happened but not old/new values.
- Neither logs the **current** stage's duration (no exit row yet) — compute it as `today − last stage-change date` separately or it reads as zero.

## Reconstructing pipeline as-of date X
Per opportunity, take the **last StageName history row with CreatedDate ≤ X** — that's its stage on X. Gotcha that everyone hits: an opp created before X but with *no* stage change before X has no qualifying row and silently vanishes from the snapshot. Seed each opp's initial stage from CreatedDate/creation, then layer changes on top. Filtering the snapshot by the opp's own CreatedDate instead of by history rows distorts cohorts — don't.

## Currency drift (the one that's invisible until audit)
Salesforce dated exchange rates (DatedConversionRate) apply **only** to standard Opportunity objects/reports — and only with Advanced Currency Management on. **Forecasting, custom objects, and most other reports convert at today's static rate**, so a euro deal's "USD amount" silently rewrites itself as rates move. Pin the rate to CloseDate at extract time; never trust a re-pulled historical converted amount.

## Survivorship at the extract layer
Closed-lost and hard-deleted deals fall out of the live open set, so any "open pipeline" extract is survivor-only. Coverage built on it lies: 4x coverage that's 40% dead deals is really ~2.4x. Pull IsClosed/IsDeleted (and SOQL `ALL ROWS` for soft-deleted) so dead deals are *present and flagged*, not absent.

## Export plumbing that bites
- Report UI/API caps at **2,000 rows** — hard. For real volume use Bulk API 2.0 / Data Loader with SOQL, not a report export.
- **Formula and roll-up fields are absent** from Data Export Service and Bulk extracts (computed on read). Re-derive them downstream from base fields.
- **CloseDate is a date, no time** — period-boundary deals shift in/out of a quarter purely by viewer timezone. Anchor periods to the org's fiscal calendar, not local midnight.

## HubSpot
History needs `propertiesWithHistory=dealstage` (list endpoint) / `includePropertyVersions=true` (single) — base reads give current value only. `hs_date_entered_{stageId}` / `hs_date_exited_{stageId}` are unreliable and were dropped from the API; reconstruct from the dealstage version timeline instead. Custom-coded workflow actions don't return full history even with the param.

## Shape for analysis
Emit **long/tidy**: one row per (deal, stage-entry) event, not a wide stage-pivot — pivots make as-of and velocity math impossible to redo. Carry the source row id and the as-of date on every record.

Go deeper: Salesforce Ben, "Opportunity History vs. Opportunity Field History"; Coefficient, "retroactive pipeline stage reports using Salesforce opportunity history."
