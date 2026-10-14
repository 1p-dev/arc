---
name: analytics-ga4-analyst
parent: growth-core
description: Reading the growth model out of GA4 — funnels, cohorts, and the divergences that make GA4's UI numbers lie unless you know where the bodies are buried.
metadata: {"player-one":{"emoji":"📈","always":false}}
disable-model-invocation: true
---

# GA4 analysis — what the UI won't tell you

growth-core owns the model, the bottleneck hunt, and the cohort retention gate. This is how GA4 specifically distorts those readings, and how to get a number you can trust.

## The three silent corruptions of every UI number

GA4 degrades data without erroring — you get a plausible wrong number, not a warning:

- **Thresholding** hides rows (orange shield) when user counts are low enough to risk de-anonymisation. Triggered hard by **Google Signals** + demographic/interest dimensions + short date ranges. Fix: Admin → Reporting Identity → **Device-based** (not Blended), or turn off Signals. This alone resurrects most "missing" funnel steps and segment rows.
- **Cardinality** dumps a dimension's long tail into `(other)` once unique values exceed the limit (~500 per day for standard properties). Your top-N stays right; everything you'd actually segment on collapses. No UI fix — only BigQuery sees the raw tail.
- **Sampling** kicks in on Explorations past ~10M events in range. Standard reports don't sample; Explorations do. A funnel whose shape "changes" when you shorten the date range is sampled, not real.

When any of these bite, the answer is BigQuery export, not a cleverer UI config. Treat the GA4 UI as a scouting tool and BigQuery as the system of record.

## Funnels and cohorts — the traps

- **Open vs closed funnel is the whole analysis.** Open = enter at any step (counts anyone who hit step N). Closed = must enter at step 1, in order. Reading drop-off off an *open* funnel overstates completion wildly. Diagnose with open (where people actually are), measure conversion with closed.
- Use the **trended** funnel + a breakdown dimension to find *which segment* leaks, not just that the stage leaks — that's the input growth-core's bottleneck hunt actually needs.
- **Cohort exploration is device-scoped, not user_id-scoped**, capped at ~60 cohorts, and cohorts only by acquisition date. You cannot cohort by first campaign, first purchase value, or plan tier in the UI. For a real retention curve on logged-in, multi-device users it is simply wrong — go to BigQuery.

## Attribution: the number depends on where you read it

- Standard **Traffic Acquisition** (session-scoped) and **User Acquisition** (first-touch) reports ignore your chosen attribution model — they're hardwired to **last-click (paid & organic)**. Only *Advertising → Performance → All channels* respects the data-driven model you set. So the same "conversions by channel" reads differently across two reports by design.
- GA4 systematically **inflates Direct** — stripped referrers, consent gaps, and untagged internal/email links all dump into Direct. A Direct spike is almost always a tagging defect, not real demand.
- With **Consent Mode + Blended reporting identity**, conversions blend observed and *modeled* events — GA4 never flags which is which, and low consent rates inflate channels via modeling artifacts. Before moving spend, sanity-check against Device-based identity or observed BigQuery events.

## BigQuery: the fields that bite

- A session is `user_pseudo_id` + `ga_session_id` (pulled from `event_params`) **concatenated** — `ga_session_id` alone is not unique. Don't count `session_start`; it's occasionally missing — count distinct session keys instead.
- Dimensions drift within a session (geo changes, source goes null after the landing hit, page changes per event). Group naively and you double-count — pin first-touch values with `FIRST_VALUE() OVER (...)`.
- For session attribution that reconciles with the UI, use the `session_traffic_source_last_click` struct (added 2024). `traffic_source` is first-touch user-level; `collected_traffic_source` is raw and unattributed. Pick the wrong one and acquisition silently diverges from the UI with no error.

Go deeper: ga4bigquery.com (Krisjan Oldekamp — the BigQuery cookbook for sessions, attribution, and cohorts) and Piped Out's GA4 BigQuery explainers (pipedout.com/resources).
