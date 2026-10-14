---
name: outbound-icp
parent: outbound-core
description: "Derive the ICP from closed-won/lost evidence, set hard disqualifiers, tier by fit×win-rate — and route around the CRM data that lies to you while doing it."
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Build the ICP from what won, not what you hoped for

outbound-core already owns the order (ICP before list) and the tiering principle. This is the build method and the traps that make most ICPs aspirational fiction.

## The closed-lost field is poison — route around it
Reps pick a dropdown reason; it matches the buyer's actual reason only **~15% of the time**, and **~44% of recorded reasons are outcomes, not causes** ("lost to competitor" says what, never why). Treat the closed-lost reason column as untrustworthy. Worse: reps mark deals lost early to clear quota pressure, so the loss set skews toward deals they gave up on, not deals that were truly unwinnable. Build negative profiling from the observable *firmographic/technographic facts* of lost accounts (size, stack, missing prerequisite, no reachable economic buyer) — not from the stated reason. For the real "why," the only reliable source is a short neutral win/loss interview (4-5 drivers per buyer), never the CRM.

## Beware survivorship bias
Closed-won-only analysis tells you what your winners share — but every trait of your winners is also shared by accounts you lost or never pursued. A trait is ICP-predictive only if it appears in winners *and is rarer in losers*, i.e. it separates win-rate by segment. If a dimension doesn't move win-rate when you cut by it, drop it; it's describing your customers, not predicting fit. Validate like a classifier: high-ICP-score deals must close materially more often than low-score ones, or the score is noise.

## Sample-size floor (and the high-ACV escape hatch)
You need **~50 closed-won minimum, 90-100+ for confidence** before firmographic patterns are real and not three loud anecdotes. Enterprise (>$100K ACV) teams win only **12-18%** of deals and rarely have 50 wons — don't fake a statistical ICP from 9 deals. Instead interview the top ~10 accounts directly, extract the 3-5 shared traits (industry, trigger, stack), and treat that as a hypothesis to falsify, not a finished profile.

## Fit is not timing — and timing is the money question
**40-60% of perfect-firmographic-fit accounts are not in a buying motion right now.** A perfect-fit, no-trigger account is next-year pipeline; a moderate-fit account actively evaluating vendors is this quarter's revenue. Tier on fit, but gate *sequencing* on a live trigger. Real fit-adjacent signal worth weighting: prior relationship — a "known contact" closes ~37% vs ~19% cold.

## Hard disqualifiers earn their cost
Negative scoring isn't politeness, it's arithmetic of attention. One documented case: adding disqualifiers cut lead volume **-40%** but lifted win-rate **+22%** — fewer, denser, winnable. A model with only positive points always over-scores bad accounts. Make disqualifiers binary and structural (missing tech prerequisite, no reachable economic buyer, churn-heavy segment), not soft point deductions that a hot streak can override.

## Decay is measurable
Re-derive quarterly. The specific alarm: if any segment's win-rate drops **5+ points over 4 quarters**, the buyer or competitive set has shifted there — that segment's ICP is stale, not your execution. Quarterly refreshers beat annual ones by ~20-35% on MQL→won.

Go deeper: Clozd, *5 Lies Your CRM Is Telling You About Your Buyers* (the 15% / 44% data); Lincoln Murphy on success-based ideal-customer fit.
