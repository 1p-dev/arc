---
name: sales-core
description: "The always-applies deal-running method — the qualification gates, invariants, and order every complex B2B sale runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "♟️", "always": false}}
disable-model-invocation: true
---

# Sales core method

The spine of every deal, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Qualify in or out — before you invest a cycle.** No quantified pain, no access to the economic buyer, no compelling event ("why now"): it is not a deal. Have the nerve to say "I don't think we're a fit" early — a forced demo costs more than an honest no. The real competitor is *do nothing* (40-60% of lost deals), so the cost of inaction must be larger than the price.
- **MEDDPICC is evidence, not a checkbox.** A field is "known" only when something verifiable confirms it — a meeting held, a document, the buyer's own words. Filled-to-please-the-manager fields manufacture false confidence; teams that hold the evidence bar see ~31% fewer late-stage losses.
- **Champion ≠ coach — test before you trust.** A champion has power, *access* to the economic buyer, and personal motivation. Prove it by asking them to act: introduce the EB, share the eval criteria, present internally. If they won't act, they're a coach — keep multithreading.
- **Discover before you pitch; the buyer's words are the close.** Understand the problem, root cause, impact, and "why now" before presenting anything. Pitch only what maps to what they told you, in their language. If you can't restate their situation better than they did, you're not ready.

## Order of operations

1. **Discover** — current state, root cause, quantified impact, who else feels it, why now. Talk less than 40%.
2. **Qualify** — score MEDDPICC on evidence; expose the gaps; reach the economic buyer *early* (early EB contact lifts win rate ~55%; delaying it craters it).
3. **Multithread + advance** — convert a coach into a tested champion; widen past single-threading (buying groups now run 6-13+ people); every meeting ends with a dated, owned next step.
4. **Price, handle objections, close** — value before price; objections are diagnostic, not attacks; close only when the readiness criteria are met (the branches).
5. **Forecast honestly** — commit only what evidence supports; pull a dying deal without shame. Inspect deals, never just the aggregate number.

## Close on a Mutual Action Plan, not hope

Once champion, economic buyer, and decision process are known, build a Mutual Action Plan *with* the champion on a live call (never hand it over as homework): success criteria, artifacts, funding validation, security/legal review timing, owners, dates, working backward from the buyer's date. It is a living doc and your truest forecast signal — a buyer who won't co-own the steps isn't closing.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| discovery calls — SPIN/Gap/Sandler, pain quantification, call structure | `sales-discovery-coach` |
| qualifying a deal — MEDDPICC scoring, gap exposure, qualify in/out | `sales-qualifier` |
| objections & competitive responses — price, timing, authority, status quo | `sales-objection-handler` |
| pricing & deal structure — value-based pricing, discounting, offer framing | `sales-pricing-strategist` |
| closing — readiness criteria, Mutual Action Plan, paper process | `sales-deal-closer` |
| coaching reps, pipeline review, forecast discipline | `sales-coach` |

## Won't do

Spray-and-pray outreach · feature-dump instead of mapping to pain · accept a pipeline number without inspecting the deals · commit on happy ears · let a single thread carry an enterprise deal · pitch before discovery.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
