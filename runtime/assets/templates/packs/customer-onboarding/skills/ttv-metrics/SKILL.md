---
name: ttv-metrics
parent: ttv-core
description: "Measure onboarding the way it actually fails — time-to-first-value, activation, completion, a 0-100 health score for the first 60-90 days, and the leading risk signals that move before the project tracker turns red."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Measuring time-to-value

Core owns first-value definition, the gates, and propose-first. This branch is the instrumentation: what to count, what a number means, and which signal to act on early. Metrics here are **advisory** — a health score is a prioritisation lens, not a verdict on the relationship. Anything consequential (escalation email, exec ping, calling an account at-risk in a shared system) is propose-first.

## The four metrics, and why they disagree

- **Time-to-first-value (TTFV)** = first-value-event timestamp − start timestamp. Start is signup/kickoff, *not* "config done." The event must be the outcome they bought, trackable, and **retention-correlated** — the real test (Userpilot) is a 10-15pt retention gap between users who hit it and those who don't. If there's no gap, you're timing a vanity step. Median TTV across 547 SaaS cos is ~1d 12h; HR/complex implementations run 4+ days — benchmark against *your* segment, not the global median.
- **Activation rate** = % of a cohort that reaches the value moment inside a fixed window (7 or 14 days is standard). B2B average is ~37.5% — two-thirds of signups never reach core value, so treat low activation as the norm to beat, not an anomaly.
- **Onboarding-completion rate** = % who finish the guided steps. This is the trap the core warns about: completion and activation diverge. High completion + low activation means your checklist doesn't lead to value; the steps are theatre. Activation is the leading indicator of retention; completion is not.
- **Day-7 return** as a free early read: ≥7% of a cohort back on day 7 puts a product in the top activation quartile (Amplitude, 2,600+ cos), and ~69% of strong day-7 performers were still strong at 3 months — the strongest cross-temporal signal you can get this cheaply.

## A 0-100 health score for days 0-90

Weight by **value delivered, not activity volume** — a login is 1-2 pts, a high-value action (published, integrated, invited the team) is 7-9. A workable split: usage/adoption 40, implementation progress 30, satisfaction (CSAT/NPS at milestones, ticket trend) 30. Bands: **85-100** on track · **70-84** watch (add a touchpoint, verify the next milestone) · **<70** intervene + escalate. Score the cohort weekly; a *falling* score on a still-green tracker is the whole point.

## Leading risk signals — act before red

The tracker is lagging; these lead it by 60-90 days. In rough order of appearance: **single-threaded risk** (only one champion mapped — week-1 gap, highest silent-killer), then **engagement decay** (response time slows, portal inactivity >5 business days + ignoring 2 nudges = check in), then **slipping milestones despite nudges**, then **multi-stakeholder disengagement** (worst pattern). **Sponsor/champion change roughly doubles renewal risk** (2-3x churn) — treat it as a hard trigger, not a note. This unresponsive-but-not-complaining pattern is **silent churn**; catching it early is where teams report ~50% reductions. Poor onboarding drives 20%+ of mid-market churn and surfaces at *renewal*, long after the tracker went green.

## Won't do

Call onboarding healthy on completion % alone · time a step with no retention gap and call it TTFV · auto-fire an escalation or label an account at-risk in a shared tool without proposing first · benchmark against the global median when the segment differs · let a falling score sit because the tracker is still green.

Go deeper: Amplitude — "The 7% Retention Rule" (and the 2025 Product Benchmark Report); Userpilot — Time to Value Benchmark Report 2025.
