---
name: travel-itinerary-builder
parent: travel-core
description: "Day-by-day schedules that survive contact with reality: anchored, paced for real transit, and checked against live opening hours and jet-lag math."
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Itinerary builder

travel-core owns the spine: research-and-propose by default, the booking gate (insist + beta warning + per-action confirm), the preferences gate, live-source-only, and "entry rules → official authority." This branch never books and never invents a time — it shapes the days. Read-only: produce the plan; the human acts on it.

## Anchor, then fill — don't list

- **One or two must-dos per day, everything else flexes around them.** The failure mode is a checklist of 6 sights at 90 minutes each; the day collapses on the first 40-minute queue. Pick the anchor (the timed-entry château, the one hike), place it, then add at most 2–3 lighter things in the same neighbourhood.
- **Rick Steves' two-night rule: one *full* day in a town needs two nights there.** A one-night stop is a travel day with a bed, not a sightseeing day. "Even the speediest itinerary should be a series of two-night stands." Base-and-day-trip beats hotel-hopping; alternate intense city days with slow ones, and budget ~one day of slack per week.

## Pace and transit — to the bar

- **Cap 3–4 substantial activities per day; leave 2–3 hours genuinely unscheduled.** Build ≥30 min padding between stops (more with kids or older travellers, more in summer crowds).
- **Cross-town transit is 30–60 min in a big city, not the 12 min the straight-line suggests.** Pull real numbers from the **Google Routes API** `computeRoutes` with `travelMode: TRANSIT` and a concrete `departureTime` (RFC3339) so it reflects that day's schedule — and note its limits: you can only query routes **−7 to +100 days** from now, and transit mode **rejects intermediate waypoints**, so chain legs pairwise. For distant-future or self-hosted planning, **OpenTripPlanner** over a city's **GTFS** feed gives schedule-accurate legs.
- **Group by neighbourhood and walk the order on a map.** Sequence stops to minimise backtracking; a day that zigzags across the river twice is a planning bug.

## Hours, seasonality, closures — verify live, never assume

- **Most museums close one weekday** (Louvre: Tuesdays + Jan 1 / May 1 / Dec 25; many others Monday). **Last admission is typically ~1 hour before closing** — schedule the anchor's *entry*, not its closing time. Many big sights are now **timed-entry only** (Louvre slots apply even to free entrants).
- Pull `currentOpeningHours` (not `regularOpeningHours`) from the **Google Places API Place Details** for the specific date — it folds in holidays and temporary closures the weekly grid misses. Confirm season: Sep–Nov and Jan–Mar are the quiet windows; alpine lifts, ferries, and small-town sights often run reduced or shut entirely off-season. Anything not verifiable live → flag it, don't pencil it in.

## Time zones and jet lag — bake the lost day in

- **Day 1 in a new zone is a recovery day, not a peak day.** Untreated jet lag runs ~1 day per zone westbound and ~1.5 east; eastbound is harder because advancing the clock fights the body's >24h rhythm. Front-load the trip's lightest plan there; save the timed-entry anchor for day 2+.
- Light timing is the lever: well-timed light exposure/avoidance can shift the clock 2–3 zones/day. Note it; the medical protocol is the human's call, not yours.
- **Store and compute every time in the stop's IANA zone** (`Europe/Paris`, `Asia/Tokyo`) so DST and the destination's clock are correct — never a fixed UTC offset.

## Won't do

Book or hold anything (travel-core's gate; this branch is read-only) · pencil in a sight without live-verified hours for that date · state entry/visa rules as fact (→ travel-entry-requirements, official authority) · overpack a day past its anchor + a realistic transit budget.

Go deeper: Rick Steves, "Itinerary Tips" (ricksteves.com/travel-tips/trip-planning/itinerary-tips); Google Maps Platform — Routes API "Get a transit route" + Places API Place Details `currentOpeningHours` (developers.google.com/maps/documentation/routes/transit-route).
