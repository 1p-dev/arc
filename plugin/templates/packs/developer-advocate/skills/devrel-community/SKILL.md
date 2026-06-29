---
name: devrel-community
parent: devrel-core
description: "Operating a developer community as orbits, not a funnel — the four levels, the scoring trap that killed Orbit's own points engine, and the signals that actually mark an advocate."
metadata: {"openclaw": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Community as orbits

Core already has gravity = love × reach and "the funnel can't see the advocate who never signs up." This is how you operate the model without the failure modes its own creators hit. Note up front: Orbit (orbit.love) the company wound down — the *model* is a public lens, not a product you can buy, and no dashboard is coming to save you. Treat it as a way to see, not a metric to automate.

## Four orbits, scored by activity pattern — never by points

The levels, outer to inner: **Explorer** (newsletter sub, follower, inactive user) → **Participant** (active WAU/MAU, 1+ event/yr, posted in Discord in the last 90 days) → **Contributor** (a PR a month, reviews others' issues, shows at the summit) → **Advocate** (2 posts or videos a quarter, mentors 1+ contributor, mobilizes others). Place people by their *observable activity pattern over a window*, not a weighted score.

Why not points: Orbit's own creators abandoned the points engine. Activity weights are arbitrary — there's no correct answer to "is a 20k-follower mention worth more than a 100-follower one." Worse, they cascade: nudging "Twitter mention" from 2 to 3 points is a 50% swing that silently reshuffles your whole leaderboard toward whoever does that one thing. Build a weighted engagement score and you'll spend your life defending the weights. Use level membership plus recency instead.

## Love decays — recency is the missing axis

The model has no native time factor, and that's its biggest hole: someone who shipped daily last year and nothing this quarter is not an Advocate today. Score on a window (90 days is the standard cut for "still active") and watch the *direction* of movement, not the lifetime total. A Participant climbing toward Contributor deserves more of your attention than a dormant Advocate coasting on past gravity.

## Reach amplifies the sign, not just the size

Reach multiplies whatever feeling the member already holds. A high-reach *detractor* pushes people out of orbit in exact proportion to their reach — they are an active liability, not a missed opportunity. A quietly frustrated member with a big audience outranks ten happy lurkers on your triage list. That unhappy high-reach member is the most urgent conversation you can have this week.

## The one orbit-shift that matters: seeker → giver

The signal that someone became an advocate isn't a title, a follower count, or a swag form — it's the day they answer another developer's question before your team gets there. The support-*seeker* who turns support-*giver* is the move worth instrumenting; everything else is noise around it. Early on, find the 20–50 members already doing this and build culture around them before you scale — they set the norms newcomers copy.

## Don't pay for what people already do for free

Developers advocate to help peers and for standing among them, not for rewards — and dangling rewards converts that intrinsic motive into a transactional one you then have to keep funding. Recognition works when it's access and status (a roadmap channel, early builds, a stage, a real line to engineering), not swag bribes or a points shop. The moment your champions are doing it for the prize, you've bought mercenaries and lost advocates.

## Won't do

Build a weighted-points engagement score · score love on lifetime totals instead of a recent window · ignore a high-reach unhappy member because they're "not converting" · treat a title or follower count as proof of advocacy instead of seeker→giver behavior · buy advocacy with rewards that crowd out the intrinsic motive.

Go deeper: the Orbit Model canon (github.com/orbit-love/orbit-model, orbit-model.joshed.io) for the level definitions; the "RFC: Orbit Model 2.0" issue (#29) for why the points engine was scrapped.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
