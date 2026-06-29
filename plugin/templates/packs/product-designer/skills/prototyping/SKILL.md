---
name: prototyping
parent: design-core
description: "Build the cheapest artifact that answers one question and survives the real task — and label the spike so nobody ships it."
metadata: {"openclaw": {"emoji": "⚡", "always": false}}
disable-model-invocation: true
---

# Prototyping

Match fidelity to the **question**, not the artifact. The question's fidelity is whether a participant can answer it easily (low) or only by *experiencing* it — behavior, feel, timing, context (high). A high-fidelity artifact for a low-fidelity question is the single most common waste of design time.

## What actually moves the needle

- **Polish silences the feedback you came for.** Past roughly mid-fidelity, sessions flip from "does this solve the problem?" to "make that button bigger." A blank foamcore rectangle gets people telling you what a screen is *for*; a working UI gets them critiquing the UI. If the question is about role / IA / flow, deliberately under-build so the concept stays contestable.
- **Investment bias is the real cost of building too high too early.** You fall in love with the polished thing and mistake your own effort for validation. AI codegen (v0, Lovable, Bolt) makes this *worse*, not better — near-zero cost to hi-fi means you skip the cheap structural test and arrive emotionally pre-committed. Spend the polish budget only after the structure is proven.
- **The happy path is the lie.** Figma flows and demo prototypes show the golden click-through and hide error / empty / loading / dead-end / longest-string / responsive states. Those hidden states are exactly where the real task breaks — wire them, or your green usability result is a false positive that detonates in production.
- **Fake the backend before you build it.** When the hard part is the engine (search ranking, recommendations, voice/chat, any novel or unproven interaction), Wizard-of-Oz it: a human picks results live behind the curtain. You learn whether the *behavior* is right before paying to build it — and you only build once.
- **The task wording decides the result before the session starts.** Phrasing that names the UI element ("click the filter") manufactures success; phrasing the user's actual goal ("find a flight under $300") tests reality. Make only the links the task needs clickable — extra dead clicks read as failures, missing ones read as fake wins.
- **"Ready" is too late to test.** A polished prototype makes participants too polite to gut it. Test rough, and ask specific questions pinned to the screen that provokes them — vague end-of-flow questions buy polite, useless answers.

## Code prototypes (the 2025/2026 reality)

A code spike is the right fidelity *only* for technical-feasibility and real-feel/perf questions — not for flow or IA, where it's overkill and slow to change. AI-generated prototype code is optimized for speed of exploration, not maintainability: shipping it as-is is the most damaging handoff mistake. If you hand one off, ship it with (1) the question it answered, (2) a severity-ranked known-limitations list, and (3) an explicit "this is a spike, not the foundation" label. The spike is disposable scaffolding to learn from; say so out loud or someone will mistake it for the product.

The deliverable is a test-ready artifact at minimum sufficient fidelity, the one question it answers, and its wired failure states — feeding the core's "prove it" step and the evidence loop.

Go deeper: Ben Syverson, "Match the fidelity of the prototype to the fidelity of the question" (bensyverson.com/writing/2022/fidelity.html); NN/G, "UX Prototypes: Low Fidelity vs. High Fidelity."

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
