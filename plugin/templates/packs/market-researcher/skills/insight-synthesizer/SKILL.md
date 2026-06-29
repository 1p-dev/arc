---
name: insight-synthesizer
parent: research-core
description: "Triangulate a pile of findings into one decision: weigh evidence by what it rules OUT, foreground disagreement, ship a recommendation with separated confidence and explicit kill-conditions."
metadata: {"openclaw": {"emoji": "🧩", "always": false}}
disable-model-invocation: true
---

# Insight synthesis

research-core owns the two-source gate and decision-first framing. This is the weigh-and-deliver craft only.

- **Score on what evidence rules OUT, not what it confirms.** Lay competing answers side by side and ask of each fact: is it *inconsistent* with this answer? The winner is the hypothesis with the fewest inconsistencies, not the most supporting hits — that's the one true counter-intuitive move from Analysis of Competing Hypotheses, and it's what stops you from stacking confirmations onto a story you already liked.
- **Discard evidence with no diagnosticity.** A fact consistent with *every* answer on the table tells you nothing about which is right, however solid it is. "TAM is large" supports the bull and bear case equally — drop it from the weighing. Spend your attention on the handful of facts that separate the hypotheses; usually it's 2-3, not the whole pile.
- **Convergence is not validity — and the matrix is theatre.** When sources agree, ask *why*: genuine independent confirmation, or three outlets laundering one primary (circular reporting — see the 2002 Niger forgeries)? Trace each "source" to its origin before counting it twice. And the empirical reality: the ACH grid itself doesn't debias you (Dhami 2019 — analysts using it were no less biased). The value is the *act of forcing alternatives*, not the spreadsheet. Don't perform the ritual; generate the rival explanations.
- **Divergence is the finding, not noise to reconcile.** When good sources contradict, resist averaging them into mush. The conflict usually marks a real fork — different method, sample, date, or incentive — and naming *which* is more decision-relevant than either number. A report where everything agreed too neatly didn't look hard enough.
- **Confidence and likelihood are two different axes — never collapse them.** Likelihood = how probable the claim ("70% this segment grows"). Confidence = how good the evidence behind it (one blog vs. three independent primaries). You can be highly confident something is unlikely. Intelligence grading keeps them separate on purpose (Admiralty A–F for source, 1–6 for content) precisely because a reliable source can be wrong and a sketchy one right. State both; collapsing them into a single vibe is the fastest way to mislead a decision-maker.
- **Calibrate the words, then commit to numbers.** "Probable" reads as 75% to one reader and 30% to another (Kent's finding). Attach a number or a band to load-bearing estimates. And do the over/under-reaction check: big new fact — am I saying "this changes everything" (probably overreacting) or "just a blip" (probably underreacting)? The truth is almost always a partial update.
- **Kill-conditions must be falsifiable and pre-committed.** Not "monitor the market" — name the specific observation that flips the call: "if Q3 net-retention drops below 100%, the expansion thesis is dead." Write it *before* you're attached to being right. A recommendation with no stated way to be wrong is dogma, and it can't be re-run when the world moves.

## Output

Recommendation → likelihood + confidence (stated separately) → the 2-3 facts that actually decided it (conflicts named, not averaged) → kill-conditions. Decision-maker reads top-down and stops when convinced.

Go deeper: CIA *Tradecraft Primer: Structured Analytic Techniques* (the ACH and Key Assumptions Check chapters); Mathison 1988, "Why Triangulate?" (*Educational Researcher*) on why convergence ≠ validity.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
