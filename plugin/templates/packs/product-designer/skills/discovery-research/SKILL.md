---
name: discovery-research
parent: design-core
description: "Recover the real problem from switch stories and behaviour, then converge to one problem statement and a metric you can actually baseline."
metadata: {"openclaw": {"emoji": "🔬", "always": false}}
disable-model-invocation: true
---

# Discovery & research

Core already owns the problem gate (one user, one job, current friction, one metric) and behaviour-over-opinion. This branch is the hard-won craft of getting there without fooling yourself.

## Interviews: stories, not opinions

- Opinions, hypotheticals, and "I would..." are worthless — people are bad at predicting and eager to please. Anchor every claim to a **specific recent instance**: "Tell me about the last time you did X. What happened first? Then what?" Excavate the chronology until you hit concrete artefacts and moments, not generalisations.
- For any switch/adoption/churn question, run a **JTBD switch interview**: find people who *recently decided* (bought, switched, abandoned) and walk backwards through the timeline — first thought → passive looking → active looking → the trigger event → commit. Map the four **forces**: push (pain with the old way), pull (draw of the new), anxiety (fear of the new), habit (inertia of the current). A switch only happens when push+pull beat anxiety+habit — and most product effort wrongly pours into pull when anxiety is what's actually killing adoption.
- **Synthesise every 3–4 interviews**, not in one pile at the end. Patterns shift your next questions; batching destroys that feedback loop and lets recency/confirmation bias set the narrative. Capture per-interview: a verbatim quote in their words, and opportunities (needs/pains) kept strictly separate from solutions.

## The sample-size trap (the number everyone gets wrong)

"5 users finds 85% of problems" is misremembered. It's 85% of problems that affect **~1 in 3 users**. At n=5 a bug hitting 5% of users has a ~23% chance of even appearing. So: 5 users per round, multiple rounds with fixes between — that finds *frequent* problems cheaply. It does **not** catch rare-but-severe ones, and it cannot measure anything.

- **Qual (finding problems):** ~5 per round, homogeneous user group, iterate. It applies per study, not per project — re-test after each fix and for each distinct user segment.
- **Quant (baselining the metric core demands):** a 5-person completion rate carries roughly a **±34% margin** — meaningless. Need ~30 users for modest confidence, ~**80** for ±10%, and ~100+ per cell to detect a 10-point lift between two designs. Never quote a metric off a usability session; size the study to the claim.

## Facilitation and synthesis gotchas

- An untrained moderator's prompts and reactions *change behaviour* — silence and "what are you thinking?" only; never lead, never rescue, never explain the design. Think-aloud also breaks down for expert/domain tasks (it disrupts their real flow) — use a retrospective walkthrough there instead.
- AI synthesis: dumping raw transcripts in and asking for themes produces **hallucinated quotes** and smoothed-over outliers — it amplifies the majority and your priors. Code utterances first, keep every quote traceable to a timestamp, and let AI count co-occurrence while you own the narrative.
- A persona/journey/affinity map earns its place only if it changes a decision. The deliverable is the problem statement + a metric sized to its claim, plus friction ranked by severity (frequency × impact), each tied to a recommendation.

Go deeper: MeasuringU, "Five for Five" (the real statistics of small samples); Bob Moesta, *Demand-Side Sales* / jobstobedone.org (switch interviews & forces of progress).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
