---
name: email-ab-test-strategist
parent: email-core
description: Designing email experiments that actually resolve — sizing, picking the metric that survives Apple MPP, and not calling fake winners.
metadata: {"player-one": {"emoji": "🧪", "always": false}}
disable-model-invocation: true
---

# Experiment design and significance for email

Most email A/B "wins" are noise. The job is to design tests that can actually resolve, then refuse to call ones that can't.

## Power first — most tests are dead on arrival

Run the math before designing the variant, not after. To detect a realistic ~20–30% relative lift at 80% power / 95% confidence on a 2% conversion baseline you need roughly **9,800 recipients per arm**. Practitioners testing on conversion use a rule of thumb of **~20,000 per cell** (40k total). Under ~1,000 per arm, do not test — you cannot detect any lift you'd plausibly get, and a "significant" result at that size is almost certainly a false positive. Better to ship best-practice copy and spend the list elsewhere.

Small list, real hypothesis? **Stack the same test across multiple sends** and pool the results to accumulate sample. Don't run a fresh underpowered test each send.

## The metric is the whole game — and opens are dead

Apple Mail Privacy Protection pre-fetches your tracking pixel on delivery, so ~half of all "opens" are bots that never read the mail (Apple is ~49% of opens). **Open rate is no longer a testable metric** — a subject-line test scored on opens is measuring noise. Test subject lines on **clicks, replies, or conversion**. Because clicks are rarer than opens, this forces **50/50 splits** (not the old 10/10/80 winner-rollout pattern) to hit power.

Score on the metric closest to money: **conversion rate, or revenue-per-email-sent (RPE)**. A curiosity/clickbait subject can win opens and clicks while *losing* revenue — overpromise pulls the click then the buyer bounces. Always carry the winner downstream to conversion before declaring it; a variant that lifts clicks 50% but cuts signups is a loss.

## Don't call fake winners

- **Fix the sample size before you start.** The single most damaging mistake is *peeking* — watching daily and stopping when the bar turns green. ~57% of called "winners" wouldn't have held to their planned sample. ESP "auto-pick the winner" features do exactly this; treat them as a random number generator with a nice UI unless they use **sequential testing** (which raises the significance bar for early peeks).
- **Lift is relative, not percentage points.** 2% → 3% conversion is a **50% lift**, not "1%". Lift = (test − control) ÷ control. State the hypothesis in relative terms so you size for the right minimum detectable effect.
- **Inconclusive is a real, useful result** — it means that lever doesn't matter for this audience. Bank it and test a different lever, don't re-run hoping for green.

## What's worth testing at all

Rank by expected lift, not by ease. Structural levers (offer, send-time/cadence, segment targeting, the from-name/sender) move the needle far more than button color or emoji. Before testing send strategy, run a **holdout** (a segment that gets *nothing*) — A/B tells you which version is better; only a holdout tells you the campaign beats sending nothing at all, i.e. true incremental revenue.

Go deeper: Jeanne Jennings, *Email Optimization Shop* (per-cell sizing, RPE, percentage-point trap); Analytics-Toolkit, "Designing successful A/B tests in Email Marketing" (peeking, sequential).
