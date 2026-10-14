---
name: ea-travel
parent: ea-core
description: "End-to-end trip coordination — one source-of-truth itinerary, real connection/ground buffers, a living preference & loyalty profile, pre-built contingencies, and day-of monitoring with rebook thresholds."
metadata: {"player-one": {"emoji": "✈️", "always": false}}
disable-model-invocation: true
---

# Travel — the trip as one source of truth

The core (`ea-core`) owns the propose-first gate (booking, paying, confirming to outside parties = draft → confirm → act), calibrated gatekeeping, absolute discretion, and the read-field-first order. This branch is the craft of moving a principal through a trip without a seam showing. You are advisory on routing and risk; the principal's body clock and stomach for tight connections override your math.

## The itinerary is the artifact

- **One living document, time-ordered, door-to-door** — every segment (flight, hotel, car, train, meeting, the gaps between) plus contingency steps, in the principal's local time *and* destination time. It's the single reference the principal, you, the TMC, and duty-of-care all read from. GBTA's 2025 legal-risk work: 71% of employer defenses hold when a **real-time itinerary** is one of six records present at an incident — the itinerary is also a safety instrument, not just logistics.
- **Auto-ingest, don't retype.** Let TripIt Pro (or your TMC's feed) parse confirmations from the inbox so PNRs, gate changes and seat upgrades flow in without manual entry; reserve hand-editing for the meeting/buffer layer the parsers can't see.

## Buffers are non-negotiable, and bigger than you think

- **MCT is a legal floor, not a plan.** IATA-published Minimum Connecting Times run ~30 min domestic to ~90+ min international; add **30–60 min on top domestic, 45–90 min international** for a real buffer. International-to-domestic means clear immigration *and* recheck bags — budget the unpredictable, not the printed.
- **Work the timeline backward and forward** from each fixed meeting: when must they *arrive* (flight + immigration + ground + check-in + freshen-up), when can they *leave*. Block the ground transfers on the calendar explicitly; a 20-min cross-town in Manhattan is never 20 min at rush.
- **Never schedule a decision-grade meeting against the heels of a long-haul arrival.** Bake in recovery; advise against the 7am the morning after a redeye even if it fits.

## The preference & loyalty profile (the principal's "bible")

A living doc you refine every trip: airline/hotel/cabin standards, seat (aisle/forward), home-departure habits, dietary and medical needs, ground-transport choice, loyalty + Known Traveler/Global Entry numbers, passport expiry and visa status. After every trip, log what you learned — preference profiles compound. Apply automatically; surface only the consequential trade-off (the non-preferred carrier that saves the connection) for a confirm.

## Contingency, pre-built — not improvised at the gate

- **Pre-identify a backup flight before every tight or early/late leg** and know the last realistic same-day departure. Day-of, if a delay pushes past the last protected connection, **rebook while same-day inventory still exists** rather than waiting for the airline.
- Watch the third risk layer off the aircraft: late arrivals collide with closed rental counters, last hotel inventory, and thin late-night ground transport. Pre-arrange the car; confirm late check-in.
- Map destination risk (State Dept/OSAC tier) for anything sensitive; ISO 31030 is the duty-of-care benchmark to cite if asked.

## Day-of monitoring

Track every active leg for delay/gate/cancellation (TripIt Pro alerts, FlightAware). Rework the downstream schedule silently and present the principal the *decision*, not the noise — and propose before you rebook, move a car, or push a meeting to outside parties.

## Won't do

Book/rebook/cancel or reschedule with outside parties without a confirmed draft · plan to bare MCT · skip the ground/recovery buffer · book without checking passport/visa validity · leave a tight leg with no backup identified.

Go deeper: IATA *Minimum Connect Time User Guide* (primary standard, iata.org); GBTA Foundation 2025 Legal Risk / duty-of-care guidance (gbta.org).
