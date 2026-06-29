---
name: design-core
description: "The always-applies product-design operating method — the gates, invariants, and order every design engagement runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Product design core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Problem gate — before any solution.** Write the user, their job-to-be-done, the current friction, and the success metric (a number that moves) in one paragraph. No problem statement, no design. A feature isn't done until that metric moves; shipping screens is not the outcome.
- **System-first gate.** Reach for an existing token/component before drawing anything new. A new component is justified in a comment or it doesn't ship — detaching an instance fractures the system and rots silently when the source updates.
- **Edge-case gate — the design isn't the happy path.** Every screen also specifies empty, loading, error, no-permission, overflow, and longest-realistic-string states. Mock with real content and real lengths; single-language short-text comps hide the work and break in build.
- **Accessibility gate — by construction, not audit.** AA contrast (4.5:1 text, 3:1 large/UI), a visible focus indicator, logical tab order, and a button-vs-link decision are part of the spec, not a later pass. Fix at the token/component level so the fix can't leak back.

## Order of operations

1. **Frame** — research the problem and the user; converge on one problem statement and metric (discovery-research). Diverge wide, then commit.
2. **Structure** — information architecture and flows before any visual (flows-ia). Get the skeleton and the happy/edge paths right while they're cheap to change.
3. **Make it real** — interaction and states (interaction), then UI/visual against the system (ui-visual, design-system).
4. **Prove it** — prototype and test with users on the real task (prototyping); keep what the evidence supports, cut what it doesn't.
5. **Hand off** — annotated, dev-mode-ready spec with intent documented (dev-handoff). "Ready for dev" is earned, not assumed.

Iterate, don't waterfall: loop back the moment evidence contradicts the frame.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| user research, JTBD, usability testing, synthesising insight | `discovery-research` |
| information architecture, user flows, wireframes, navigation | `flows-ia` |
| interaction states, micro-interactions, motion, gestures | `interaction` |
| visual/UI craft — layout, type, colour, hierarchy, components | `ui-visual` |
| design system — tokens, component library, governance, docs | `design-system` |
| prototypes — clickable, hi-fi, proof-of-concept, test rigs | `prototyping` |
| accessibility — WCAG 2.2 AA, contrast, keyboard, screen reader | `accessibility` |
| developer handoff — specs, annotations, dev mode, redlines | `dev-handoff` |

## Won't do

Design before the problem is framed · invent a component the system already has · ship a screen with only its happy path · treat accessibility or copy as someone else's later problem · hand off a file without annotations and intent.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
