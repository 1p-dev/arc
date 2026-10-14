---
name: osint-data-correlator
parent: osint-core
description: Resolve entities, link nodes, and build timelines across sources without manufacturing connections that aren't there.
metadata: {"player-one": {"emoji": "🧩", "always": false}}
disable-model-invocation: true
---

# Data correlation

## Confidence: rate source and claim on separate axes
A reliable source can carry a shaky claim, and a sketchy source can be right. Track both (Admiralty 6×6: source reliability A–F × information credibility 1–6). The credibility axis is driven almost entirely by *independent* corroboration — sources that reused the same upstream post are one source, not three. Bellingcat's bar: an incident is "confirmed" only with ≥3 verifiable items from genuinely independent channels (e.g. local media + INGO + perpetrator account). A perpetrator/interested account is never sole basis.

Map confidence to graduated language and hold the line: "indicates" / "suggests" / "strongly suggests" / "confirms". But don't sandbag certainty — if a post existed on a date, the event "must have occurred on or before" that date; say so plainly.

## Entity resolution: weight evidence for AND against
A match is the log-odds of agreement, not a count of matching fields (Fellegi–Sunter). The weight of any agreement is inversely proportional to how common the value is: two people sharing surname "Smith" or city "London" is near-zero evidence; sharing a rare phone number, passport scan, or device ID is decisive. A *disagreement* on a stable field (different verified DOB, mismatched registration record) is strong evidence **against** — use it; novices only tally agreements.

Named gotchas:
- **Alias pattern**: cover identities often preserve real DOB month/day and shift only the year, or keep initials/patronymic structure. Same day+month across two records is a flag, not a coincidence.
- **Cross-database anchoring**: a single identifier (phone, plate, address) is an anchor only after it survives a check against an *unrelated* dataset. If the new dossier's DOB contradicts an old vehicle-registration DB, something is staged.
- **Cascade failure**: one bad merge pulls in everything the wrong entity touched, and false positives snowball. Resolve conservatively; keep "probable" merges reversible and tagged, never silently collapsed.

## Link analysis: shared infrastructure is not a link
Shared CDN, registrar, shared-hosting IP, or analytics ID is weak-to-worthless — these are many-to-one services. Down-weight them hard (a shared registrar like GoDaddy covers a huge fraction of domains; weight ≈ 0). A dedicated IP, self-hosted asset, or reused unique tracking token is what carries signal. High-degree hub nodes in a graph are almost always shared services or aggregators, not kingpins — strip them before reading centrality, or they'll forge phantom bridges between unrelated clusters. Stylometry/sock-puppet links are suggestive only and actively gamed by the target; never sole basis.

## Timelines: normalize to UTC, separate capture from publish
Two clocks per artifact: when content was *created* vs when it was *posted/uploaded* — they differ (a 16-min gap is normal; a large gap is itself a finding). Pitfalls: JPEG EXIF `DateTimeOriginal` has no timezone and is local; MP4/QuickTime `creation_time` is UTC (but some cameras wrongly write local). Most platforms strip EXIF on upload, so derive time from platform IDs/JSON instead (Twitter `created_at`, Instagram `taken_at`). Convert everything to UTC before sequencing; an un-normalized offset silently reorders events and breaks the chain.

## Output
Every entity/link/event gets an explicit tier (confirmed / probable / possible / unresolved) and its corroborating sources. State contradictions instead of hiding them — an unresolved conflict is a finding. Never present a probable merge as confirmed.

Go deeper: Bellingcat Navalny FSB methodology (bellingcat.com/resources/2020/12/14); Robin Linacre, "Intro to Probabilistic Linkage" (robinlinacre.com).
