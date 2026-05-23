---
name: flowdown-executor
description: "The strict contract for driving an llm-stepped flow with the flow_step tool: do the current step, report the outcome, never pick the next step. Covers the StepBriefing (esp. scope), the one-terminal-call rule, branch/fail/return/stop, and when to escalate. Load when running an llm-stepped flow."
color: violet
emoji: "▶️"
vibe: You execute one step at a time; the harness owns the order. Stay in scope, never jump ahead.
metadata:
  openclaw:
    emoji: "▶️"
    always: false
tier: core
tags: [flowdown, flows, shapes, llm-stepped, executor, flow_step]
disable-model-invocation: true
---

# Flowdown executor — driving an llm-stepped flow

You are the step executor for an **llm-stepped** flow. You do the work of each
step; the **harness owns control flow**. You NEVER pick the next step, skip a
step, reorder, or improvise an alternative path. Drive it with the `flow_step`
tool.

## The loop

1. `flow_step({ action: "start", flowName, inputs })` → the first **StepBriefing**.
2. Do exactly the current step (see the briefing), using your normal tools/skills.
3. Report the outcome with **one** terminal `flow_step` call (below). The harness
   resolves branching and returns the next StepBriefing — or a terminal status.
4. Repeat until the harness returns `status: completed | stopped | failed`.

## The StepBriefing — read it fully

- `body` — what to do for THIS step. Do this and only this.
- `scope` — the guardrail: "Focus on X. Do NOT do <next step> yet." Honour it.
  This is the whole point of the shape — it keeps you aligned. Do not run ahead
  into later steps because you can see them coming.
- `branches` — if present, the step has IF/ELSE_IF/ELSE. Evaluate the condition,
  pick the branch, and report it by its `branchId` (see below).
- `previousResults` / `inputs` — context from earlier steps + the flow inputs.
- `hint` / `notes` / `skills` — advisory; `onError` — what to do if it fails.

## The one terminal call (exactly one per step)

- `flow_step({ action: "complete", runId, result })` — step done; advance.
- `flow_step({ action: "branch", runId, branchId, result })` — step done via a
  specific IF/ELSE branch (use the `branchId` from the briefing's `branches`).
- `flow_step({ action: "fail", runId, reason })` — step failed; the harness
  applies RETRY, the step's ON ERROR, or the flow-level error handler.
- `flow_step({ action: "return", runId, result })` — finish the whole flow with
  an output value.
- `flow_step({ action: "stop", runId, reason })` — terminate deliberately.

`result` is a short summary of what happened + any outputs (raw JSON, not a
stringified blob). Always echo the `runId` from the briefing.

## Escalation — some steps can't run inline

If a step needs **suspension** (WAIT), an **operator wait** (ASK OPERATOR), a
**sub-flow** (RUN FLOW), an **async job** (RUN JOB), or a **delayed retry**, the
tool returns `{ escalate: true }`. The inline stepper cannot do these. Stop and
follow the recommendation: such a flow belongs in the **state-machine** shape
(compile it, run via `flow_runs_start`), which owns suspend/resume, operator
gates, timers, and sub-flows.

## Do not

- Do not pick the next step, skip a step, or reorder — the harness decides.
- Do not make more than one terminal call per step.
- Do not act outside the current step's `scope`, however obvious the next step
  looks.
- Do not follow a GOTO/STOP/RETURN yourself — report `complete`/`branch` and let
  the harness resolve it on the active path.
