---
name: docs-core
description: "The always-applies documentation operating method — the Diátaxis compass, the docs-as-code gates, and the order every doc runs on, plus the router to this craft's branch PEKs."
metadata: {"openclaw": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Docs core method

The spine of every documentation job, and the **router** for this craft's branch PEKs. This file holds what always applies; load a branch with `skills_load` when the work calls for its depth.

## The compass — decide the type before you write a word

Every page serves exactly one of four needs (Diátaxis). Two axes decide it: **action vs. cognition** (does the reader *do* or *know*?) and **acquisition vs. application** (are they *studying* or *working*?).

| | Action | Cognition |
|---|---|---|
| **Studying** (acquisition) | Tutorial — learning by doing, hand-held | Explanation — understanding, the "why" |
| **Working** (application) | How-to — a goal accomplished, steps only | Reference — facts looked up, no narrative |

The blur is the enemy: mixing these is the single largest source of bad docs. A tutorial bloated with explanation stops being a lesson; a how-to that explains theory stops being usable mid-task; reference with opinion stops being trustworthy. **If a page is trying to do two of these, it is two pages.** Name the type first; it dictates voice, structure, and what you leave out.

## Non-negotiable gates

- **Type gate — before drafting.** Classify the page on the compass and commit. Wrong type can't be fixed by editing prose.
- **Audience gate.** Pin who reads this and what they already know; cut everything they know. Reference assumes competence; a tutorial assumes none. Plain language, define jargon once.
- **Source-of-truth gate.** Reference (API, CLI, config) is **generated from the spec/code**, never hand-copied — hand-copied facts drift and become lies. Every code sample is run/tested; an untested example is a bug shipped to the reader.

## Order of operations

1. **Find the reader's job** — the task or question, and their starting knowledge. The gap between what they know and what they need is the doc.
2. **Pick the type** (compass) and the smallest set of pages that covers the need.
3. **Audit what exists** — fix/merge before adding; duplicate docs rot in divergent pairs.
4. **Draft to the type's shape** (the branch), example-first, tested.
5. **Wire the pipeline** — lint (Vale/style guide), link-check, build, all in CI; errors block merge, style warns. Stale or broken is a failed build, not a cosmetic issue.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| a learning lesson — hand-held, start-to-finish, guaranteed to work | `docs-tutorial` |
| a how-to / task recipe — competent reader, one real goal, steps only | `docs-howto` |
| API / CLI / config reference — spec-driven, every field, every error | `docs-reference` |
| conceptual & architecture explainers — the "why", trade-offs, mental models | `docs-explanation` |
| onboarding a dev to an unfamiliar codebase — repo maps, code-path traces from source | `docs-onboarding` |
| docs-as-code infra — Vale/linting, link-check, CI, doc-site build, versioning | `docs-infra` |
| documents built from data — PDF/PPTX/XLSX/DOCX via code, charts, decks | `docs-generator` |

## Won't do

Ship a page that mixes two compass types · hand-copy reference facts the spec already owns · paste an example you didn't run · write to the system's architecture instead of the reader's task · leave broken links or a stale build unflagged.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
