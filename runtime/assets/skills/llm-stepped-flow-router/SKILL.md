---
name: llm-stepped-flow-router
description: "Route llm-stepped flow work: understand the shape (llm-stepped-flow), author it (shared flowdown authoring), drive it with the flow_step executor contract (flowdown-executor), or escalate to state-machine. Read after flow-select picks the llm-stepped shape."
color: violet
emoji: "▶️"
vibe: The middle-ground shape's router — the LLM does each step, a harness keeps it on rails and in order.
metadata:
  player-one:
    emoji: "▶️"
    always: false
    summary: "Routes work on llm-stepped flows, where the LLM does each step but the flow_step harness forces the order: shape, authoring, driving with flow_step, escalating to state-machine. Applies once flow-select chose llm-stepped, including starting such a flow. Other shapes use flow-router or agent-flow-router."
tier: core
tags: [routing, flowdown, flows, shapes, llm-stepped]
disable-model-invocation: true
---

# Llm-stepped flow router

Read this after `flow-select` picks the **llm-stepped** shape — the middle
ground: the LLM does the work of each step, but a harness forces it to declare
and complete each step in order (the `scope` anti-drift). This skill only routes.

## Before building (operator is present)

**First action when the operator is about to build/recompile: `load [[flow-build-chat]]`.** It carries the shape-agnostic pre-flight discipline AND the beta notice you must give the operator at the start of every build chat — read the FLOW.md (`## Description` / `## What This Process Needs` / `## Setup`) + `REVIEW.md`, execute `## Setup` WITH the operator, record every decision to `REVIEW.md`. Only then proceed to the llm-stepped specifics below (step validation, harness wiring).

## The shape in one breath

The harness owns control flow; the LLM is a step executor that NEVER picks the
next step. Each turn it gets a structured **StepBriefing** (`body`, `branches`,
`previousResults`, and `scope` = "focus on X, do NOT do Y yet"), does the step,
and reports the outcome with one `flow_step` call. The harness resolves the next
step. It runs **inline** in the session (via the `flow_step` tool), not as a
spawned run — so `flow_runs_start` redirects llm-stepped flows here.

## Starting an llm-stepped flow — the tools + the two-turn pattern

The driving tools (`flow_step`, `flow_response`) live in the **`flow-runs`**
toolset. When the operator says "start the flow X" / "run X now" and X is
llm-stepped:

1. **Turn 1**: reach for the `flow-runs` toolset. Its schemas attach at the
   start of the next turn (platform invariant — see [[nano-tool-naming]]); you
   can't call `flow_step` the same turn, and you don't need to reply `NO_REPLY`
   or do anything.
2. **Turn 2 (next operator message OR a continue nudge)**: call
   `flow_step({action:"start", flowName:"X"})` IMMEDIATELY — first tool of
   the turn, before anything else. Do NOT freelance through the FLOW.md
   steps yourself; the harness's StepBriefing is what keeps the LLM on
   rails (the `scope` anti-drift). An llm-stepped flow without a
   `flow_runs` row is the agent ignoring the harness and risking step-skip
   / step-merge / loss-of-durability.

Then loop: do the step, call `flow_step({action:"complete", runId, result})`,
receive the next briefing, repeat. See [[flowdown-executor]] for the strict
contract.

**Symptom of getting this wrong**: no `flow_runs` row exists for the flow,
but the chat shows the agent doing the work (drafting replies, calling
RUN SKILL targets directly). That's freelancing — no harness protection.
The fix is to abandon the freelance and start over with `flow_step`.

## Route to the part you need

| You want to… | Read |
|---|---|
| understand the shape — model, when to pick it | `llm-stepped-flow` (descriptor) |
| the strict driving contract (the flow_step loop, scope, terminal calls, escalation) | `flowdown-executor` |
| author/edit one (a `shape: llm-stepped` FLOW.md — steps + keywords) | `flowdown` (shared authoring) + `flowdown-lint` |
| run it | the `flow_step` tool: `flow_step({action:"start", flowName})`, then `complete`/`branch`/`fail`/`return`/`stop` per step; `whereami` to re-show the current step |
| a step needs a durable timer (delayed RETRY, or a standalone WAIT) | escalate: re-author as `state-machine` (`flow-select` → `flow-router`). ASK OPERATOR / RUN JOB / RUN FLOW do NOT escalate — the agent does them inline. |

## Keep it on rails

- Author steps + keywords the stepper understands (IF/ELSE_IF/ELSE, GOTO, STOP,
  RETURN, RETRY, ON ERROR). The compiled-control keywords are interpreted at
  runtime by the harness — there is no Node codegen.
- The LLM honours `scope` and makes exactly one terminal `flow_step` call per
  step. Never skip, never reorder, never pick the next step. It can call
  `flow_step({action:"whereami"})` any time to re-show the current step. See
  `flowdown-executor`.
- The driver is a full agent, so ASK OPERATOR, RUN JOB and RUN FLOW run inline,
  best-effort. Only a durable timer — a delayed RETRY, or a standalone WAIT — makes
  it a state-machine flow instead.

## Old v1/v2 flows

Pre-v6 inline flows convert to the v6 `shape: llm-stepped` format (declare the
shape, lint clean, drive via `flow_step`). See the migration in
`updates/2026/0.2.1`. Run the linter after converting.
