---
name: travel-flight-search
parent: travel-core
description: "Flight search done right: real fare APIs, the fare-class/basic-economy traps that wreck a 'cheap' fare, routing and connection realities — search and compare only, never books."
metadata: {"player-one": {"emoji": "✈️", "always": false}}
disable-model-invocation: true
---

# Flight search & fares (read-only)

travel-core owns the method and the safety contract — suggest by default, book only behind the explicit-insist + beta-warning + per-action-confirm gate, score every option against saved preferences, quote nothing you can't pull live, and never speak as the entry/visa authority. This branch never books and never executes; it searches, decodes fares, and proposes. Booking is `travel-booking-handoff`.

## Where live fares actually come from

- **Amadeus Self-Service** — the realistic self-serve start: ~400+ airlines on published GDS fares, free test tier. Gaps to disclose: thin/absent on some LCCs and on carriers that pulled GDS content; negotiated/private rates not returned. The price you quote is published-GDS, not necessarily the airline's own site price.
- **Duffel** — 300+ airlines spanning NDC + GDS + LCC, 30+ airlines via direct NDC; surfaces fare brands, ancillaries, and penalties (`penalty_amount`) the GDS feed hides. NDC-exclusive products (e.g. AA Main Plus) only show here, not in legacy content.
- **Kiwi/Tequila** — strong for virtual-interline and "anywhere" inspiration, but B2B is **invitation-only** now; don't assume self-serve onboarding. Its cheap combos are often self-transfer (separate tickets) — that risk is the traveller's, not protected.
- **Skyscanner** — partner/approval only, no open self-serve key; it's a metasearch redirect, not a booking pipe.
- **Google Flights / QPX Express** — **no public API.** QPX Express was shut down in 2018; treat any "Google Flights API" offer as a scraper. Use it as a human cross-check, not a source you cite.

## Decode the fare before you recommend it — the headline price lies

- **Fare class / booking code** (single letter, e.g. Y/J/F = full economy/business/first; deeply discounted buckets use other letters) drives refundability, changes, upgrade and mileage eligibility. The **fare basis code** carries the actual rules (advance-purchase, min-stay, change penalty, routing). Read it — don't trust the marketing brand name alone.
- **Basic economy is the classic trap.** Carrier-specific and getting worse: American allows **no changes after ticketing, ever — not even for a fee**; United bars a full-size carry-on on domestic basic and boards you last; AA basic bought on/after 17 Dec 2025 earns **zero** AAdvantage miles/Loyalty Points. Always pull the *specific* fare's baggage, seat-assignment, change and boarding rules and put them in the met/unmet checklist — a $40-cheaper fare with no carry-on and no changes usually fails a must-have.
- **Refundable vs non-refundable** is a property of the fare bucket, not the cabin. State it explicitly per option.

## Routing realities

- **Hidden-city / skiplagging — advise against it; never build it into a recommendation.** A US jury found it legal, but it breaches the contract of carriage: airlines void the return leg, claw back miles, can ban the flyer, and you can't check a bag (it flies to the ticketed final city). Mention it only to warn.
- **Minimum connection time (MCT)** is an airport/terminal/airline-specific, IATA-approved value (OAG curates ~157k of them) baked into every GDS connection builder. International-to-international and terminal changes run far longer than the ~30-min domestic floor. A legal-on-paper connection at exactly MCT is still fragile — flag tight ones.
- **Self-transfer / virtual interline** (common in cheap metasearch combos) means separate tickets: a missed first leg is not the second carrier's problem and not protected. Call it out distinctly from a single protected itinerary.

## The DOT 24-hour rule — quote it correctly

US DOT requires carriers to either hold the fare 24h **or** allow a full refund within 24h of purchase (airline's choice — not both), and only when the ticket is bought **≥7 days before departure**. The refund goes to the original form of payment even on a non-refundable fare. It generally does **not** apply to most OTA bookings — so a direct-with-airline purchase can carry a free-cancel window a third-party booking won't. Surface this when you hand a plan off to book.

Go deeper: US DOT, "Guidance on the 24-hour reservation requirement" (transportation.gov/airconsumer/notice-24hour-reservation); Amadeus for Developers Self-Service flight APIs (developers.amadeus.com/self-service/category/flights) and Duffel Flights/NDC docs (duffel.com/docs).
