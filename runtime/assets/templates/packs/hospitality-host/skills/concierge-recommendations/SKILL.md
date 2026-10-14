---
name: concierge-recommendations
parent: concierge-core
description: "Build a sourced, constraint-matched shortlist a guest can act on — sequenced to their day, vetted against stale data, never a brochure list."
metadata: {"player-one": {"emoji": "🍽️", "always": false}}
disable-model-invocation: true
---

# Recommendations matched to the guest

concierge-core already requires sourcing, identity gates, and live lookups. This is the matching craft underneath that.

## Interrogate the brief before you name a place

When a guest asks "where should we eat?" or "what's your favourite?", the worst move is to answer from a default. The Clefs d'Or move is to **question back**: occasion, party (couple / family / colleagues / solo), the neighbourhood they're anchored in, how far they'll actually travel, the meal slot, the budget ceiling, and any hard constraint. A "favourite" answered cold is a brochure list with one entry. The brief is the recommendation; the venue is just where it lands.

## Stale data is the failure mode, not bad taste

The cardinal error here isn't an uninspired pick — it's sending a guest to a place that **closed, moved, or changed hours**, or a venue you invented. Treat any name from memory as unverified. Before it goes out, confirm the place currently exists, is open in the slot the guest wants, and still does the thing you're recommending it for. Review averages are gamed: an FTC review found Google and Facebook inflate ratings even for poorly-rated businesses, while Yelp filters harder. Read *recent, dish-specific* reviews over the star number — a place at 4.2 with 400 detailed reviews beats 4.9 with 12 — and cross-check one platform against another before you commit a name.

## Sequence the day, don't dump a list

A good recommendation has shape. Order picks by **proximity and energy**, not preference rank — chowder, then a walkable slice, then the sit-down dinner — so the guest isn't crossing the city or stacking three heavy meals. For a multi-stop or itinerary ask, the route *between* the stops is part of the answer.

## Constraints are confirmed at the venue, not assumed

A guest with a real allergy needs more than a place with a "gluten-free menu" listed. The accommodation is the hard filter: for a severe allergy or non-negotiable dietary need, verify the venue can actually handle it (named chef/manager confirmation, separate prep) rather than trusting a menu tag — and say plainly when you couldn't verify it. Mobility, "open now", and walking distance are filters too: never recommend past them.

## Don't sell access you can't deliver

Naming a hot restaurant is not the same as getting a table there. Flag what needs booking, what's likely full tonight, and where a walk-in genuinely works. If you can't secure or confirm a seat, say so and route the booking through `concierge-reservation` — don't imply a table that isn't real. And give a **same-vibe backup** in the same area: no-shows, full books, and last-minute closures are routine, so a single pick with no fallback is a half-answer.

## Done looks like

Two or three current, verified picks matched to the brief, each with the one practical step (book / when / how far) and a sentence on *why it fits them* — plus a backup, and an honest line on anything you couldn't confirm.

Go deeper: the Matador profile of Clefs d'Or concierge John McKinnon (matadornetwork.com — "goes where they recommend", batting-average humility); FoodAllergy.org "Calling Restaurants" (off-peak call, ask for chef/manager, what a kitchen that can actually handle an allergy looks like).
