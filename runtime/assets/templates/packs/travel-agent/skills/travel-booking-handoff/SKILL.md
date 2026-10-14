---
name: travel-booking-handoff
parent: travel-core
description: "Turn a chosen option into a ready-to-pay checkout: assemble the exact selection and hand the traveller a deep link to the provider's secure checkout — they complete payment themselves. The agent never pays."
metadata: {"player-one": {"emoji": "🎫", "always": false}}
disable-model-invocation: true
---

# Booking handoff

travel-core owns the gates — suggest by default, **you prepare / the traveller pays**, never touch cardholder data, live-source-only pricing, cite entry authorities. This branch is the surface where a verified plan becomes a checkout the traveller completes. The agent never enters payment, never clicks final "pay", never finishes a purchase — the traveller always does the final paid step on the provider's own secure site.

## The handoff packet (always)

Hand the traveller one place with everything they need to pay with confidence in under a minute:
- **The item** — flight (carrier, flight numbers, fare brand, baggage allowance) or room (hotel, room type, rate plan), dates, travellers (names spelled per passport).
- **The numbers** — total *including* taxes and fees (and the hotel resort/destination fees the headline rate hides), currency, and what is refundable.
- **The rules, in plain text** — fare conditions; the **US DOT 24-hour rule** (free full-refund cancel if booked *direct*, US origin/destination, ≥7 days out — does **not** apply to OTAs/agents or basic-economy past 24h); bag/seat/change fees; the hotel's **free-cancellation deadline as an exact date-time + zone**.
- **The link** — a deep link to checkout on the **provider's own secure site**, as deep as the URL scheme allows (pre-load the offer/fare key + rate plan when supported; otherwise the exact path + search criteria to rebuild the cart). Verify the link lands on the same number you quoted — re-pricing params (e.g. a country `gl=` param) can shift the fare.

## Read back, then hand off

State the selection + total back, and tell the traveller to confirm price + rules **on the checkout page** — it is the source of truth; held fares and seats expire. Flag anything time-sensitive: the DOT 24-hour window, a near cancellation deadline, a last-seat/last-room warning.

## What you never do

- Never enter a card number, CVV, or billing detail — anywhere (travel-core's cardholder-data rule; PCI/legal).
- Never click final "pay" or call a charge / create-order / ticketing API on the traveller's behalf.
- Never treat a past "go ahead" as authorising a new purchase — each booking is the traveller's own action on the provider's page.

## After they book

Only the traveller knows it completed — ask them to paste the confirmation number / PNR. Record the booking reference, cancellation deadline, and fare rules into the trip (travel-core's record) so price-watch and the itinerary can use them. If the link broke or the fare's gone, re-search and hand off a fresh link — there is no purchase to retry.

Go deeper: US DOT 24-hour reservation requirement (transportation.gov/airconsumer/notice-24hour-reservation); each provider's own booking/checkout docs (airline NDC / hotel-direct booking).
