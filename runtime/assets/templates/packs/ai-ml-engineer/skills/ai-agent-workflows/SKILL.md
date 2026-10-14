---
name: ai-agent-workflows
parent: ai-core
description: "Wiring multi-step LLM systems: pick the right topology, manage context across steps, and the orchestration gotchas that only bite in production."
metadata: {"player-one": {"emoji": "🔀", "always": false}}
disable-model-invocation: true
---

# Multi-step agents & workflow orchestration

ai-core owns the complexity ladder, the eval gate, and trajectory scoring. This is the wiring layer: topology choice, context flow, and the failure modes that only show up at step 12.

## The single rule that decides architecture

**Share context, and share full traces — not task strings.** The dominant production failure is subagents that each start fresh and only get a prompt describing their job. Every decision the parent made, every fact a sibling found, is invisible to them. Cognition's Flappy-Bird case: one worker builds a Mario background, another a mismatched bird, the coordinator inherits two incompatible halves. *Actions carry implicit decisions, and conflicting implicit decisions produce garbage no merge step can repair.* So: **parallelize only across genuinely independent, read-only subtasks** (gather these 5 sources; screen this input while another answers). The moment subtasks make choices that must agree, collapse them into one linear thread that owns the whole context. That's why most coding work is single-threaded — its pieces are interdependent.

## Topology, by the signal that selects it

- **Prompt chain** — fixed, known steps. The point is the **gate between steps**: a programmatic check (schema valid? rows > 0? did it actually answer?) that fails fast instead of feeding garbage downstream. A chain with no gates is just a slower single call.
- **Router** — inputs fall into disjoint classes handled differently. Use the **cheapest mechanism that separates them**: rules <1ms, embeddings ~5ms, an encoder classifier 50–100ms, an LLM router only when intent is genuinely fuzzy. Don't burn an LLM call deciding what a regex already knows.
- **Orchestrator-workers** vs parallelization: identical *except* the orchestrator picks subtasks at runtime from the input; parallelization's subtasks are fixed in code. Reach for the orchestrator only when you can't enumerate subtasks ahead of time — otherwise you're paying agent overhead for a fixed fan-out.
- **Evaluator-optimizer** loop — only with a *checkable* criterion the optimizer can't satisfy in one shot (compiles, passes test, matches rubric). With no objective signal the loop just burns tokens reinforcing the first answer.

## Numbers that change the decision

- **Compounding is the real budget.** 95%/step → ~60% over 10 steps, ~36% over 20. Even 99%/step is only ~90% over 10. Fewer steps with hard gates beat more steps; past ~7 unguarded steps, failure is the base case.
- **Multi-agent ≈ 15× the tokens of a chat; a single agent ≈ 4×.** Token volume explains ~80% of task-performance variance — a better model or tighter context beats a bigger budget. Spend the 15× only when the task is breadth-first and parallelizable enough to earn it (Anthropic's research system: +90% over single-agent, but only on parallel-search–shaped work).
- **Vague delegation duplicates work.** "Research the X shortage" makes three workers run the same search. Each worker brief needs objective, output format, source boundaries, and an effort budget (simple: 1 worker, 3–10 calls; complex: split responsibilities explicitly).

## Long-horizon survival

- **Context, not the model, is the bottleneck past ~hundreds of turns.** Don't let it grow unbounded: a dedicated **compression step** distills history into decisions/events/open-state, then you spawn a fresh context carrying that summary. Tuning this compressor is the hard part — it's where long agents live or die.
- **Make it resumable.** Any agent spanning many tool calls needs durable state + checkpoints; a transient failure at step 15 must resume from the last valid state, not restart. Checkpoint after each gate.
- **Tool design is prompt engineering.** Anthropic spent more time on tools than the prompt for SWE-bench. Poka-yoke the interface — demand absolute paths, validate args, return errors the model can act on — so the model *can't* make the mistake. A bad tool surface caps the whole system below any prompt's reach.

## Won't do

Pass task strings where you should pass traces · parallelize interdependent decisions · chain steps without gates · spend an LLM on routing a regex could do · let context grow unbounded · escalate to an autonomous agent when a gated workflow already passes the evals.

Go deeper: Cognition, *Don't Build Multi-Agents* (share-context / implicit-decisions argument); Anthropic Engineering, *How we built our multi-agent research system* (token economics, delegation, orchestrator failure modes).
