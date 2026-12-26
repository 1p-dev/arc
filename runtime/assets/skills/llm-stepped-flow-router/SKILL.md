---
name: llm-stepped-flow-router
description: "What to do when the operator has an llm-stepped flow or asks for one by name: run it if you have the flow_step tool, otherwise say you can't run this kind and offer another shape. Also holds the shape's own routing (authoring, driving with flow_step, escalating to state-machine). Other shapes use flow-router or agent-flow-router."
color: violet
emoji: "▶️"
vibe: The middle-ground shape's router — the LLM does each step, a harness keeps it on rails and in order.
metadata:
  player-one:
    emoji: "▶️"
    always: false
tier: core
tags: [routing, flowdown, flows, shapes, llm-stepped, executor]
disable-model-invocation: true
---

# Llm-stepped flow router

Read this for an **llm-stepped** flow — the middle
ground: the LLM does the work of each step, but a harness forces it to declare
and complete each step in order (the `scope` anti-drift). This skill only routes.

## First: do you have `flow_step`?

These flows are driven with `flow_step`, inline or through the conductor. Agents
don't have it by default, but the operator may have added it to you. So when the
operator has such a flow, or asks for one by name, load `flow_step` by name first,
unless it is already attached.

**If you have it,** go on as described below.

**If the load is refused:**

- Tell the operator plainly that you can't run this kind of flow.
- Offer to write it as another shape: `state-machine` when the order is fixed, with
  an agent step wherever a step needs judgement, or `agent` when it is an open
  conversation (`flow-select`).
- Don't do its steps by hand, and don't ask the operator to add the tool, even
  though the refusal suggests it.

## Before building (operator is present)

**First action when the operator is about to build/recompile: `load [[flow-build-chat]]`.** It carries the shape-agnostic pre-flight discipline AND the beta notice you must give the operator at the start of every build chat — read the FLOW.md (`## Description` / `## What This Process Needs` / `## Setup`) + `REVIEW.md`, execute `## Setup` WITH the operator, record every decision to `REVIEW.md`. Only then proceed to the llm-stepped specifics below (step validation, harness wiring).

## The shape in one breath

The harness owns control flow; the LLM is a step executor that NEVER picks the
next step. Each turn it gets a structured **StepBriefing** (`body`, `branches`,
`previousResults`, and `scope` = "focus on X, do NOT do Y yet"), does the step,
and reports the outcome with one `flow_step` call. The harness resolves the next
step. It runs **inline** in the session (via the `flow_step` tool), not as a
spawned run — so `flow_runs_start` redirects llm-stepped flows here.

## Starting an llm-stepped flow

When the operator says "start the flow X" / "run X now" and X is llm-stepped:
with `flow_step` loaded, call `flow_step({action:"start", flowName:"X"})`
straight away, before anything else. Do NOT freelance through the FLOW.md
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
