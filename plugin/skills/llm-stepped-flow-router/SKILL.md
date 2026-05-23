---
name: llm-stepped-flow-router
description: "Route llm-stepped flow work: understand the shape (llm-stepped-flow), author it (shared flowdown authoring), drive it with the flow_step executor contract (flowdown-executor), or escalate to state-machine. Read after flow-select picks the llm-stepped shape."
color: violet
emoji: "▶️"
vibe: The middle-ground shape's router — the LLM does each step, a harness keeps it on rails and in order.
metadata:
  openclaw:
    emoji: "▶️"
    always: false
tier: core
tags: [routing, flowdown, flows, shapes, llm-stepped]
disable-model-invocation: true
---

# Llm-stepped flow router

Read this after `flow-select` picks the **llm-stepped** shape — the middle
ground: the LLM does the work of each step, but a harness forces it to declare
and complete each step in order (the `scope` anti-drift). This skill only routes.

## The shape in one breath

The harness owns control flow; the LLM is a step executor that NEVER picks the
next step. Each turn it gets a structured **StepBriefing** (`body`, `branches`,
`previousResults`, and `scope` = "focus on X, do NOT do Y yet"), does the step,
and reports the outcome with one `flow_step` call. The harness resolves the next
step. It runs **inline** in the session (via the `flow_step` tool), not as a
spawned run — so `flow_runs_start` redirects llm-stepped flows here.

## Route to the part you need

| You want to… | Read |
|---|---|
| understand the shape — model, when to pick it | `llm-stepped-flow` (descriptor) |
| the strict driving contract (the flow_step loop, scope, terminal calls, escalation) | `flowdown-executor` |
| author/edit one (a `shape: llm-stepped` FLOW.md — steps + keywords) | `flowdown` (shared authoring) + `flowdown-lint` |
| run it | the `flow_step` tool: `flow_step({action:"start", flowName})`, then `complete`/`branch`/`fail`/`return`/`stop` per step |
| a step needs WAIT / ASK OPERATOR / RUN FLOW / RUN JOB / delayed retry | escalate: re-author as `state-machine` (`flow-select` → `flow-router`) |

## Keep it on rails

- Author steps + keywords the stepper understands (IF/ELSE_IF/ELSE, GOTO, STOP,
  RETURN, RETRY, ON ERROR). The compiled-control keywords are interpreted at
  runtime by the harness — there is no Node codegen.
- The LLM honours `scope` and makes exactly one terminal `flow_step` call per
  step. Never skip, never reorder, never pick the next step. See
  `flowdown-executor`.
- If it needs suspension, operator waits, sub-flows, or timers, it is not
  llm-stepped — it is a state-machine flow.

## Old v1/v2 flows

Pre-v6 inline flows convert to the v6 `shape: llm-stepped` format via the upgrade
script (kept under `scripts/`). Run the linter after converting.
