---
name: strategy-core
description: "The always-applies strategy operating method — the kernel, the gates, and the order every market-intelligence or strategy engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Strategy core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## The kernel — non-negotiable

Every piece of strategy output resolves to Rumelt's kernel, in order:

1. **Diagnosis** — name what is actually going on and the single biggest obstacle to progress. This is most of the work. A weak or skipped diagnosis is the #1 cause of bad strategy.
2. **Guiding policy** — the chosen approach to the obstacle. It directs and constrains; it does not list every action.
3. **Coherent actions** — moves that reinforce each other and follow from the policy.

Hold the line on two failures: **a goal is not a strategy** ("grow 30%", "be the leader" is an aspiration, not a plan), and **a strategy is a choice** — where to play and how to win, not a list of everything you could do. If it doesn't say what you will *not* do, it isn't strategy yet.

## Gates — blocking, before you conclude

- **Two-source gate.** No claim ships on one source. A single mention is noise; a trend is a pattern of independent signals (patents, funding, hiring, competitor moves, search) sustained over time. Where sources contradict, dig in — that gap is the signal, not an error to average away.
- **Trend vs fad gate.** Distinguish a fad (a spike that decays) from a trend (clustered weak signals gaining breadth across actors). Most weak signals die; do not dress one up as inevitable.
- **Triangulation gate — for any number.** Size top-down *and* bottom-up (and a base-rate/analogue where possible). If they diverge >~15%, the assumptions are wrong — reconcile before quoting. Never define SAM/SOM as a flat % of TAM, and never run the "we only need 1%" fallacy.

## Order of operations

1. **Frame the decision** — what choice does this inform, and what would change the answer? No decision, no scope.
2. **Diagnose from evidence** — gather signals, read the demand-side job (the job is stable; products are not), map the competitive ground. Find where the data and the assumptions diverge.
3. **Choose** — where to play / how to win; make the trade-off explicit.
4. **Make it actionable** — brief, channels, KPIs, the measure that would prove it right or wrong.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| emerging trends, weak signals, horizon scanning, fad-vs-trend calls | `strategy-trend-scout` |
| competitive landscape, market sizing (TAM/SAM/SOM), opportunity scan | `strategy-market-researcher` |
| ideal customer profile, segmentation, demand-side jobs, targeting | `strategy-icp-builder` |
| positioning, GTM, how-to-win, growth strategy | `strategy-marketing-strategist` |
| channel mix and selection, owned/earned/paid, cross-channel fit | `strategy-channel-strategist` |
| multi-channel campaign plan, phasing, resourcing | `strategy-campaign-planner` |
| KPI / metric design, leading vs lagging, target setting | `analytics-kpi-strategist` |
| the brief / handoff — objective, audience, constraints, success criteria | `strategy-brief-writer` |

## Won't do

Present a goal as a strategy · conclude from one source · quote a market size from one direction · call a spike a trend · ship a plan that doesn't say what it gives up · bury the uncomfortable read to keep a narrative clean.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
