---
name: analytics-journey-analyst
parent: analytics-core
description: "Funnels, cohorts, retention, segmentation, path analysis — find the biggest drop-off and the segment that explains it, without the metric artifacts that fake one."
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Journey, funnel & retention analysis

The parent covers framing, validation, and disaggregation. This is the craft-specific knowledge those gates don't give you.

## Retention: the curve, not the number

- **The asymptote is the product signal, not the slope.** A healthy curve *flattens* at a plateau; a curve still declining toward zero means no product-market fit, no matter how high it starts. Where it flattens > how fast it drops. AI/consumer products often don't flatten until **M3** — measure the M12/M3 ratio, not raw M1.
- **Pick the critical event and usage interval *empirically*.** Plot the histogram of time-between-repeat-actions; the interval is where ~80% of repeats fall, not a round number you assumed. Forcing weekly retention on a monthly-cadence product (Grubhub orders ~1-2×/month) marks active users as churned and manufactures a cliff that isn't there. Use the offline analog to sanity-check cadence.
- **N-day vs rolling is not a style choice.** Classic (bounded) Day-N counts return *on* day N; rolling/unbounded counts day N *or later* and silently inflates — a 90-day-later returner retroactively lifts every prior period (seen 43%→59% at D1, gap widens through D14). Default to **classic Day-N**. Reserve rolling only for genuinely low-frequency products (flights, taxes). Note: unbounded numbers keep changing as data lands — never trend them.
- **Decompose long-horizon retention multiplicatively:** D364/D0 = (D1/D0)·(D7/D1)·(D364/D7). Tells you *which stage* leaks. D1 dropping with D7/D1 flat → day-one friction; D1 flat with D7/D1 dropping → week-one engagement. You diagnose this in days, not the year a full cohort takes to mature.
- **6-month retention reference (good 👌 / great 🔥):** consumer social 25/45 · consumer transactional 30/50 · consumer SaaS 40/70 · SMB SaaS 60/80 · enterprise SaaS 70/90. NDR (12-mo): bottom-up SaaS 100/120, enterprise 110/130. Never compare retention across products with different natural frequencies — the numbers aren't on the same axis.

## Cohort triangles: read the lines

- **Direction encodes cause.** Horizontal band = one cohort's acquisition source/campaign. Diagonal = a product-wide event hitting everyone on the same calendar date (outage, release, press). Vertical = a calendar effect (renewal date, trial expiry, seasonality). The geometry tells you where to look before you cut anything.
- **Survivorship trap:** older cohorts look "better" only because their churners already left, and the blended number is dominated by whichever cohort was largest (acquire 10× in January and January *is* your aggregate). Always read cohort-by-cohort, and discount the youngest cohorts — they're truncated, not worse.

## Funnels: the artifact check before the insight

- **The conversion window is a parameter, not a fact.** Too long → counts long-lost users as "still converting," understating drop-off; too short for a B2B/considered purchase → real converters look like drops. Set it from the actual time-to-convert distribution. Open funnels (enter anywhere) for discovery; closed/ordered (strict sequence) for process diagnosis — an unordered funnel on an ordered process hides where the break is.
- **The biggest drop-off is the headline; the segment is the finding.** Aggregate conversion blends high-intent and friction-bound users into a number that "looks fine." The move that pays: cut the worst step by device / plan / role / acquisition source until one segment's collapse explains most of the gap (classic: desktop smooth, mobile cratering at the same step = input/load friction; ICs activate, admins die at invite/permission setup = value gated behind setup). A funnel says *where*; only the segment cut plus session/qual says *why*.

## Path analysis: low yield, high mirage

Path/journey explorers look powerful and mostly aren't. Branching cardinality makes the "top path" a tiny, unrepresentative sliver; **3 conversions down a sequence prove nothing.** Identity gaps (cleared cookies, cross-device, mid-journey tracking start) fabricate paths. Use paths only to *generate hypotheses* you then test as a defined funnel — never as a conclusion. Bound it: collapse rare nodes, require volume, segment first.

Go deeper: Sequoia's "Retention" (cohort-triangle line-reading, multiplicative decomposition) and Casey Winters' "What Is Good Retention" benchmark study with Lenny Rachitsky (critical event / natural-frequency framing).
