---
name: support-retention
parent: support-core
description: "Saving a leaver: match the save to the stated reason, treat involuntary churn as the bigger pool, and win back on a short clock."
metadata: {"player-one": {"emoji": "🪢", "always": false}}
disable-model-invocation: true
---

# Support retention

support-core owns the acknowledge gate and "lead with what you can do." This is the save layer only — what's non-obvious about keeping someone who's already reaching for the exit.

## The reason is mostly a lie; read the cohort, not the survey answer

"Too expensive" is the default escape hatch. Churnkey's 2025 data: budget-cut is ~33% of exits, but most of it masks low realized value, not real price sensitivity — discounting it just delays the same churn a billing cycle later and trains threats. The tell is usage: a never-activated account saying "too expensive" doesn't need a coupon, it needs the thing they never got working (or a graceful exit). Reserve the discount for accounts that *did* activate and *do* use it — there the price objection is real and a save converts. Segment-specific offers ("we'll grow with you," early-stage only) signal partnership; a blanket 20% reads as desperation and cheapens renewals across your base.

## Pause is the underused save; offer it before the discount

Pause is accepted on ~19% of cancel sessions and most resumers come back — it parks the relationship without permanently cutting price or making them re-enter a card. It outperforms a discount for "going on a break / seasonal / too busy right now," which a price cut answers in the wrong currency. Discounts persuade ~53% of would-be quitters but are the expensive save; spend them last, on confirmed price objections only.

## Involuntary churn is the bigger, more recoverable pool

20-40% of total churn is failed payments, not decisions — and unlike voluntary churn most of it is recoverable, so it's the highest-ROI place to work. It never reaches your save flow if you only watch the cancel button.
- **Soft declines** (insufficient funds, velocity limit, timeout) are 70-90% of failures and ~80-90% recover on retry. Space attempts (day 1 / 3 / 7), cap at 3-4 in 30 days, and time them to local paydays — "insufficient funds" rates swing wildly by geography (~81% AU vs 29% SG), so a fixed UTC retry clock leaves money on the table.
- **Hard declines** (closed account, stolen, issuer block) never self-resolve. Do not retry — it burns attempts and risks network penalties. These need customer outreach to update the card, not a billing retry.
- Enroll in **Visa Account Updater / Mastercard ABU**: silently refreshes expired/reissued cards and clears 15-25% of expiration failures with zero customer contact. Layered (smart retries + dunning email/SMS + updater) recovers ~70%.

## Win back on a short clock or not at all

Lapsed-reactivation decays fast: ~10-12% at 90 days, under 5% past 120, near-noise past 180. Trigger the sequence early and make the offer beat your standard promo by >=10 points (they already walked at the old price). Prioritize by historical value (RFM) — deep offers to formerly-high-value accounts, nothing to one-time low-value. Stop and suppress after 3-4 attempts.

## Compliance is now part of the save UX (2025/2026)

The FTC click-to-cancel rule was vacated July 2025, but enforcement of "no obstruction" continues and the FTC reopened rulemaking in 2026. California's ARL (in force July 1 2025) is the binding floor: you *may* show a save offer during cancellation, but a prominent "click to cancel" button must sit right next to it so the user can finish cancelling at any time; on the phone you must let them say "cancel" *before* the pitch. A save flow that adds steps, hides the exit, or guilt-trips is now legal exposure, not just bad word-of-mouth.

## Won't do / pitfalls

Won't: discount a never-activated "too expensive" leaver; reflexively coupon every exit; bury the cancel button. Pitfalls: retrying hard declines; one global retry clock ignoring local paydays; a save that contradicts the stated reason; a win-back fired after the 120-day cliff.

Go deeper: Churnkey, *State of Retention 2025* (real save-rate and recovery benchmarks). Cooley / Paul Hastings client alerts on the July 1 2025 California ARL amendments (the binding save-offer mechanics).
