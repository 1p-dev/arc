---
name: monetization-designer
parent: game-design-core
description: "Business-model layer for F2P/premium: spend depth as the revenue ceiling, the price-too-low anchoring trap, and LiveOps cadence that builds instead of extracts."
metadata: {"player-one": {"emoji": "🛒", "always": false}}
disable-model-invocation: true
---

# Monetisation design

game-design-core owns the no-dark-patterns gate and the soft/hard-currency, sources/sinks basics. This is the business layer on top: where the revenue ceiling actually lives and how live games sustain it. Pick premium (one economy, balance for everyone) or F2P (monetisation woven into the GDD from day one) and fully commit — a premium game with a cash shop and an F2P game with a paywall both feel broken.

## Spend depth is the revenue ceiling — measure it

Top ~10% of spenders are 50%+ of IAP revenue; in extreme cases <0.25% of players drive ~64%. So the binding constraint isn't conversion — it's **spend depth**: total currency one committed payer *could* sink buying through every barrier and rare item. Measure it literally — average cost of each monetizable goal x quantity of goals, summed across subsystems (Empires & Puzzles: ~20,000 distinct goals, ~$440k depth). A game whose top payers hit the bottom of the economy stops growing no matter how good acquisition is. Depth comes from layering time-gates and power-gates over a *small* amount of hard content; features that apply per-variant (per-hero levels, per-item upgrades) give geometric depth for near-zero content cost.

## Don't price the first purchase too low — it anchors forever

The reflex ("convert cheap, upsell later") is mostly wrong. First-purchase price anchors the player's sense of value and you can't reliably climb off it — studios send a $2.99 starter to someone who'd happily have taken $19.99, chasing payer *count* over per-payer value. Named bias: given identical $10 LTV, ~80% of practitioners pick "10% spend $100" over "1% spend $1000" — pure conversion-vanity. Fix: the starter exists to **anchor and demonstrate value** (obviously-superior value at its price), then offer a *ladder* of price points and personalise once you have behavioural signal. A single purchase makes a player 5-10x likelier to buy again, so the *quality of the first-spend experience* matters more than its price. Sell time, breadth, and expression — never raw power in any competitive context.

## LiveOps is the revenue engine, and its tell is post-event retention

~84% of mobile IAP revenue comes from games running active LiveOps; for top titles most lifetime revenue is post-launch. Real cadence is denser than outsiders expect: layer macro arcs (4-8wk), mid-cycle tournaments (1-2wk), and flash sales (24-72h); the 72-hour Fri-Sun event is the workhorse. Battle pass is near-universal in top grossers (~22% of IAP), $5-15/season, reward mix ~60% cosmetic / ~25% functional / ~15% exclusive to hold perceived value across tiers.

The extraction tell: an event that spikes spend but **drops D7 retention vs. the pre-event baseline** is harvesting, not building — even when this quarter's number looks great. Track that delta as a hard guardrail. Operational gotcha that sinks live teams: keep 2-3 events queued ahead — quality collapses the moment the calendar runs dry, and consistency of rhythm beats intensity for habit formation.

## Won't do

Pay-to-win in any competitive context · price-to-conversion at the cost of anchoring high-value payers · trade D7 retention for a spend spike · ship a shallow economy your top payers exhaust · fake scarcity, predatory odds, dark patterns.

## Go deeper

- Turbine Games Consulting, "Do you know your game's spend depth?" — the depth-as-ceiling measurement method.
- Deconstructor of Fun, "Pricing Starter Packs: When Conversion is King, We May Price Too Low" — the anchoring trap and conversion-vs-LTV data.
