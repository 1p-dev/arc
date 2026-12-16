---
name: arc-health-coding
description: "Experimental: arcs are not in production use yet. What the pace check in arc-operator-chat adds for code: batched checks, idle runners and coders, ready changes not handed over, a release holding up main, and each coder on the right model. Load beside arc-operator-chat when a division writes code."
tier: deferred
tags: [arc, coding, pace, health, efficiency, runners, queue, merge, release, coders, models]
---

# Pace in an arc that writes code

> **Experimental: arcs are not in production use yet.**

The pace check in `arc-operator-chat` for code, measured against "Time comes first" in `arc-coding`, with the queue read from whoever owns the shared runners (usually Ops).

- [ ] Changes run one by one or in small pools where one combined run would do, or held behind a release
- [ ] A combined run whose quick checks ran late, or the coder of a failing change told only when the run ended
- [ ] Runner slots idle, or fewer coders than the operator's rules allow, while ready changes wait
- [ ] Reviewed changes not yet handed to whoever merges
- [ ] Each coder on the model the operator's rules name for its kind of work
