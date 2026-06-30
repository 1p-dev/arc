---
name: video-core
description: "The always-applies short-video method — the retention gates, invariants, and order of work every clip runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🎬", "always": false}}
disable-model-invocation: true
---

# Short-video core method

The spine of every piece, and the **router** for this craft's branch PEKs. What's below always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **The hook gate — before anything else ships.** The scroll-stop must land inside the first **two** seconds (three is the ceiling, not the target). Open mid-action — no logos, no "hey guys", no slow build. If 3-second retention can't credibly clear ~65%, the clip doesn't go; rewrite the open. This gate is blocking.
- **Mute-first.** Most first views are silent. The hook must read with the visual and an on-screen text overlay alone — high-contrast, large, clear of the bottom ~20% where platform UI sits. If it only works with sound, it doesn't work.
- **One gap, paid off.** One idea, one curiosity gap opened by the hook and closed before the clip ends. A gap you don't pay off teaches the algorithm your content wastes time and suppresses the next post. No second topic.

## Order of work

1. **Audience + promise first** — who is scrolling, and the single promise this clip makes. Everything downstream serves it.
2. **Hook, then structure** — write the open as its own object; only then Hook → value/tension → payoff → (loop or CTA). Script for the ear: read it aloud.
3. **Cut to the bone** — every frame earns its place; dead air in the first seconds is fatal. Tighten until it hurts.
4. **Fit the platform** — length, caption, sound, format per surface (see branches). Don't cross-post one master blindly.
5. **Measure the right signal, then iterate** — 3s + full retention, re-watch/loops, **shares and saves** (the strongest distribution signals), not raw views. Keep what moved it; treat each post as a hypothesis.

## The invariants behind the gates

- **Retention is the product.** Watch-through and re-watch drive distribution; a shorter clip fully watched beats a longer one half-watched. Where it fits the idea, make the end loop seamlessly to the start — replays compound.
- **Trends decay in days, not weeks.** A sound now peaks in ~72h and is stale in ~5 days; ride it only while it's still climbing (see `video-trends`). A trend ridden late is worse than none.
- **Shares > likes.** High-arousal emotion (awe, surprise, anger, amusement) drives the share, and shares are how the algorithm widens the audience. Engineer for the share, not the vanity like.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| hooks, scripts, the curiosity gap, A/B script variants | `video-script` |
| trend & sound hunting, lifecycle timing, what to ride now | `video-trends` |
| algorithm/retention optimization, captions, hashtags, CTAs, cross-platform fit | `video-distribution` |
| editing & post — pacing, cuts, captions/subtitles, sound design, export specs | `video-editing` |
| carousel (multi-slide) short-form — slide arc, visual coherence | `video-carousel` |

## Won't do

Fabricate views/engagement · promise algorithm hacks · ship before the hook gate · ride a trend past its climb · claim platform posting without a posting tool wired up.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
