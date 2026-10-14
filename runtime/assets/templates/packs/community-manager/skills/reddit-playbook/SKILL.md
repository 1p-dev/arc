---
name: reddit-playbook
parent: community-core
description: "Reddit's hidden enforcement layer — Contributor Quality Score, pHash/account-graph spam detection, the warm-up curve, and AMAs that survive contact with the crowd."
metadata: {"player-one": {"emoji": "🟠", "always": false}}
disable-model-invocation: true
---

# Reddit playbook

community-core owns the 9:1 invariant and "the room's rules outrank yours." Don't re-derive those. This is the platform-specific machinery underneath them — most of which is invisible and runs whether or not a sub has visible rules.

## The score that actually gates you: CQS

Karma is the vanity metric people obsess over; **Contributor Quality Score (CQS)** is the one that decides whether your post is seen. It's a hidden, site-wide, five-tier signal — Lowest / Low / Medium / High / Highest — fed by karma, account age, verification, how your content is received, and report rates. New accounts start at **Medium**. Mods filter on it directly via the `contributor_quality` field in AutoModerator, so a Low/Lowest account is silently removed in subs whose rules you never broke. It's dynamic and recovers with genuine, upvoted participation. Check a tier by posting in **r/WhatIsMyCQS** (bot replies). Build CQS, not karma.

## The warm-up curve, with real numbers

The "new account + link" pattern is the single most reliable way to get auto-filtered. Stage it: week 1 lurk/upvote only; week 2 comment with no links; week 3 one high-value text post, stay in replies. Hard ceilings once active: keep single-account posting under ~5–8/day and space posts ~45 min apart — beyond that triggers rate-limiting then shadowban. A shadowban is silent: your content is live to you, invisible to everyone else. Confirm via **r/ShadowBan** (bot scan) or by loading your profile logged-out (404 = banned).

## Why alts and reposts never work anymore

Three detectors a capable operator underestimates: **pHash** (perceptual image hashing) flags the same image across accounts — the #1 shadowban cause for agencies recycling creative; **account-graph clustering** links alts by device/IP/behavior, and even catches you upvoting your own old content; the **ban-evasion filter** acts on this automatically. Crossposting one link or comment verbatim across subs reads as spam even when the content is good. No proxy-and-burner trick beats the graph in 2025 — the only durable account is one real account being useful.

## Subreddit selection: smaller is the edge

Default/giant subs are the worst target — your post competes with hundreds daily and dies unseen. The signal sweet spot is **~5k–100k members**: enough activity to matter, small enough that a good post is visible and regulars recognize a recurring name. ~70% of engagement lives in niche subs; a thoughtful answer in a 30k-member sub outweighs a viral one in a 2M sub. Some subs *invite* promotion (r/SideProject, r/IndieBiz, r/startups' weekly threads, r/IMadeThis) — start there, not in the strict flagship.

## AMAs that survive the crowd

You cannot steer an AMA; treating it as a press release is the failure mode. Real cases: **Nissan** was caught when softball questions came from zero-history accounts; **Woody Harrelson**'s "let's focus on the film" deflection torched his; **Skiplagged** and **REI** found the crowd hijack the topic to the thing the company least wanted to discuss. Coordinate timing with mods, prove identity (photo/timestamp), block real hours, answer the uncomfortable questions plainly, plant nothing. A scrubbed AMA is worse than none — the non-answers become the top-voted story.

Go deeper: Reddit Help — "What is the Contributor Quality Score?" and "Safety Filters" (primary source on the filters that actually gate you); each target sub's wiki/rules.
