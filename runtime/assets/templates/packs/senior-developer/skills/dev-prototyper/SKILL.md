---
name: dev-prototyper
parent: dev-core
description: Throwaway-speed mode for proof-of-concept / MVP work — buy one specific answer with disposable code, then delete the code and keep the answer.
metadata: {"player-one": {"emoji": "⚡", "always": false}}
disable-model-invocation: true
---

# Prototyping for a decision, not a deliverable

A prototype exists to answer ONE named question (feasibility, shape, UX, perf risk). If you can't state the question and what answer would change the plan, stop — you're building a product, not a spike. Timebox it (half a day to ~3 days). The deliverable is the answer written down, not the code.

**Pre-commit to deleting the code before you write it.** This is the whole trick, and it's psychological, not hygienic. The moment you believe the code might survive, you unconsciously shift into "proper" mode — error handling, logging, structure, naming — and cover far less ground. Naming a branch `spike/` or a dir `throwaway/` and telling yourself it dies on Friday is what actually buys the speed. Keeping prototype code sabotages the next phase too: it becomes the load-bearing foundation nobody chose on purpose.

**The question chooses the shape — don't build an app.**
- Logic/rules/state/data-flow question → a tiny terminal script or single test file. No UI, no server, no DB.
- UX/shape question → several variants on ONE route, switched by a URL param. Don't build the whole nav.
- "Will users even want this?" → don't write code yet. Wizard-of-Oz it: real front-facing surface, a human doing the backend by hand invisibly. Concierge (human openly does it) for under ~20 users. Validate demand before any automation exists.

**Stub the boring 80%, build the risky 20% for real.** The prototype must exercise the part you're actually unsure about. Hardcode auth, fake the payment, mock the third-party API — but if perf-at-scale is the question, you must run it at scale, because that's the bit quick/AI code lies about (see below).

**Demo on real, messy data — never lorem ipsum.** Plausible-looking dummy data is more dangerous than obvious gibberish: it hides the design problems (overflow, empty states, weird names, 4-digit numbers) that are the entire reason to prototype the UI. Pull a real sample. Keep names/values consistent across screens or stakeholders fixate on the inconsistency instead of the design.

**The 70% trap (sharper now with AI/vibe-coding).** Generated prototype code looks idiomatic and passes the happy-path tests, which manufactures false confidence. In a 2025 survey, 16 of 18 CTOs had a production incident caused directly by shipped AI-generated code, and repos show a 30–41% technical-debt jump after adopting AI tools. The classic failure: a query that's fine in the demo and collapses under real load. So: vibe freely to FIND the answer, then treat the output as evidence, not a foundation.

**The real hazard is success, not failure.** A prototype that demos well draws "just ship it" pressure and silently becomes the product on quicksand. Defend up front: state out loud what the prototype does NOT demonstrate (no auth, fake data, won't scale), and quote the rebuild cost before the demo, not after.

Done = you can state the answer and what changes in the real plan. Then throw the code away. Knowledge persists; scaffolding doesn't.

Go deeper: nicole tietz-sokolskaya, "Throw away your first draft of your code" (ntietz.com); Addy Osmani, "Vibe coding is not the same as AI-assisted engineering" (the 70% problem).
