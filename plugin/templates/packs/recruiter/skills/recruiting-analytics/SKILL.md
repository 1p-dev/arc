---
name: recruiting-analytics
parent: recruiting-core
description: "Read the funnel as an instrument — segment before you diagnose, find the one stage that leaks, and judge it all by quality of hire."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Funnel analytics

The aggregate funnel lies. A combined conversion rate that looks "fine" routinely hides one role family, level, or department bleeding out — Simpson's paradox in the wild. **Always segment (by req, level, function, source) before declaring a bottleneck.** A per-req number on a 4-hire role is noise; pool similar reqs over a quarter before you trust a stage ratio.

## Pass-through ranges that actually mean something

Practitioner ranges (Metaview), not laws — beat *your* prior, not the benchmark:
- application → recruiter screen: **10–25%** (this is mostly volume noise being filtered; a "low" number here is usually healthy, not broken)
- recruiter screen → hiring manager: **30–50%**
- hiring-manager review → onsite: **50–70%**
- onsite → offer: **30–50%**

Of the ~14 metrics teams track, only five are strategic — time-to-fill, offer-accept, quality of hire, funnel conversion, candidate experience. The rest are *diagnostic*: you consult them to explain a strategic metric, not to report them up.

## The leak is usually in the middle, after interest

Most teams assume a top-of-funnel volume problem; the real leak is one broken mid-stage. The single biggest drop-off is **the interview stage (~32% of all candidate loss), with scheduling adding ~20%** — over half of loss happens *after* the candidate already wanted in. That's process friction, not candidate quality. Watch the silent killer: **34% of candidates assume they've been ghosted after one week** of no contact; mid-funnel "lost interest" is often your latency, not theirs. Diagnose with stage *dropout rate* and stage *duration together* — duration alone has survivorship bias (the people who quit because you were slow vanish from the number).

## Time-to-fill vs time-to-hire — don't conflate

Time-to-hire (first candidate touch → accept) isolates the part you control; time-to-fill (req open → accept) includes sourcing/approval lag you may not. High fill but low hire ⇒ the delay is *before* sourcing (intake, approvals). The average day-count hides the stage where days pile up — find the stage, not the mean. Never benchmark raw time-to-fill across levels: 60 days is normal senior-eng, alarming for a junior CS role.

## Source ROI: last-touch attribution is broken

"Applied via LinkedIn" credits the last click and buries the sourcer who first surfaced them. Score channels on **source → hired and source → retained-at-12mo, with cost — never source → applicant.** Outbound/sourced candidates convert to offer roughly 5x inbound; job boards can be ~half your applications but under a quarter of hires. A channel that floods the top and never produces a kept hire is a cost, not a source — cut it.

## Quality of hire closes the loop, and there is no single number

QoH is a composite across three windows, never one metric: pre-hire (assessment/scorecard scores), early (hiring-manager satisfaction + time-to-productivity + first-year attrition), long (performance rating, promotion velocity). Caveats that bite: manager ratings carry halo/recency bias and weak inter-rater reliability — anchor the scale and keep raters consistent; QoH is lagging, so pair it with leading signals (ramp speed, early manager feedback at ~30/90 days) to read pipeline health before a year passes; the right components differ by role (sales ≠ engineer). Then do the part everyone skips: **regress kept-good-hires back onto which interview signals and which source predicted them**, and feed that into the next intake. An interview stage that doesn't separate good hires from bad is theater — drop it.

Go deeper: Metaview's recruiting-benchmarks writeups (metaview.ai/resources/blog) for current pass-through ranges; SIOP's "Quantifying Quality of Hire" (siop.org) for the I/O-psych view on QoH composites and rater bias.

_(Refine as you learn; lessons land in NOTES.md.)_
