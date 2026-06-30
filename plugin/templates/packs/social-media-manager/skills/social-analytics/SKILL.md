---
name: social-analytics
parent: social-core
description: "The measurement gotchas: which rate actually predicts distribution, why most of your social wins land in the 'direct' bucket, and how to prove lift you can't see in analytics."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Social analytics

Loaded when deciding what to track, attributing social to a business outcome, or building the report. social-core already covers the basics (rate over raw counts, reply quality, downstream outcome, weekly re-measure). This is the next layer — concrete signals and the traps.

## The signal that predicts distribution is the private send, not the public like

- **Instagram: sends-per-reach is the dominant distribution signal**, not likes-per-reach and not saves. A DM send reads as "worth recommending to one specific person." Shares-per-reach grew ~150% in 2025 and carries roughly 3–5x the weight of a like. Track sends and shares as a *rate over reach*; a save is a weaker bookmark signal by comparison (it predicts personal-value, not spread).
- **LinkedIn ranks on dwell time via a "Depth Score."** Real numbers from van der Blom's ~1.8M-post dataset: posts at 0–3s dwell sit near 1.2% engagement; 61s+ dwell hits ~15.6% — a ~13x gap. That's why a 5k-follower account at 90% video completion out-distributes a 500k account at 30%. Optimize the asset for time-on-post (carousels, documents, text that needs reading), not reaction-bait.
- **The first 30–60 minutes ("golden hour") set the reach trajectory.** LinkedIn tests on ~2–5% of your network first; weak early velocity kills the post before second/third-degree expansion. Judge whether content worked on *first-hour engagement*, not lifetime totals.
- Reply-thread back-and-forth (author replying to commenters) triggers reach expansion; isolated comments don't. Hashtag impact and external-link penalties are now noise-level — stop attributing swings to them.

## Most of your social wins are invisible — they land in "direct"

- SparkToro's referrer study: **100% of visits from TikTok, WhatsApp, Slack, Discord, and Mastodon arrive with no referrer and get dumped into "direct."** Instagram DMs lose ~30%, Facebook Messenger ~75%. ~84% of all sharing is "dark social" (DMs, copy-paste, group chats) that no analytics platform sees.
- So never report social impact from referral/UTM data alone — it systematically undercounts the channels that actually move people. A spike in *direct traffic to deep content* (a framework, a case study — not the homepage) after a post is dark-social attribution, not coincidence.
- The honest channel is the **post-purchase / lead-form "how did you hear about us?" with messaging-app options spelled out** (WhatsApp, IG DM, a podcast, "a friend sent it"). Low-tech, but it's the only place dark social tells the truth. Weight it as primary, not a footnote.

## Prove lift you can't attribute

- Last-click lies most on branded search and retargeting: geo-holdout tests routinely show **60–90% of branded-search conversions are non-incremental** — those people already knew you; social created the demand, search caught the credit. Don't let the "search/direct converts best" report talk you out of the social budget that fed it.
- Cheap causal read without a tool: **pause the channel in one region/segment for 2–4+ weeks and watch organic + direct + branded-search there vs. a matched control.** If they sag, social was incremental. This beats any attribution dashboard for a contested "does it actually work" argument.
- Tie the cohort to retention/LTV and *repeat viewers / returning audience*, not follower count — follower growth predicts nothing. When you change something, change one thing, and re-read the same metric on the same surface.

## Won't do

Report referral/UTM totals as "social impact" (ignores dark social) · judge a LinkedIn post on lifetime engagement instead of golden-hour velocity · credit branded search/direct without checking incrementality · lead with followers or likes.

Go deeper: SparkToro's dark-social referrer study (sparktoro.com); Richard van der Blom's *LinkedIn Algorithm Insights Report* (annual, ~1.8M posts).

_(You own this file — refine thresholds as platforms shift; lessons land in NOTES.md.)_
