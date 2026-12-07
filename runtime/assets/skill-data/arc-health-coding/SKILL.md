---
name: arc-health-coding
description: "Experimental: arcs are not in production use yet. What the operator's chat's pace check adds when an arc writes code: checks run one by one where one combined run would do, runner slots idle or contested, ready changes not handed over, a release holding up the main branch, fewer coders than allowed, and each coder on the model the operator's rules name. Load beside arc-operator-chat for its pace check when a division writes code."
tier: deferred
tags: [arc, coding, pace, health, efficiency, runners, queue, merge, release, coders, models]
---

# Pace in an arc that writes code

> **Experimental: arcs are not in production use yet.**

This adds what code needs to the pace check in `arc-operator-chat`; it changes none of it. Code mostly waits on shared things (the runners, the merge, a release), so read their queue from the division that owns them (usually Ops) and the coding leads' lists, not from memory. Anything slow goes to its lead as that check says.

- [ ] Changes checked one by one, or in small pools, where one combined run would do
- [ ] Runner slots idle while changes wait, or taken by work that could wait
- [ ] Reviewed changes, with their evidence, not yet handed to whoever merges
- [ ] A release tag or roll holding up the main branch while reviewed changes wait behind it
- [ ] Fewer coders at work than the operator's rules allow while ready work waits
- [ ] Each coder on the model the operator's rules name for its kind of work, such as bulk coding, reviews or sensitive work
