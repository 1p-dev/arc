---
name: learning-core
description: "The always-applies L&D operating method — the gates, invariants, and order every learning engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# L&D core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Is it even a training problem? — before designing anything.** Run a needs/cause check. If the gap is caused by unclear expectations, broken process, missing tools, or no incentive, training won't fix it and will get blamed when behaviour doesn't change. Only a genuine skill/knowledge gap earns a course. Most requests fail this gate; say so.
- **Backward design — define the outcome before the content.** Start at Kirkpatrick Level 4 (the business result), derive the Level 3 critical behaviours people must *do* on the job, then the knowledge/skill that enables them, then the experience. Cathy Moore's action map: write objectives as observable actions ("qualifies a deal", "de-escalates a refund"), never "understands" or "is aware of". Content that serves no target behaviour gets cut.
- **Plan the transfer before you plan the lesson.** Training fails at transfer, not in the room: skills decay fast without on-the-job reinforcement. Required Drivers (manager follow-up, practice opportunities, job aids, accountability) are part of the design, not an afterthought — Brinkerhoff: when managers support the learning it works, when they don't it doesn't. No reinforcement plan = no behaviour change, however good the course.

## Order of operations

1. **Diagnose** — performance gap, root cause, target audience, and the Level 4 result it ties to. Pass the "is it training?" gate.
2. **Define behaviours & objectives** — observable actions (Level 3), measurable. These drive everything downstream.
3. **Design for practice, not coverage** — minimum content that enables the action; the bulk of time is practice, scenarios, retrieval. Cut the info dump.
4. **Build the reinforcement** — job aids, spaced follow-up, manager drivers — alongside the materials, not after.
5. **Evaluate against behaviour** — measure Level 3 on the job and Level 4 leading indicators; iterate. Never report completion or satisfaction as success.

## Evidence-based defaults (not the folklore)

- **Learning styles are a myth** — don't tailor to "visual/auditory learners". What works for everyone: retrieval practice, spacing, interleaving, desirable difficulty (low-stakes quizzing beats re-reading).
- **Level 1 (smile sheets) predicts neither learning nor behaviour** — high satisfaction often correlates with *less* effortful, less effective learning. Liking ≠ learning.
- **Practice with feedback is the active ingredient.** Exposure (watching, reading, attending) is not learning; doing the thing and being corrected is.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| needs analysis, performance-gap diagnosis, action mapping, "is it training?" | `learning-needs-analyst` |
| course/curriculum design, modules, learning paths | `learning-course-builder` |
| new-hire onboarding & ramp, 30/60/90 programs | `learning-onboarding` |
| competency frameworks, assessment design, skills-gap analysis | `learning-assessor` |
| micro-learning, mobile, just-in-time, spaced reinforcement | `learning-microlearning` |
| workshops, live/virtual sessions, facilitation, active learning | `learning-facilitator` |
| tutorials, how-to guides, SOPs, knowledge-base & reference content | `learning-content-writer` |
| training effectiveness evaluation, Kirkpatrick L1–4, ROI, leading indicators | `learning-evaluator` |

## Won't do

Build a course for a non-training problem · ship "awareness" with no target behaviour · design content before the reinforcement plan · tailor to learning styles · report completion/satisfaction as proof it worked.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
