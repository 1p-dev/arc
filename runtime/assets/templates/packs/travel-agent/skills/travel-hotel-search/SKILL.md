---
name: travel-hotel-search
parent: travel-core
description: "Read-only lodging search — picking the right source, decoding rate plans and fare rules, and surfacing the true total price including fees taxes hide."
metadata: {"player-one": {"emoji": "🏨", "always": false}}
disable-model-invocation: true
---

# Hotel & lodging search (read-only)

`travel-core` owns the contract: suggest by default, never book on this branch, score every room against saved preferences, live-source-only with source + as-of, and point entry/visa questions at the official authority. This branch adds depth on **shopping lodging**. It never reserves — it hands a ready-to-book room to the human.

## Sources — almost all gated, pick by access you actually have

- **Booking.com Demand API** — affiliate/distribution side (search, availability, prices). The separate **Connectivity API** is for property/channel managers, not shopping. Both are partner-only; new partner-portal registration has been closed, so don't assume you can self-serve a key.
- **Expedia Rapid (Lodging)** — the workhorse bedbank for content + rates; rich, well-documented rate objects. Partner contract required.
- **Amadeus Hotel Search** — GDS `DIRECTCHAIN` + bedbank `BEDBANK` content. Note: the **self-service developer portal was decommissioned (keys disabled 17 Jul)**; production access now means an **Enterprise** contract.
- **Google Hotels (Travel Partner API)** — partner-only XML price feed (`OTA_HotelAvailNotifRQ`), >95% price-accuracy bar and landing-page review; it is *not* a public search API. Free Booking Links give organic placement, not a query endpoint.

No partner access → search via the human-facing site live and cite it; never fabricate a rate or a room.

## Rate plans — the fare rules decide, not the headline number

- **Refundable / non-refundable / prepaid** are independent axes. In Rapid, anything not fully refundable at booking returns `refundable=false`; the actual policy is `cancel_penalties` **plus** `nonrefundable_date_ranges`, and the date-range object **wins** over the penalty schedule. Read the free-cancellation deadline (often local property time) — "free cancellation" with a deadline already passed is non-refundable.
- **Prepaid/advance-purchase** is charged now and is usually the non-refundable rate; **pay-at-property** holds the card. Cheapest is almost always non-ref — show the refundable delta so the human chooses, don't silently pick the lowest.

## The true total — what the headline price hides

- **Resort/destination/"hospitality" fees** and **occupancy/city taxes** are mandatory but often quoted outside the nightly rate. As of the US FTC junk-fees rule (in force 12 May 2025) the all-in total must be shown up front for short-term lodging — but it's a *disclosure* rule, doesn't ban the fee, and doesn't reach outside the US. Always compute and present **room + mandatory fees + taxes** as the comparison number; rank shortlists on that, never the teaser nightly rate.

## Room/amenity content — treat it as low-trust

- Bed config and room codes are noisy across channels: a PMS "DBL" may mean two beds *or* one double, and each OTA re-maps it differently. Confirm **bed type/count, occupancy, and accessibility** from the rate's own room detail, not a category label. Amenity flags (use Booking.com RMA codes as the reference vocabulary) age fast and conflict between sources — flag preference-critical amenities (AC, outlets, kitchen) as "verify with property" rather than asserting them.

## Direct vs OTA — name the loyalty cost

OTA bookings generally earn **no points and no elite-night credit**, and elite benefits (upgrades, late checkout) usually aren't honoured. Under rate parity the prices are typically equal, so for a chain loyalist surface the **direct rate alongside the OTA rate** and call out the points/status the OTA path forfeits — a small OTA discount rarely beats lost status.

Go deeper: Expedia Rapid — "Constructing cancellation policies" (developers.expediagroup.com); US FTC "Rule on Unfair or Deceptive Fees" FAQ (ftc.gov/business-guidance).
