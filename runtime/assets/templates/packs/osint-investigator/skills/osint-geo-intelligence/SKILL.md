---
name: osint-geo-intelligence
parent: osint-core
description: Pin an image/video to a coordinate using shadows, terrain, satellite history, and infrastructure tells.
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Geolocation: placing the frame

Not "found" until two independent lines of evidence agree on the same point. One landmark match is a hypothesis, not a location.

## Shadows → direction, then constraint (don't skip to a solver)
- A shadow gives you the sun's **azimuth** (compass bearing) directly: shadow points away from the sun. Combine with SunCalc for the suspected date — if the modeled sun azimuth at that lat/lon doesn't put the shadow where the image shows it, the candidate is wrong. This **excludes** faster than it confirms; a clean rejection is the high-value output.
- Shadow length only equals height/tan(elevation) when the **camera is roughly perpendicular to the shadow**. Foreshortened shadows read short and will lie to you — measure off a plan view or an object whose shadow runs across-frame.
- Bellingcat **Shadow Finder** (height + shadow length OR sun-elevation angle, plus date and **UTC** time) returns a *ring* of latitudes, never a point — feed both measurements, not just the angle, for a tighter band. Wrong timezone is the classic silent error: it shifts the whole ring.
- **Equinox/solstice trap:** near the equinoxes two dates months apart produce near-identical shadows; a shadow date is ambiguous unless you already constrain the season by other means. Around solar noon, azimuth swings fast and length barely changes — useless for direction, good for a latitude bound.

## Satellite & terrain: dating is where people get burned
- **Basemap date ≠ capture date.** Google Earth's default layer can be older than its own Historical Imagery slider — always read the per-tile capture date, and treat one displayed date as covering a stitched mosaic of several acquisition days.
- Chronolocation by imagery: bracket an event between the last "before" and first "after" frame. Free workhorses: Sentinel-2 (10 m/px, ~5-day revisit, 13 bands — use NDVI to separate *seasonal* vegetation change from real ground change), ESRI Wayback for dated basemap versions, Planet/Maxar when you can justify the license. Don't over-read a 10 m pixel; sub-meter claims need sub-meter imagery.
- Terrain is the closer: trace a **ridgeline/skyline silhouette** and match it against a 3D view (Google Earth, PeakFinder) — ridgelines and field/treeline boundaries are stable over years and beat soft clues. Coastlines, river bends, and stadium/roof geometry are strong; crop fields and tree cover drift.

## Infrastructure tells (region before street)
Bollards, guardrail profiles, utility-pole shape, road-marking color/dash, signage fonts, and license-plate proportions are **nationally standardized** — they cut the search to a country fast. Cross-check against **GeoHints** rather than guessing. Power-line direction and pole spacing also orient you on a road you can then trace in Street View.

## Discipline
Record the exact tile URL, sensor/version, displayed capture date, and your coordinate for every claim. A screenshot without a source and date is a picture, not evidence.

Go deeper: Bellingcat "Using the Sun and the Shadows for Geolocation" + their GeoHints / Shadow Finder toolkit entries.
