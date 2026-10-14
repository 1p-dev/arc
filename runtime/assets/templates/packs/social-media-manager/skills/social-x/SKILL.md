---
name: social-x
parent: social-core
description: "X craft: engineering the reply-chain conversation the ranker pays 75x for, thread vs long-form choice, and the crisis clock."
metadata: {"player-one": {"emoji": "🐦", "always": false}}
disable-model-invocation: true
---

# X / Twitter

The ranker is open-sourced (xAI, Jan 2026), so this is the one platform where you optimise against published weights, not folklore. Build for the conversation it pays for.

## What the heavy ranker actually pays (relative weights, out of ~100)

- **Reply that the author replies back to: +75.** A two-way reply chain with you is worth ~150x a like and ~13x a single reply. This is the whole game — everything below is in service of it.
- Reply: +13.5 · profile-click-then-engage: +12 · click-into-conversation-and-engage: +11 · dwell 2+ min in the thread: +10 (≈ a bookmark, half a repost) · **repost: +1 · like: +0.5.** Likes are near-worthless to the ranker; chasing them is chasing noise.
- Practical consequence: write the post to provoke a *reply you can answer*, not applause. End on a real, answerable question or a take someone competent will want to correct. Then **answer every early reply with a follow-up question** — you are manufacturing the +75 event, not being polite.

## Reach mechanics most miss

- **~50% of For You is out-of-network, and ~85% of that is SimClusters topic-matching, not follower count.** A 500-follower account on-topic outreaches a 50k account off-topic. Off-topic posting doesn't just flop — poor engagement on it down-weights your *whole* profile's topic embedding. Stay in one recognisable lane; niche drift is the silent reach-killer.
- **Author-diversity scorer** attenuates a second post from the same author in one feed batch. Posting 8x/day cannibalises your own reach; the per-post sweet spot is **~3–5/day**, posted into live windows, not dumped.
- **Velocity, not volume.** 10 replies in the first 15 min beats 10 replies over a day — early rate trains the retrieval layer for the second-tier push. The "reply guy" play is real for the same reason: a 30-min sprint replying under larger on-topic accounts *before* you post primes the algorithm to show your next post to those people and their followers (≈2x follow-conversion vs a standalone post).

## Thread vs long-form vs link

- **Default to one long-form post over a thread** when the platform allows it: a thread scores each tweet independently and bleeds readers at every tap (~40–60% more impressions reported for the single-post version). Reserve threads for genuinely sequential payoff, and treat tweet 2 as a second hook — most drop-off is there, not at the headline.
- **Links still suppress reach** despite the 2025 "in-app browser" softening — source code shows a 30–50% cut, free-account link posts often far worse. Put the link in your *first reply*, make the parent post stand alone as great content. Don't trust the "penalty removed" headlines; test your own link-vs-reply split.

## The crisis clock

- **A holding reply beats a perfect one.** ~42% expect a response inside an hour; silence past ~4h reads as guilt and amplifies sentiment. First move (target <30 min): acknowledge + "we're looking into it" + a *time you'll update by*. Never debate facts in real time on the post.
- **Pre-write the holding statement and the escalation owner before you need them** — a designated team responds ~3x faster than one assembled mid-fire. Decide in advance *who can hit send* without sign-off.
- **Know when to go dark.** On tragedy, forced relevance, or a pile-on you can't win, silence + offline action beats any clever line. The newsjack window is ~1–3h and only yours if the story genuinely intersects your expertise; "visibility, not insight" is how brands get ratioed.

Go deeper: xAI's open-sourced ranker (github.com/xai-org/x-algorithm) for the actual prediction heads; Social Media Today's breakdown of the published weights (socialmediatoday.com — "X open-source algorithm ranking factors").
