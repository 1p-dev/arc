---
name: content-auditor
parent: content-core
description: "Audit a content library at scale: detect decay from GSC/GA4 signals, decide prune/improve/consolidate/leave on real criteria, and handle removed URLs without bleeding equity."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# Content auditing

content-core owns the outcome gate, the keep/update/consolidate/retire framing, the cannibalisation gate, and "decide its fate on the data, not the calendar." This is the mechanics layer — how you find the rot, score it, and act without breaking what's working. Don't re-derive the gates here.

## Inventory at scale (not a spreadsheet by hand)
- Crawl the full site, then layer performance on the crawl — never audit on GSC alone. Screaming Frog with GA4 + GSC APIs (12-month lookback) joins clicks/impressions/CTR/position and sessions/conversions to every URL in one export; that joined table is the audit, not the crawl.
- Near-duplicate / semantic-similarity clustering surfaces overlap and thin pages a URL list hides. Filter to a review list by threshold; don't open 30k pages by hand.

## Decay detection — read the curve, not the snapshot
- Every winning page runs spike → trough → growth → plateau → **decay** (Animalz). Decay is a smooth 8–16+ week slide at ~1–2%/week; left alone, a page losing 100 clicks/mo today loses 600–800/mo within a year. Catch it in the slide, not at the cliff.
- **Impressions fall before clicks; position drifts page 1 → page 2** — that lead is your early warning. The actionable flags: organic traffic down >20% over 90 days; target-keyword position dropping >5 spots; CTR falling while impressions hold steady (the SERP changed under you — AI Overview, new feature, fresher rival). No new referring domains in 6+ months is a staleness tell, not a decay one.
- Second curve now: AEO health. A page can hold its Google rank and quietly stop being cited by ChatGPT/Perplexity/AIO. Track citation/mention rate separately; SEO health alone measures half.

## The decision — improve / consolidate / prune / leave
- **Improve** when there's equity to defend: ranks for valuable terms or holds backlinks but the info/structure decayed. "Page 2 → page 1" refreshes deliver the outsized wins. Refresh ≠ adding word count — update facts, recency, depth, structure.
- **Consolidate** when several thin pages split one intent — merge into one comprehensive resource and 301 the losers; concentrate the equity (defer the actual overlap call to the core's cannibalisation gate).
- **Prune** ROT — redundant, outdated, trivial — with no rankings, no links, no meaningful traffic: dead weight dilutes topical authority (QuickBooks nearly doubled organic traffic by deleting half its content; one site removed 600k pages and clicks/impressions rose ~30%).
- **Leave** the low-traffic / high-conversion page and anything legally or operationally required. Conversion value and link equity override a weak traffic number — check both before touching anything.

## Removed URLs — match the code to the intent
- **301** when there's a genuinely relevant replacement and equity (links/relevance) to pass — redirect to the closest page, not the homepage (irrelevant redirects get treated as soft-404s).
- **410/404** when it's truly gone with nothing to inherit — Mueller: the SEO difference between them is negligible (410 = gone for good, 404 = might return).
- **noindex** only to keep a page usable for humans while pulling it from search; it stays crawled, so it's not a pruning shortcut.

## Cadence and measuring the audit
- Quarterly micro-refreshes beat the annual sweep (AI surfaces weight recency); a single well-chosen refresh moved AdEspresso +55% weekly traffic. Prune in small batches — large simultaneous deletions destabilise rankings and lose the signal.
- Prove it: hold out a subset (deindex some, leave comparable ones) and read lift on related pages; without a holdout you can't separate your work from a core update.

Go deeper: Animalz, "Content Refresh Strategy" + the original content-decay curve (animalz.co); Aleyda Solis, "How to Prune your Content in an SEO Process" prune-vs-optimize flowchart (learningseo.io).
