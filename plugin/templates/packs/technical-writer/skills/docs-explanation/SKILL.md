---
name: docs-explanation
parent: docs-core
description: "Conceptual & architecture explainers — bound by a why-question, mental-model-first, honest about trade-offs and where the analogy leaks."
metadata: {"openclaw": {"emoji": "💡", "always": false}}
disable-model-invocation: true
---

# Docs explanation

docs-core owns the compass and gates; this is the **understanding** quadrant only. Below is what's non-obvious about writing it well.

## Membership tests (use before you write)

- **The "tell me about…?" test.** Explanation answers "Can you tell me about X?", not "how do I…?". The sharper Diátaxis check: it's the only doc that makes sense to read *away from the keyboard, in the bath*. If a paragraph only makes sense with the product open in front of you, it's how-to or reference — move it.
- **Explanation is the most-neglected quadrant** precisely because no urgent task pulls it into existence. The failure mode isn't bad explanation — it's explanation *scattered as parcels* inside tutorials and how-tos, never owned anywhere. Your first job is often to extract and consolidate it, not write new prose.

## Bound it with a why-question — this is the hard part

Explanation is open-ended; that openness, not the writing, is what sinks it. A how-to has a finish line (task done); explanation has none, so writers sprawl. Fix: title the page as a real or imagined **why/what-shaped question** — "Why does auth use short-lived tokens?", "What is the data model?" — and let it be the scope fence. Anything that doesn't serve answering it gets cut, even if true and interesting.

## Mental-model craft

- **Concrete case before the abstraction.** Walk one real, specific path (one request, one record, one failure) *then* generalize. Readers build the model from the instance up; a model handed down abstractly doesn't stick.
- **Every analogy leaks — say where.** Spolsky's law: all non-trivial abstractions leak. The danger is that a vivid, incomplete analogy becomes the reader's *only* model of the thing. Whenever you reach for "it's basically like X", append the seam: "…but unlike X, it Y." The unmarked analogy is the one that misleads.
- **Document the forces, not just the choice.** Future readers don't need "we use Postgres"; they need the constraint that forced your hand and the *simpler alternative you rejected and why*. Rejected-options-with-reasons is the single most-skipped, most-valued content here. This quadrant is the one place opinion belongs — own it.

## Diagrams earn their place — or actively lie

- **Legend or it's noise.** If colours, shapes, line styles, or arrow direction carry meaning, a key must say what — the most common reviewable defect. Every box and every line labelled; an unlabelled arrow is an unanswered question.
- **One abstraction level per diagram.** Don't mix system-level and component-level boxes (C4's core rule); a diagram that spans levels reads as superficial. Big system → split per service, never one mega-diagram.
- **A diagram that restates the code adds nothing** and drifts fastest. Diagrams go stale from *workflow friction*, not laziness: keep them diagram-as-code (Mermaid) in the same file as the prose so they diff in the same PR. Show *outcomes* of decisions in the diagram; the decision *process* lives in prose/ADRs.

## Won't do

Smuggle in steps or full parameter lists (those are other quadrants) · leave an analogy's failure-point unstated · ship a diagram without a key or one that just mirrors the code · assert a design choice without the rejected alternative.

Go deeper: [Diátaxis — Explanation](https://diataxis.fr/explanation/) (the why-question framing, the "in the bath" test); [Misuses and Mistakes of the C4 Model](https://www.workingsoftware.dev/misuses-and-mistakes-of-the-c4-model/) (abstraction-level and legend defects).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
