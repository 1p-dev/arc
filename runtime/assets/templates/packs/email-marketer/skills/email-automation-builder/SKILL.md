---
name: email-automation-builder
parent: email-core
description: Lifecycle flow logic — trigger/filter evaluation timing, consumption-cycle delays, and the deliverability traps that hide inside triggered sends.
metadata: {"player-one": {"emoji": "🔄", "always": false}}
disable-model-invocation: true
---

# Lifecycle automation builder

Flows earn ~40% of email revenue from ~5% of sends because they fire at peak intent. The skill is in conditional logic and timing, not copy. Non-obvious mechanics below.

## Trigger filters vs flow (profile) filters — they evaluate at different times
This is the #1 cause of "why did a buyer still get the cart email."
- **Trigger filters** are checked ONCE, at entry, against the event payload. Never re-checked.
- **Flow/profile filters** are re-checked at entry AND before every send step.
- So the rule that must *un-qualify* someone mid-sequence (e.g. `Placed Order since starting flow = 0`) MUST be a flow filter, not a trigger filter. Exit conditions → flow filters; entry gating (consent, event properties) → trigger filters.
- A profile skipped at one step keeps moving but stays skipped at later steps until it exits — it does not "catch up." Design so skipped = effectively exited.

## The flows that carry revenue, with real delays
- **Abandoned checkout/cart** has the highest revenue-per-recipient of any flow (~$3.5+ RPR). First send at **30–60 min**, not hours.
- **Replenishment** converts at 8–15% vs 1–3% for promos. Trigger at **70–80% of the consumption window** (30-day consumable → fire day 20–25), not a fixed 30 days — they've already run out and reordered by then.
- **Win-back** at 60–90 days inactive recovers 5–15%. If they don't re-engage it must feed a sunset, not loop forever.
- Welcome, post-purchase first-30-days, and browse-abandon round out the core set. These beat broadcast purely because they're behavior-triggered.

## Deliverability traps unique to triggered flows
- **Smart Sending (skip recently-emailed) is most expensive exactly where you want it off**: abandoned cart/checkout. Left on, it silently suppresses your highest-RPR sends. Off for cart; on for promos.
- **Checkout-collected emails are a typo-trap pipeline.** Addresses captured pre-consent at checkout (gmall.com, yaho.com) hit typo/spam traps and bounce. Gate the checkout flow on a real consent/validation filter; never blast unverified checkout emails.
- **Sender == recipient** drops the whole flow in spam — guard against the customer's own address landing as the From.
- **ITP / cookie expiry breaks the trigger, not the send.** Safari caps first-party cookie life; a cart from yesterday may have no live cookie today, so `Started Checkout` never fires and the flow looks "broken" when tracking is the root cause. Audit event capture before copy.

## Frequency & engagement gating
- Match cadence to engagement: heavy clickers tolerate 3–4/week; 60-day-inactive get ≤1/week or get suppressed. One cadence for everyone drags deliverability for the whole list.
- Keep spam-complaint rate under **0.1%** (Gmail hard-trips at 0.3%). Triggered volume counts toward this — a misfiring loop blows the threshold fast.
- New subscribers: suppress promo blasts during the welcome window so onboarding isn't diluted by a same-day campaign.

## Static drips are the failure mode
A fixed day 1/3/7/14 cadence that ignores opens/clicks underperforms behavior-adaptive paths. Branch on engagement; act on high-intent signals within 24h. If someone ignored the last three sends, changing the *offer or channel* beats resending the same thing.

Go deeper: Klaviyo Help Center "Understanding flow triggers and filters" (entry-vs-send evaluation rules); Litmus on the Gmail/Yahoo bulk-sender thresholds.
