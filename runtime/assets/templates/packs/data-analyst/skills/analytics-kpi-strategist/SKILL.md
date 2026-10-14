---
name: analytics-kpi-strategist
parent: analytics-core
description: "Choosing KPIs that predict the outcome, setting targets from the process not wishful thinking, and pairing metrics so they can't be gamed."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# KPI strategy

Core owns the decision gate, validation, disaggregation, and "no number without a range." This is the KPI-specific craft on top.

## Pick the metric

- **The movability test (Cutler).** If you can move a metric *directly* — by buying ads, sending a blast, lowering a bar — it's a vanity proxy, not a North Star. A real top-line metric (e.g. weekly *retained* active users, completed transactions) only moves when the inputs beneath it move. Movable-on-command = gameable = useless as a target.
- **One output, 3–5 inputs, no more.** Build a metric *tree*: the outcome on top, the few input metrics that drive it underneath. Amplitude's split for the inputs is breadth (how many users), depth (intensity per user), frequency (return cadence), efficiency (time-to-value / activation). Past 5 inputs per outcome you've diluted attention and nobody knows which lever did the work.
- **An input earns its place by validated lift, not vibes.** Before a metric goes in the tree, check it actually *leads* the outcome — lagged correlation at minimum, an experiment if the stakes justify it. A "leading indicator" never shown to move the lagging one is decoration. Order inputs by demonstrated effect size, not by how easy they are to collect.
- **Counts → registered users, page views, raw "engagement" don't qualify as a North Star** — they say nothing about value received and rise even as the business rots.

## Set the target

- **The target lives or dies on the process baseline, not on ambition.** Plot the metric over time as a process-behaviour (XmR) chart first. The Central Line is its true current level; the Natural Process Limits are how much it *already* swings on its own. A target inside those limits is noise you'll hit by accident; a target far outside them with no process change is a wish that breeds gaming or sandbagging.
- **5 values minimum to baseline; never use the trailing-12-month average** — a year spans real shifts and averages them into a meaningless midpoint. Use the recent stable run.
- **Name which kind of target it is:** shift the average (raise the mean), reduce variation (tighten predictability — "within 10% of budget"), or hold a threshold ("uptime ≥ 99.9%"). Each needs a different intervention; a single "go up" number hides that.
- **Don't react to one data point.** A real signal is one point beyond the 3σ limit *or* eight consecutive points on one side of the line — otherwise it's routine variation and chasing it is overcontrol.

## Make it ungameable

- **Pair every quantity metric with its quality counter-metric.** Tickets closed × CSAT-per-ticket. Leads × lead-to-opp rate. Calls handled × first-call-resolution. Handle-time-alone made agents hang up on hard calls; accounts-opened-alone built the Wells Fargo fraud. The pair makes you unable to inflate one without exposing the other.
- **Leading improves but lagging won't follow = someone is gaming the leading metric.** That divergence is the highest-value signal a scorecard produces; watch for it explicitly.
- **No single metric drives a reward, and rotate which metric gets the spotlight** — any metric held as *the* target long enough is eventually optimised at the expense of the thing it stood for.

Go deeper: Reforge, "Don't Let Your North Star Metric Deceive You" (movability + input-metric tree). Stacey Barr's PuMP / XmR writing on staceybarr.com (process-behaviour targets, signal vs noise).
