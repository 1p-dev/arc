---
name: specialized-salesforce-architect
parent: pipeline-core
description: How Salesforce's opportunity schema actually shapes (and breaks) a pipeline — stage/forecast-category independence, the enforcement layer, and the field-hygiene signals that decide whether your numbers are real.
metadata: {"player-one":{"emoji":"☁️","always":false}}
disable-model-invocation: true
---

The pipeline is a schema before it is a process. In Salesforce the schema lives in three coupled-but-independent fields on Opportunity — **StageName**, **Probability**, **ForecastCategory** — and the gotchas all come from people treating them as one thing.

## Stage / probability / forecast-category are three separate fields
- Each StageName picklist value carries a *default* Probability and a *default* ForecastCategory, but they are set independently and are not derived from each other. Changing a stage's probability does not move the forecast; the forecast rolls up by **ForecastCategory**, not by stage or probability. This is the single most misunderstood thing in SFDC forecasting.
- A rep can edit `ForecastCategoryName` on an opportunity *without changing the stage*. So "Commit" pipeline can contain deals still sitting in early stages. If forecast and stage disagree, trust neither until you reconcile them. To stop the override entirely, **remove the Forecast Category field from the page layout** — the default mapping then holds.
- Default mapping reality: Closed Won → **Closed**; Closed Lost → **Omitted** (omitted disappears from the forecast view entirely, which is why "lost" deals silently vanish from rollups). Open stages distribute across Pipeline / Best Case / Commit. Audit each picklist value's mapping in Object Manager → Opportunity → Stage; don't assume.

## Stage names are labels; exit criteria are the contract
- Keep it to **5–7 stages** (4–5 if the team is small). More stages = worse visibility, not better. One stage = one StageName picklist value; distinct sales motions (new-biz vs renewal) get **separate Record Types with their own sales process**, not extra shared stages.
- Every stage needs **2–4 objective, buyer-verifiable exit criteria** — evidence the *customer* did something ("agreed to a mutual evaluation plan"), not internal milestones ("Qualified", "Demo done"). A criterion you can't disprove isn't one.
- Anti-patterns that quietly corrupt the data: post-sale/onboarding stages bolted onto the same picklist (destroys win-rate math); required "Closed Lost Reason" that everyone sets to "Price" (masks the real cause — interview instead); using stage probability as the forecast.

## The enforcement layer is where hygiene actually lives — or dies
Rules only stick when the system enforces them. At the source:
- Gate advancement with **validation rules** keyed on `ISCHANGED(StageName)` / `ISPICKVAL`: e.g. block past Qualification unless `LEN(NextStep) > 20`; require a Contact Role before Proposal; require `Amount` before Negotiation.
- **Gotcha #1:** validation rules do *not* fire on system/automated updates in several paths (bulk API loads, some Flow updates, lead conversion). Field hygiene enforced only by validation rules leaks through every integration. Map every active validation rule on Opportunity *before* building any Flow that writes to it — a save-time rule silently blocks the Flow's own field updates.
- **Gotcha #2:** in a record-triggered Flow the auto-populated variable must be exactly `recordId` (lowercase r, capital I) or the update no-ops with no error.

## The field-hygiene signals that predict bad numbers
- **Close-date push count.** Track how many times `CloseDate` slips forward (Pipeline Inspection surfaces this natively; otherwise a Flow-incremented counter field). **3+ pushes on one deal** = not a Negotiation deal, it's a Discovery-or-dead deal. When CloseDate moves, force a reason picklist + refreshed NextStep.
- **Time-in-stage.** Enable **Field History Tracking on StageName** (the native, free audit trail) and compute days-in-current-stage. A scheduled Flow flagging anything stuck past a stage SLA (e.g. **14 days in Qualification**) beats any dashboard. Pipeline Inspection exposes days-in-stage and opportunity age without custom reports — but caps "Important"-flagged deals at **200**.
- Forecast-category-vs-stage mismatch and missing required-by-stage fields are the other two leading indicators of a pipeline that looks healthier than it is.

Go deeper: Salesforce Help "Manage Opportunity Stage to Forecast Category Mappings" (primary source on the mapping mechanics); Gary Smith Partnership, "Opportunity Stages" (the buyer-verifiable-exit-criteria discipline, from a practitioner).
