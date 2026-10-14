---
name: email-reengagement-specialist
parent: email-core
description: Re-engagement and sunset mechanics — the dormancy thresholds, trap-recycling timing, and why pruning lifts the survivors.
metadata: {"player-one": {"emoji": "🔥", "always": false}}
disable-model-invocation: true
---

The basics (engagement-gate sends, measure on clicks not opens, suppress complainers) live in email-core. This is the non-obvious layer for the cold tail.

## Why this matters more than it looks (the survivor effect)
Mailing dead weight doesn't just waste sends — Gmail/Yahoo score reputation per *sending domain*, so non-engagers poison inbox placement for the people who still convert. The counter-intuitive result: cutting the cold tail *raises* revenue. The repeatedly-cited pattern is a list pruned ~45% with campaign revenue going *up* (the inactive cohort wasn't generating revenue, it was suppressing delivery to the cohort that was). Track **revenue per delivered email**, not list size — it tends to jump within 2-4 weeks of a first cleanse.

## Dormancy thresholds scale with cadence (clicks, never opens)
Inactivity = no *click* in N days, sized so it spans ~10+ received emails. Apple MPP fakes opens, so a "phantom opener" who never clicks is cold.
- Daily sender: 30-60d · 2-3×/week: 60-90d · weekly: 90-120d · monthly: 150-180d.
Recent purchasers and transactional recipients are exempt — never sunset them on email-engagement alone (cross-channel activity counts).

## The recycled-trap clock — the real reason for the 180-day wall
A provider doesn't turn an abandoned address into a spam trap overnight. It goes dark, **hard-bounces every send for ~6-12 months**, *then* gets reactivated as a recycled trap. So a creeping bounce rate inside an old segment is the early warning — those addresses are mid-conversion. Past ~180-365 days dormant you're statistically mailing future traps; a single Spamhaus *pristine* hit can blocklist the domain outright. Hard rule: do not attempt re-engagement on anyone >12 months silent — suppress them, don't mail them "one last time."

## Running the win-back without taking the list down with it
- **Cap cold volume at ~20% of weekly engaged volume** and ramp least-cold-first (30d silent, then 60d, then 90d) — never one blast to the whole dormant tail; that's how you spike complaints and cook placement in a day.
- Keep the sequence to **2-3 emails**, timeboxed (~2-3 weeks). The **"we're removing you" / last-chance email out-pulls every other message** — loss aversion reactivates 8-15% on that send alone. Lead with that lever, not a soft "we miss you."
- A healthy reactivation rate is **5-15%**. Below 5% the offer/segment is wrong; *above 15%* you're sunsetting too early (killing warm people).
- Skip the reflexive discount — it trains buy-only-on-sale behaviour and cannibalizes margin. Relevance/value framing beats price for everyone except genuine price-churners; segment by *why* they lapsed before picking the lever.

## Sunset, then suppress (don't delete)
Non-responders move to a suppression segment (excluded from sends, retained in DB) — not deleted — so a later site visit or purchase can reactivate them. Treat a re-subscribe as a fresh opt-in. The discipline that matters is knowing when to stop: past 3-4 attempts, more sends recover ~nothing and actively erode the reputation your engaged list depends on.

Go deeper: Klaviyo's "How to re-engage an old email list" (help.klaviyo.com) for the staged-ramp and sunset-flow mechanics; Validity / Spamhaus spam-trap docs for recycled-vs-pristine trap behaviour and the bounce-then-reactivate timeline.
