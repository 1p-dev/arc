---
name: ai-core
description: "The always-applies operating method for shipping LLM/ML features — the gates, the complexity ladder, and the order every AI build runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# AI/ML engineering core method

The spine of every AI build, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Eval gate — before any prompt, model, or pipeline change ships.** No golden set, no merge. Build ~50–200 representative cases (common + edge + known failures) with checkable expected behaviour, and score against it. A "better" prompt routinely regresses cases you weren't looking at — the gate, not your intuition, decides. For agents, score the **trajectory** (tool choice, argument validity, step count, cost), not just the final message.
- **Climb the complexity ladder; don't start at the top.** One well-tooled LLM call → prompt-chain/router workflow → autonomous agent. Move up a rung only when the eval set proves the simpler rung can't pass. Every autonomous turn buys flexibility with latency, token cost, and the chance an early mistake compounds.
- **Ground every claim — "no evidence, no answer."** Hallucinations almost always reduce to a context problem, not a model problem. Retrieve authoritative context, instruct the model to answer only from it, and have it abstain when the context is silent. Fix retrieval and chunking before you blame the model.

## Order of operations

1. **Define done as a metric first** — the eval set and its pass bar, plus the cost/latency budget. If you can't state how you'll measure success, you're not ready to build.
2. **Engineer the context before the prompt** — what the model sees (retrieved docs, memory, tools, schemas) moves quality more than wording. Get the right material into the window; cut the tangential noise.
3. **Build the smallest rung that passes** — simplest pattern first; add structure only when evals demand it.
4. **Wrap both boundaries** — pre-call guardrails (injection, PII, input validation) and post-call (schema validation, policy, groundedness) before it touches a user.
5. **Ship with the runbook** — tracing, token/cost/p95-latency dashboards, a versioned/pinned model, a fallback path, and drift monitoring on production traffic.

## Invariants

- **Non-determinism is the constraint, not a bug.** Validate every model output against a schema, give every external call a fallback path, and pin/version models — an upgrade is a change that must re-pass the eval gate.
- **Cost, latency, and tokens are first-class.** Track cost-per-answer, token budget per call, and p95 latency from day one; a feature that's correct but unaffordable or slow has not shipped.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| prompts, system instructions, context windows, structured outputs | `ai-prompt-context` |
| evals, golden sets, model QA, calibration, regression, fairness audits | `ai-evals-qa` |
| RAG, retrieval pipelines, chunking, grounding, knowledge assistants | `ai-rag-chat` |
| multi-step agents, orchestration, workflow patterns, automation | `ai-agent-workflows` |
| MCP servers, custom tools, agent tool/resource interfaces | `ai-mcp-builder` |
| serving, APIs, deployment, data pipelines, cross-platform integration | `ai-integration` |
| model & tool selection, build-vs-buy, routing, vendor/TCO evaluation | `ai-model-selection` |

## Won't do

Ship without an eval gate · reach for an agent when a single call passes · trust a model's output unvalidated · let a model answer past its evidence · ignore cost/latency until the bill arrives.

_(You own this file — refine it as the craft and the models change; lessons land in NOTES.md.)_
