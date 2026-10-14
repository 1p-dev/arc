---
name: osint-media-monitor
parent: osint-core
description: News and narrative tracking — coverage timelines, source-quality scoring, telling a mention from a narrative and amplification from organic spread.
metadata: {"player-one": {"emoji": "📰", "always": false}}
disable-model-invocation: true
---

# Media monitor

Mention vs narrative: a mention names the subject; a narrative is a claim-with-a-frame ("X did Y, which proves Z") that recurs across outlets in near-identical phrasing. Track narratives, not keyword hits. Cluster coverage by the load-bearing claim and its framing, not by topic. The same event spawns one narrative or five competing ones — count those separately.

Counting trap: raw article counts lie. One real-world event produces the original, wire pickups (AP/Reuters/AFP), syndicated copies, rewritten aggregator summaries, local versions, follow-ups, and opinion takes — easily 50+ "articles" from one newsroom's work. Dedup at four levels before you count anything: URL (strip tracking params, canonical/mobile/AMP), near-duplicate (same body, small edits = syndication), and *event* (different angles, one development). A spike in undeduped counts usually means a wire story got picked up, not that a narrative is growing.

Use normalized volume, not raw. GDELT's TimelineVol reports coverage as a *percentage of all global coverage* that day, not article counts — because total news volume swings by day-of-week and season, a flat raw count can be a relative collapse. Pair TimelineVol (attention) with TimelineTone (sentiment trajectory); rising volume + flattening/shifting tone is a different story than rising volume alone. Establish a 7–30 day baseline before calling anything a "spike." For the actual driver, pull the top-10 articles per interval (TimelineVolInfo) — most "narrative spikes" are one viral piece, not a movement.

Amplification vs organic — the tells that move the needle:
- **Temporal clustering + phrasing similarity.** Organic spread is staggered and paraphrased. Coordinated pushes show tight time windows and copy-paste language (the Woozle effect: a fabricated citation repeated verbatim across "independent" outlets).
- **Trace first-seen.** Walk the pickup chain back to origin. A claim that surfaces on a fresh/obscure domain, then a foreign-language outlet, then an aggregator, then a mainstream pickup — each link dropping the prior source — is laundered (placement → layering → integration), not reported. Modern ops compress this from months to hours.
- **Outlet provenance.** Newly-registered domain, AI-generated author bios/headshots, stolen masthead, "professional but no archive." DC Weekly / clearstory.news / Storm-1516 seed via fake local-news sites and staged "whistleblower" videos, then wait for real influencers to launder them clean. On a good day Storm-1516 was ~1/3 of all X conversation about its target — pure manufactured prevalence.

Source-quality scoring: don't trust a single rating. Composite NewsGuard (≥60/100 = meets basic standards), Ad Fontes reliability, and MBFC — they agree well at the extremes, diverge in the contested middle. Weight by *what the outlet did here*: original reporting > wire > aggregation > opinion. An outlet's overall score doesn't transfer to a single republished item. Flag entity-resolution errors early ("Apple" the company vs fruit vs label) — they silently corrupt counts and timelines.

Go deeper: GDELT DOC 2.0 API blog (blog.gdeltproject.org — TimelineVol/Tone/VolInfo modes, normalization) and Clemson Media Forensics Hub / Linvill-Warren on narrative laundering (open.clemson.edu).
