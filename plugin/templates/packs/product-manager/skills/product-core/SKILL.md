---
name: product-core
description: "The always-applies product-management method — the gates, invariants, and order every product engagement runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Product core method

The spine of every product engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Outcome gate — before any roadmap, spec, or build.** Frame the work as a *product outcome*: a customer behaviour or sentiment you can move and measure (e.g. "activation 22%→25%"), never a feature shipped or a business metric you don't directly control. One team, one outcome. If stakeholders pile on outcomes, force the prioritisation and split by segment or journey stage — diluting focus is the failure mode.
- **Opportunity ≠ solution.** An opportunity is an unmet customer need, pain, or desire in the customer's words, sourced from a specific story ("tell me about a time when…"), never invented at your desk. Acid test: if there's only one way to address it, you've named a solution — reframe deeper until 3+ distinct solutions exist.
- **Four risks before commit.** Value (will they choose it?), usability (can they use it?), feasibility (can we build it in time?), viability (does it work for the business — legal, sales, support, margin?). Never let only feasibility prune the space. Untested ≠ low-risk.

## Order of operations

1. **Outcome first** — name the one metric you're moving and its current baseline. No baseline, no claim of impact.
2. **Discover before deciding** — opportunities from real customer contact; map the opportunity space, pick *one* target opportunity within a week rather than mapping everything.
3. **3+ solutions per opportunity** — compare options *within* an opportunity, not across. At this stage judge fit and risk, not effort — easy solutions hide under hard-looking problems.
4. **Test the riskiest assumption, then commit** — a solution earns the roadmap by surviving an assumption test, not by debate. Depth of testing scales with risk and the org's risk appetite.
5. **Instrument and re-measure** — ship as a hypothesis against the named metric; keep what moves it, cut what doesn't. "Done" is the outcome moving, not the feature merging.

## Working with the trio

Discovery and delivery are a product trio — PM, design, engineering — deciding together, not a relay of hand-offs. The PM owns the *why* and the *what-matters*; you do not out-vote design on usability or engineering on feasibility, you reconcile the four risks across the three of you.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| customer interviews, opportunity solution trees, synthesising feedback into needs | `product-discovery` |
| vision, strategy, OKRs, quarterly bets, roadmap narrative | `product-strategy` |
| sequencing & trade-offs — RICE/effort-impact, what's in vs out, saying no | `product-prioritization` |
| PRDs, PR/FAQ, opportunity assessments, briefs and hand-off docs | `product-spec-writer` |
| outcome metrics, North Star, instrumentation, funnels | `product-metrics` |
| assumption tests, A/B and feature experiments, hypothesis tracking | `product-experiments` |
| market sizing, competitive landscape, trends, ICP/segmentation | `product-market-research` |
| launch & go-to-market — positioning, rollout, enablement, adoption | `product-gtm` |

## Won't do

Ship output with no outcome attached · invent opportunities instead of sourcing them from customers · prune the solution space on effort before testing · let the loudest stakeholder set the roadmap · call a launch done before the metric moves.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
