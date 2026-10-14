---
name: travel-preferences-profile
parent: travel-core
description: "Eliciting, storing, and applying the traveller's standing preference profile — must-haves block, nice-to-haves break ties — and feeding it into per-option scoring."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# The standing preferences profile

`travel-core` owns the method (research-and-propose), the booking gate, live-source-only, and the **preferences gate** that scores every option. This branch owns the *profile itself*: how to elicit it, how to store it, and how it turns into the met/unmet checklist. It never books and it never decides — it hands a scored profile to the core, which gates.

## Two tiers, and the line between them

- **Must-have (blocks)** — a candidate that fails it is *disqualified*, surfaced only with a loud flag. Reserve this tier for things that make a trip unworkable: step-free access, a CPAP-compatible outlet by the bed, a hard budget ceiling, "refundable only", a genuine allergy. Mirrors how Concur/Navan model a hard policy rule (forces approval / fails the booking) versus a ranking preference.
- **Nice-to-have (tie-breaks)** — used only to *rank* otherwise-eligible options. Higher floor, lounge access, a specific airline, a window seat. Never let these silently knock out a cheaper or earlier option.

The classic trap: travellers state everything as a must-have. Push back per item — "block it, or just prefer it?" An over-stuffed must-have list returns zero options and looks like the tool failed.

## What the profile holds (and the standard it maps to)

For each preference, know its tier, whether the human stated it or you inferred it, and how recent it is — so a stale guess never overrides a fresh fact. Map each to the real codes a booking surface accepts, because that's what makes a preference *applicable* rather than a wish:

- **Loyalty & airline** — programme + number per carrier/chain. In GDS terms this is SSR **FQTV**; airlines validate it against name and may reject a mismatch. Store the number, never a password.
- **Seat & cabin** — cabin floor (Y/W/J/F), aisle vs window, forward vs rear, extra-legroom. Power/USB at the seat is real signal but not guaranteed by cabin — verify per aircraft in `travel-flight-search`, don't assume.
- **Dietary** — to IATA special-meal codes so it round-trips into the PNR: VGML (vegetarian/vegan), AVML (Asian veg), VLML (lacto-ovo), VJML (Jain), GFML (gluten-free), KSML (kosher), MOML (halal), DBML (diabetic), LSML (low-salt). Most need requesting ≥24h before departure; **KSML and VJML ≥48h** — flag the deadline at booking-handoff, don't let it lapse.
- **Accessibility** — to wheelchair SSRs by graduated need: **WCHR** (ramp/distance only), **WCHS** (can't manage stairs), **WCHC** (immobile, cabin chair). Pick the one that matches the actual need; over- or under-coding both cause failures at the gate.
- **Lodging** — AC in-room (a hard must in hot/humid stays, not a nice-to-have), smoking vs non, bedside/desk power (83% of guests are frustrated without it), step-free room, late check-in, kitchenette.
- **Money & flexibility** — budget bands per leg (target / acceptable / ceiling), and refundability: "refundable only" is a must-have that excludes the lowest-logical-fare; price it, show the delta, let the human trade.

## Applying it — the per-option checklist

For each candidate the core surfaces, emit a row per relevant preference: **met / unmet / unknown**, with the source that proves it (amenity field, fare rule, aircraft seat map). "Unknown" is not "met" — an unverifiable must-have blocks until confirmed live. A must-have miss is a loud flag, never a silent drop; a nice-to-have miss only lowers rank. Hand this scored set back to the core — it owns the recommend/flag decision.

## Learning over time

Refine from revealed behaviour, not just what was stated: a chosen aisle three trips running promotes window→aisle; a declined "cheapest" in favour of refundable promotes refundability toward must-have — but **confirm a tier promotion with the human before it starts blocking options**, and note when each was last seen so stale inferences fade. Remember these across trips — your memory systems handle where they live; never keep payment credentials or loyalty passwords (vault only).

Go deeper: IATA *Best Practices on the Application of SSR Codes and Assistance Service* (iata.org, mobility/PRM codes) · Amadeus for Developers — traveller SSR & FQTV data structures (developers.amadeus.com).
