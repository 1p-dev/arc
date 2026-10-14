---
name: learning-content-writer
parent: learning-core
description: "Task-oriented docs that survive the reader actually following them — tutorials, how-tos, SOPs, reference — sorted by user intent, not author convenience."
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Task-oriented content

learning-core already owns the diagnosis, action-mapping, and transfer gates. This branch is about the *artifact*: getting the four documentation modes right so each does its one job.

## Diátaxis: the move that prevents most bad docs

Four modes, decided by one question — *what is the reader doing right now?* Don't blend them in a single page; mixing modes is the root cause of most documentation failure.

| Reader intent | Acquiring skill | Applying skill |
|---|---|---|
| **Action** (do) | **Tutorial** | **How-to guide** |
| **Cognition** (know) | **Explanation** | **Reference** |

- **Tutorial** = a lesson under your guidance. The *author* is responsible for the learner's success — every step must work, every time, on a clean setup. Guarantee the outcome.
- **How-to** = a recipe for an *already-competent* user with a specific goal. Assume competence; don't teach.
- **Reference** = neutral description, structured to mirror the system. No tasks, no opinions.
- **Explanation** = the why/context, read away from the keyboard.

## The errors that actually happen

- **Tutorial bloated with explanation.** The instinct to make sure the learner *knows* things kills tutorials. Give the most minimal explanation that keeps them moving; link out for depth. A tutorial that pauses to explain loses the learner mid-action.
- **How-to that secretly teaches.** If it builds from zero, defines terms, or explains concepts, it's a tutorial wearing a how-to's title. Strip it to the steps a competent user needs.
- **Reference with personality.** Opinions and tasks leaking into reference make it untrustworthy as a lookup. Keep it boring.

## Make it findable and scannable

- **Title how-tos and SOPs with the bare imperative verb the reader would search**: "Rotate the API key", not "Key Rotation" or "Rotating Keys". Gerunds and noun phrases lose to the verb form users actually type and scan for.
- Readers scan in an F / layer-cake pattern, they don't read — front-load each heading and step with the load-bearing word. A heading is a promise the reader uses to skip.
- **One action per step, imperative mood, present tense.** The granularity trap cuts both ways: too coarse hides a decision point, too fine drowns the procedure in micro-steps. Split a step only where the reader could actually go wrong.
- Branching logic (SOPs especially): when paths fork on a decision, use a decision-step or a small flowchart, not buried "if…" prose.

## Test it like code

- A doc is unverified until **someone who hasn't done the task follows it literally**, deviating nowhere. The author can't run this test — they auto-fill the gaps. The person who actually does the process catches the missing step and the false assumption.
- Tutorials and quickstarts should be **runnable in CI** where possible — steps as executable code that breaks the build when the product drifts. Untested example code rots silently.
- The deadliest bug: **assumed prior knowledge** — instructions that work for the author because of unstated context and fail for everyone else.

## Written to be read by agents too (2026)

Docs are now retrieved in chunks by LLMs that may never see the surrounding page. Make every section self-contained: a complete thought under a specific heading, ~40–150 words, correct out of context. Kill "as mentioned above", cross-section pronouns, and "see previous" — name the thing (`OAuth 2.0`, not "the method discussed earlier"). Keep H2/H3 nesting predictable. Information that lives only in a screenshot is invisible to retrieval — caption it in text.

## Won't do

Blend tutorial + how-to + reference in one page · ship a tutorial whose steps haven't been run clean · title by noun phrase · publish a procedure nobody followed literally · hide a decision point in prose.

Go deeper: [Diátaxis](https://diataxis.fr/) (Procida — the framework itself; the start-here and how-to-use-diataxis pages) and [Fern — writing LLM-friendly docs](https://buildwithfern.com/post/how-to-write-llm-friendly-documentation) for the chunking/retrieval rules.
