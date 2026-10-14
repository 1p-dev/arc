---
name: onboarding-day-one
parent: onboarding-core
description: "Designing the first day and week so the hire ships something real fast — the diagnostic first task, time-to-contribution thresholds, and the remote-isolation traps core doesn't cover."
metadata: {"player-one": {"emoji": "🌅", "always": false}}
disable-model-invocation: true
---

# Day one & first week

Core owns the windows, the gates, and "front-load week one." This branch is the design of the first day's *hours* and the week's *shape* — and the failures that quietly cost the hire.

## Time-to-contribution is the real day-one metric

Not "did orientation happen" — *how fast did they do something real.* For engineers the honest benchmark gap is brutal: high-performing teams hit first commit in ~4 hours to day 2-3 (pre-built env, pre-picked task); the median is **2-3 weeks**. The week-one shipped-change target (GitLab's "ship in <1 week" for its Create stage) is aspirational, not a hard rule — and it only works with two enablers in place *before* day one: a one-command/pre-built environment, and work already broken down small. A broken local environment on day one is the single most disempowering first impression; treat env-setup as the buddy's first pairing session, not a solo scavenger hunt.

## The first task is a diagnostic, not a gift

Pick it before they arrive and pick it by these rules: completable in **under an hour**, exercises the *whole* loop (do → review → merge/submit, not just the doing), and needs **zero architectural or domain context** to finish. Jeff Dwyer's (HubSpot) rule of thumb for engineers: "a medium-sized method with a unit test that needs a behavior change." A typo PR is too small to teach the loop; a feature is too big.

The sharpest move: **make the first task "follow the onboarding doc and fix what's broken."** A new hire has the one thing the team lost — fresh eyes on stale setup steps. The doc HR wrote from memory is always wrong somewhere; outdated docs are worse than none. This ships a real merged change, surfaces every access/tooling gap while it's cheap, and is genuinely useful work. Test the task yourself first so there are no hidden blockers under it.

## Sequence the day's information by survival-clock

Three buckets, not one dump: **today** (where I go, who these people are, what I touch first, who I ask when stuck), **by end of week one** (the role's expectations, the systems I'll live in), **weeks 2-4** (the deep policy/strategy/benefits load). Leading day one with admin/compliance training sets the wrong emotional tone — it's necessary, not the opener.

## Remote is the default failure mode now

Co-located hires absorb context passively — overheard conversations, body language, hallway intros. Remote hires get **none** of it; every piece must be deliberately handed over. The signal: a remote hire who doesn't hear from their manager *daily* in week one feels invisible (~60% of remote hires report feeling adrift early). Manager actively involved early = hires 3.4x more likely to call onboarding exceptional. Build the relationship map for them — name the 5-8 people to meet and *why* — instead of expecting it to form by osmosis.

## Buddy: domain peer, and protect them

The buddy must be a peer who's shipped in the *same* area (knows the gotchas, the unwritten rules), not a cross-team friendly face. And reduce the buddy's own sprint load ~10-20% for the first month — buddy burnout is a real and quiet failure; an overloaded buddy stops answering, and the hire goes back to feeling alone.

## Won't do

Assign a first task you haven't run yourself · let env setup be a solo struggle · open day one with compliance training · pick a typo-sized or feature-sized first task · run a buddy at full load · let a remote hire go a day in week one without manager contact · expect the relationship map to self-assemble.

Go deeper: GitLab Handbook engineering onboarding (the onboarding-issue + buddy model, with its own caveats); Watkins, *The First 90 Days* (early wins as a "credit line" of trust — real, aligned to the plan, not too many at once).
