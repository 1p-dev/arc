---
name: strategy-icp-builder
parent: strategy-core
description: Builds ICPs from retention + loss data and demand-side jobs, not firmographic guesses — separating fit from timing.
metadata: {"player-one": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# ICP builder

Most ICPs are wrong in a specific way: built from sales memory (last big win), described so broadly they match ~40k companies, and never wired into any system. Fix the inputs and the operationalization, not the template.

## Build it from the right cohort
- Anchor on top ~20 accounts by **retention, expansion, sales-cycle speed, and advocacy** — not revenue, not "best logos." Revenue rewards outliers you can't reproduce.
- Weight inputs ~**70% on 12-month retention data, 30% on recent closes.** Recent wins carry recency + survivorship bias — sales remembers the wins, forgets the hundreds lost.
- Mine **loss data alongside win data.** An ICP built only on who you closed encodes who you happened to reach, not who fits. The losses define your real disqualifiers.
- A single early adopter is a segment of one. Require a *pattern* across the cohort before a trait enters the profile. Negative/disqualifier signals matter more than positive ones — they suppress the expensive mistakes.
- Look for the non-firmographic differentiator the cohort shares that churned accounts lacked (e.g. "had a dedicated RevOps function at time of sale"). That trait, not company size, is usually the real ICP.

## Separate FIT from TIMING — never one score
Fit (structural eligibility) and intent (timing) are different axes; collapsing them into one number hides why an account ranks. Run three dimensions:
- **Fit** — firmographic/technographic. A gate, not a contributor: suppress non-matches entirely.
- **Signal** — funding, headcount milestones, exec hires, open sales/IT roles (growth + buying-trajectory proxies).
- **Engagement** — behavioral. Gate this on minimum fit: a low-fit VP hammering the pricing page must not outrank a target-fit account with light engagement.

At any moment only ~**5-10% of in-ICP accounts are in a buying window.** A 500-account fit list ≠ 500 prospects. Intent finds the ~40 live ones.

## Signal decay is the gotcha
Signals rot at different rates — stale ones mis-rank:
- High-intent (pricing/demo page): **7-14 days**
- Mid-intent (job postings): **30-60 days**
- Directional (funding, M&A): **90+ days**
- Enrichment data: re-pull beyond **90 days** before sequencing.
Champion moving to a new company is the highest-yield trigger: warm outbound with built-in social proof.

## Demand-side: segment by job, not demographic
Two firmographically identical accounts can be on opposite jobs. Segment by *why they'd switch.* Demand is created by a **struggling moment**, and every switch is a tug-of-war of four forces: **push** + **pull** (toward you) vs **habit** + **anxiety** (toward status quo). You lose to "no decision" more than to competitors — that's habit + anxiety winning. The ICP must name the struggling moment and what reduces anxiety, not just the firmographics.

## Detect drift before it shows in revenue
ICP drift surfaces as **slowly rising CAC, slowly falling win rate, creeping churn** — each too gradual to alarm alone. Hard tripwire: if the latest cohort's **6-month churn runs 3+ points above the trailing-12-month average**, you're acquiring outside ICP. Negative scoring (suppressing bad-fit) has cut lead volume ~40% while lifting win rate ~20%+ — fewer, righter accounts win.

Go deeper: Bob Moesta, *Demand-Side Sales 101* + the switch-interview method at jobstobedone.org (forces of progress, timeline interviewing). For drift/operationalization: "your ICP is static, or doesn't exist at all" (demandloops.substack.com).
