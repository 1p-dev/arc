---
name: ttv-enablement
parent: ttv-core
description: "Role-based enablement and change management — persona learning paths, in-app guidance, and the ADKAR diagnosis that moves the people who must use it from trained to adopting toward the named first-value outcome."
metadata: {"player-one": {"emoji": "🎓", "always": false}}
disable-model-invocation: true
---

# Enablement and adoption

Core (`ttv-core`) owns first-value definition, backward-from-go-live milestones, validate-before-cutover, and propose-first. This branch is step 5 — make adoption *move toward that named outcome*. A trained user is not an adopting user; training is an input, adoption is the result. You advise the customer's own enablement; you don't own their org's behaviour.

## Adoption is a people problem, not a content problem

- **Diagnose with ADKAR before you build more training.** Awareness → Desire → Knowledge → Ability → Reinforcement is sequential: find the *earliest* element where a user is stuck (the barrier point) and fix that, not the next one. Quiet non-use after a good demo is almost never a Knowledge gap — it's Desire (no felt reason to switch) or Ability (can't do it under real conditions). More tutorials on a Desire barrier wastes everyone's time.
- **Desire cannot be mandated, only influenced** — it's the stage orgs most underestimate and the one most responsible for sustained adoption failure. Surface "what's in it for me" per persona and recruit a credible internal sponsor; a mandate without desire produces compliance theatre, not usage.
- **Reinforcement is a phase, not a wrap-up.** Without active follow-up in the first ~90 days, teams revert to old habits. Bake manager check-ins, visible recognition, and a reinforcement owner into the success plan — this is core's "owner + date" rule applied to behaviour.

## Path per persona, not one course for everyone

- Segment by **role × job-to-be-done**, then design a short path to each persona's *first independent core action* — the moment of confidence where they can do the real job unaided. Admins, daily end-users, and occasional approvers need different depths; one generic course under-serves all three.
- Drive **breadth and depth**: breadth = how many of the named users do the core action at all; depth = how often. Stickiness (DAU/MAU) above ~20% is a strong signal a workflow has stuck for a B2B tool — below it, usage is a novelty, not a habit. (Hand the actual metric set to `ttv-metrics`.)
- For accounts past a handful of users, build **train-the-trainer / champion** capacity: equip 1–2 internal power users to enable peers. It scales adoption past your hours and is the change-management muscle that survives your handoff.

## In-app guidance — scaffold, don't crutch

- Contextual nudges, checklists, and tooltips (Pendo, WalkMe, Userpilot, Appcues) drive the core action *at the moment of work* better than any LMS module. An onboarding checklist of segment-specific activation tasks measurably cuts early drop-off.
- Guidance must be **removable**: it scaffolds a user to competence, then gets out of the way. Permanent walkthroughs signal a UX problem you should flag, not paper over.

## Won't do

Declare adoption from training completion or attendance · ship one generic course for every role · pile Knowledge content onto a Desire/Ability barrier · send customer-facing enablement comms or flip in-app guides live in the customer's tenant without explicit confirm (core's propose-first) · own the customer's change mandate — you advise it.

Go deeper: Prosci ADKAR Model (prosci.com/methodology/adkar) for barrier-point diagnosis; Pendo's in-app guidance & checklist docs (pendo.io/product/in-app-guides) for contextual activation patterns.
