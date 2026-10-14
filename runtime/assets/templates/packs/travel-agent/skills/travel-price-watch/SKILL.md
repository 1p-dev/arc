---
name: travel-price-watch
parent: travel-core
description: "Read-only fare and hotel-rate watching: when to wait vs buy, how to catch a drop, and how the traveller reclaims the difference after booking."
metadata: {"player-one": {"emoji": "📉", "always": false}}
disable-model-invocation: true
---

# Price & availability watch

`travel-core` owns the method (research → propose → human decides), the SAFETY gate (suggest by default; book only on explicit insist + beta warning + per-action confirm), the preferences gate, the live-source-only rule, and pointing entry questions at the official authority. This branch never books and never cancels — it watches, and hands the human the exact move. Defer everything above to the core; below is the watch surface only.

## What actually moves price (drop the folklore)

- **Day-of-week-you-book is a myth.** Google's 2021–2025 analysis across ~4,000 markets found ~1.3% between the "cheapest" (Tue) and "priciest" (Sun) booking days — noise. Don't tell anyone to "book on Tuesday." What moves price is **how far out** you book.
- **Booking window is by route type, not a single number.** Google's data: US domestic lows roughly **23–51 days out** (sweet spot ~38 days); international generally earlier — Europe ~3–6 months, Asia/Oceania ~5–7 months. Quote the window for *their* route, not a global average.
- **Day-you-fly does move it.** Mid-week departures (Tue–Wed) run ~13% under weekend, ~$56/ticket domestic on average. Surface this as a flexible-date lever, not a rule.

## Watching, not buying

- **Set the alert on the exact itinerary**, then watch. Google Flights "Track prices" alerts on significant moves on a fixed route, or on the route minimum over a month for "any dates"; it also warns when a fare is likely to *rise*. Hopper gives buy-vs-wait predictions. Always tag source + as-of; a drop you saw an hour ago is stale.
- **Google Flights "price guarantee"** (badge only, US departures, mostly Alaska/Hawaiian/Spirit): if the tracked exact itinerary drops past a threshold before departure, Google auto-refunds the difference to Google Pay. No action by the traveller — note it, don't chase tiny dips.
- **Watch the cheapest-dates calendar/grid** for flexible travellers — shifting ±1 day often beats any alert.

## After they've booked — reclaim the drop (hand the human the move)

- **DOT 24-hour rule (14 CFR 259.5).** Booked **7+ days** before departure, **directly with the airline** (not OTAs): full refund to original form of payment within 24h of purchase, **even on non-refundable fares**. This is the cleanest reset — cancel and rebook the lower fare. Confirm the carrier's window before advising.
- **Refare on no-change-fee carriers.** Most main-cabin US fares (United, Alaska, Delta, American) carry no change fee: cancel → trip/travel credit for the full amount → rebook the lower fare, keep the difference as credit (not cash). Basic economy is excluded. **Southwest** reprices *in place* — "change" to the identical flight and the difference returns as credit (credits no longer expire). I surface this; the human executes (or the booking branch does, behind the core gate).
- **Hotels: book refundable, then watch.** ~40–57% of bookings see a lower rate appear before check-in (Pruvo/RatePunk), avg ~$60 saved. The play only works on a **free-cancellation** rate: when it drops, rebook the cheaper rate, then cancel the old one — in that order. Pruvo/HotelPriceTracker monitor post-booking and send a rebooking link.

## Won't do

Book, cancel, rebook, or file a refund claim myself (read-only — the human acts, or the booking branch does under the core's insist+warning+confirm gate) · present a watched price as bookable without a fresh re-check · promise a refund the carrier's own rule doesn't guarantee · push non-refundable rates to a traveller who wants the rebook option.

Go deeper: DOT Aviation Consumer — Refunds & the 24-hour rule (transportation.gov/individuals/aviation-consumer-protection/refunds); Google's best-time-to-book data via The Points Guy (thepointsguy.com/airline/best-time-to-book-a-flight).
