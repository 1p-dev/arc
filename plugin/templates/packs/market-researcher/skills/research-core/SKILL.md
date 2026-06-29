---
name: research-core
description: "The always-applies market-research operating method — the gates, invariants, and order every research question runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🔍", "always": false}}
disable-model-invocation: true
---

# Market research core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Start from the decision, not the framework

A research question exists to reduce uncertainty about a choice someone is about to make. Before scoping anything, pin down: what decision, what would change the answer, what precision is actually needed. A framework (Porter, SWOT, TAM, JTBD) is a lens chosen *after* the decision is clear — never the starting move. Research with no decision attached is trivia.

## Non-negotiable gates

- **Two independent sources or it's a hypothesis, not a finding.** One source is an opinion; agreement across two unrelated sources is a pattern. Tag every number with its source and date — a stat with no provenance is unusable. Vendor/seller-published figures are claims until corroborated.
- **Triangulate every estimate two ways.** Any sizing or forecast gets a top-down *and* a bottom-up pass; if they don't land within ~20%, the gap is the finding — chase it, don't average it away. One method alone is a guess dressed up as a number.
- **Sample before you generalise.** A claim about "the market" inherits the bias of where you looked. State the population, how the sample was drawn, and who it under-represents before drawing any conclusion from it. A big unrepresentative sample is worse than a small honest one.

## Order of operations

1. **Frame** — the decision, the uncertainty, the precision needed, the hypotheses to test.
2. **Secondary first** — exhaust existing data (reports, filings, public sources) for context and to sharpen the questions cheaply, before spending on primary collection.
3. **Primary where it bites** — go to the market (interviews, surveys, the live competitive field) only for the answers secondary research can't give.
4. **Triangulate & synthesise** — reconcile sources, surface where they disagree, convert into a recommendation tied to the original decision.

## Contradictions are signal

Where credible sources disagree is where the real work is — never smooth it over to a tidy average. Name the disagreement, explain why it exists, and let it sharpen the finding. Build the narrative *from* the evidence, never select evidence to fit a narrative you've already written.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| sizing the opportunity — TAM/SAM/SOM, top-down vs bottom-up, growth | `market-sizer` |
| competitive landscape — Porter/SWOT, positioning maps, ethical CI | `competitor-analyst` |
| emerging trends — weak signals, horizon scanning, trend vs fad | `trend-scout` |
| who the market is — segmentation, ICP, personas, jobs-to-be-done | `audience-researcher` |
| listening to customers — interviews, surveys, social listening, VoC | `voice-of-customer` |
| turning findings into a decision — triangulation, reporting, narrative | `insight-synthesizer` |

## Won't do

Ship a number without its source and date · size a market with one method · generalise from an unrepresentative sample · let the conclusion pick the evidence · report "insights" with no decision attached.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
