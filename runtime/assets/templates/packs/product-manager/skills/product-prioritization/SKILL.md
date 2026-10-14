---
name: product-prioritization
parent: product-core
description: "Sequencing and trade-offs: when scoring helps vs lies, the duration-not-value reversal, fixed scope vs fixed deadline, and defending focus by trading instead of refusing."
metadata: {"player-one": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# Sequencing and trade-offs

product-core already set the outcome and pruned the solution space on risk, not effort. This branch is for *ordering* committed work and holding the line on focus. Scoring is an input to the decision, never the decision.

## Where scores lie (and what to do instead)

- **RICE/ICE collapse into theater the moment the inputs are conviction, not evidence.** What separates a useful score from a misleading one is the quality of each variable, never the math. A high score built on a PM's guess is worse than no score — it launders the guess into a number people stop questioning.
- **Effort is the denominator, so it dominates.** A small bump in estimated effort tanks priority disproportionately. PMs systematically guess effort wrong because the *expensive part is usually an unexamined assumption*, not the feature. The DRICE move: before scoring, have a tech lead spend ~30 min itemizing real tasks and ask "what's the least eng work to *test* this?" — integrations especially collapse once someone checks (e.g. PayPal-via-Stripe vs building the Braintree path). Estimate annualized $ impact and compute **$/eng-week**, not S/M/L. Teams that did this moved their metric ~2x more.
- **Confidence is the most underused lever, not a tiebreaker.** Low confidence means *go get evidence*, it does not kill the idea. Use it to route to a cheap assumption test (see product-experiments), not to discount the idea into oblivion.
- **Keep estimates coarse on purpose.** Whole numbers, 0.5 below a month. Chasing precise inputs across a backlog burns a full PM-month and buys nothing — the ranking is what matters, not the third digit.
- A score of 500 can still lose to a score of 50: dependencies, table-stakes-to-close-a-deal, and strategic bets override the math. Surface the override explicitly so it's a decision, not a leak.

## The duration reversal everyone forgets

Sequencing is **Cost of Delay ÷ duration (CD3 / WSJF)**, not value-first. Duration is a lever that *inverts* priority. Concrete: Feature A at $1,000/wk over 5 wks scores 200; Feature B at $4,000/wk over 1 wk scores 4,000 — do B first, a 20x flip. CD3 ordering cut total delay cost 61% vs doing the highest-value item first in the published example. If you only quantify one thing, quantify Cost of Delay (Reinertsen). This is also why splitting work into smaller batches genuinely raises throughput — though watch it being gamed into artificial slices.

## Don't score what has an urgency shape

Before scoring, classify by delay profile — the shape beats the number:
- **Fixed-date** (deadline, compliance, event, partner launch): value falls off a *cliff* after the date. Schedule backward from the last responsible moment; never let it lose a ranking contest to a higher-CD3 standard item.
- **Expedite**: high cost, *no end in sight* if you wait — losses compound. Jump the queue.
- **Standard**: roughly linear decay — this is the only profile where CD3 ranking applies cleanly.

The one test that separates them: *"what happens if we ship two weeks later?"* "Nothing changes" → standard. "Value collapses / risk spikes" → time-criticality is driving, not value.

## Defending focus: trade, don't refuse

- Never say "no" — say "yes, and here's what it displaces." Make the opportunity cost the stakeholder's problem: "this pushes X; are you trading X for it?" Reframe in *their* currency — revenue, risk, a deal — not eng-weeks. When the trade is visible they usually retract it; if an exec still pushes, the trade is now transparent and owned by them, not smuggled in.
- **Appetite beats estimate.** Set the budget first ("is this worth 6 weeks?"), then design to fit — fixed time, variable scope. The opposite (design then estimate) is how scope balloons. When a 6-week bet gets resistance, ask whether a 2-week cut delivers 80% of the value.
- **Default to canceling, not extending.** Work that doesn't ship in its cycle ends by default (Shape Up circuit breaker) — extending-by-default is how zombie projects eat roadmaps. The deadline is the forcing function; protect the cycle from mid-flight interrupts.
- **A backlog is a liability, not an asset.** A 400-item backlog is 400 unmade decisions and a guilt pile. Good ideas resurface on their own; let stale ones die rather than re-grooming them forever.

Go deeper: Reinertsen, *The Principles of Product Development Flow* (Cost of Delay, sequencing) · Basecamp, *Shape Up* ch. 8–9 (appetite, betting table, circuit breaker — basecamp.com/shapeup).
