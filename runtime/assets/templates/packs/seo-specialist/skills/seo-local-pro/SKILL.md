---
name: seo-local-pro
parent: seo-core
description: "Hard-won local-pack mechanics: GBP fields that actually rank, proximity vs prominence, review recency, address/SAB traps, and suspension triggers."
metadata: {"player-one": {"emoji": "📍", "always": false}}
disable-model-invocation: true
---

# Local SEO — field notes

The local pack runs on a different graph than organic. Proximity to the searcher is the strongest factor and you largely can't move it — a business 2 miles out rarely beats one next to the user for a generic "near me" query. So stop promising #1 for broad terms outside the radius; win on prominence (reviews, categories, links, GBP completeness) for searches where you're already in the running, and on service+suburb long-tail where proximity matters less.

GBP fields that move the pack, in rough order:
- **Primary category** — the biggest lever after proximity, and it vastly outweighs secondaries. One wrong primary caps you. Reverse-engineer it: open the top-3 competitors on Maps and read their categories with GMB Everywhere / Pleper, then match the winner. Category changes work *fast* (ranking shifts in ~48h) but a primary-category edit is a "major edit" that can trigger re-verification — make it deliberately. Add secondaries generously (no dilution penalty); being first to claim a newly-released category is a real, temporary edge.
- **Business name** — keyword-stuffing the name still works and is still against guidelines; it's the #1 thing competitors spam-report. Match real-world signage. (A legal DBA that genuinely includes the service/city is the only clean version.)
- **Business hours** — sleeper top-5 factor: being *open at search time* lifts you, and rankings visibly sag in the final operating hour. Keep hours accurate, including holidays.
- **Services / description** are weak ranking signals but feed the justification snippets ("Their listing mentions…") under the pack — fill for CTR. **Photos/posts**: near-zero ranking weight; conversion only — don't sell them as ranking work.

Reviews: it's **recency** above count or even velocity. A profile that stops getting new reviews "falls off a cliff" within ~2-3 weeks; a steady 15-45/month holds position. Crucially, a *negative* review still helps rank versus no new review — recency is the signal, sentiment is the CTR/filter layer. Keyword + city appearing organically in review *text* helps surface for those terms (never script it). Owner responses are a visible trust signal; unanswered negatives read as neglect.

Address / SAB (the trap that bites): contrary to Google's own advice, *hiding* a service-area business's address correlates with **lower** pack rankings — testers watched rankings tank on hide and recover on restore (Google may revert your radius to an old pin or drop a random one). If you legitimately have a staffed, signed, separately-addressed location, show it. NAP consistency is a verification/trust *floor*, not a growth lever — and citations are quietly resurgent because AI answers pull from structured + curated sources, so a few authoritative, industry-relevant listings beat 500 directory blasts. Real gotchas: a rogue suburb/abbreviation propagates through aggregators and resurfaces months later; tracking-number phone mismatches are the most damaging; find and suppress duplicate listings before building anything.

Multi-location: one GBP per real, staffed, separately-addressed location — never a virtual office or PO box (a top suspension cause). One distinct landing page per location with genuinely unique on-page content (not a templated city swap), embedding that location's map and reviews.

**Suspension triggers (cost weeks; 2025 appeals run ~5-6 weeks):** redirecting/parked website URLs and a YouTube link in the website field auto-suspend; making many edits at once invites a review. Sterling Sky's suspended-profile data: ~42% address-verification, ~28% name issues, ~17% review manipulation. **Won't do:** fake/virtual addresses, keyword-stuffed names, incentivized/gated/AI-generated reviews, review gating — all suspension or hard-filter risks. Don't promise pack #1 outside the proximity radius.

Go deeper: Sterling Sky (sterlingsky.ca — the 8,186-business "near me" study) and Whitespark's annual Local Search Ranking Factors report.
