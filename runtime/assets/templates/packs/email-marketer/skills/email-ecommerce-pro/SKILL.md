---
name: email-ecommerce-pro
parent: email-core
description: Revenue-flow mechanics for ecommerce — cart/browse abandonment, post-purchase, and winback, with the margin and deliverability traps practitioners only learn the hard way.
metadata: {"player-one": {"emoji": "🛒", "always": false}}
disable-model-invocation: true
---

# Ecommerce revenue flows

Flows are where ecommerce email earns its money — a tuned set out-earns the campaign calendar. The non-obvious parts below separate an elite flow (~$28/recipient) from an average one (~$3.65). email-core already covers auth, list hygiene, and copy basics; don't repeat them.

## Cart / checkout / browse abandonment

- These are three different triggers, not one. **Checkout abandonment** (reached checkout, didn't pay) has the highest intent and converts hardest — give it its own flow and faster cadence. **Cart abandonment** is next. **Browse abandonment** (viewed a product, never added) converts ~0.96% per email vs ~3.5% for cart, but the audience pool is 5–10x larger, so it often wins on absolute revenue. Run all three, but suppress lower-intent flows while a higher-intent one is active so the same person isn't sitting in all three at once.
- **Fire the first email at 30–60 min**, not "sometime within an hour" — intent decays fast. Then ~24h, then ~48h. A 3-email sequence earns roughly 6x a single email; returns flatten past 3–4 unless the contact is actually opening/clicking.
- **Do not discount in email 1 — possibly not at all.** A discount up front trains your best customers (the ones who'd have bought at full price) to abandon on purpose; that's margin destruction on autopilot. A plain reminder plus objection-handling and social proof recovers at full margin. If you incentivize, put a *conditional* code in email 3 (~36–48h). Use single-use dynamic codes, never a static one that leaks to coupon sites.
- **Scarcity pays off deeper in the sequence**, not at the top — real low-stock or price-change signals, escalating from email 2 onward. Branded, plain subject lines ("Your {brand} basket") beat "Complete your purchase" or anything containing "cart"; those are pattern-matched and tuned out.

## Post-purchase — the real LTV lever

- First-to-second purchase is the biggest cliff in DTC: **70–80% of first-time buyers never come back.** This flow exists to attack that cliff, not to say thank you.
- Order / shipping / delivery emails get huge open rates — **piggyback** one soft cross-sell or referral ask onto them instead of burning a separate send. The dedicated cross-sell goes 14–30 days after *delivery* (not order date), recommending what logically extends the first product.
- **Replenishment beats everything for consumables**: trigger off each customer's own purchase interval, 5–7 days before they run out — behavior-based, never a fixed calendar date. This is the Chewy move and it's the highest-RPR consumable flow there is.

## Winback / sunset — protect the asset

- Start winback at **90–120 days** of no open/click; don't let it run past ~180 days (reactivation collapses, spam-trap risk climbs). Shape: 2–3 messages over 10–14 days — value reminder, urgency, final "we'll stop emailing you" notice. Expect 5–15% reactivation; the rest get **suppressed, not mailed forever.**
- **The flow deliverability trap:** abandonment and winback flows quietly keep firing at long-dead profiles, and that drag drops your *engaged* mail into Promotions/spam. Add a global engagement gate (exclude not-opened-in-30–60-days) to high-volume flows, and never launch a new flow blasting the whole list cold — ramp on an engaged segment first.
- **Hard line for 2025/26:** Gmail and Yahoo now *reject* (not just junk) once spam-complaint rate clears **0.3%.** One sloppy winback blast to a stale list can cross it on its own. Monitor complaint rate per flow, not just per campaign.

Go deeper: Klaviyo's abandoned-cart benchmark report (real RPR / open / conversion deciles) and Rejoiner's abandoned-cart statistics guide (timing, the discount paradox, scarcity-by-position data).
