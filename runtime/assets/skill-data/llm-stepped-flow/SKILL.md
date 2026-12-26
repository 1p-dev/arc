---
name: llm-stepped-flow
description: "What an llm-stepped flow is, a kind that needs the flow_step tool, which agents don't have by default: the LLM does each step but a harness forces the order and scope (the middle ground between compiled state-machine and free agent). What to tell an operator who has or wants one is in llm-stepped-flow-router; the driving contract is flowdown-executor."
color: violet
emoji: "▶️"
vibe: Judgement at each step, but on rails — the harness declares the step, you do it, it picks the next.
metadata:
  player-one:
    emoji: "▶️"
    always: false
tier: core
tags: [flowdown, flows, shapes, llm-stepped, descriptor]
disable-model-invocation: true
---

# Llm-stepped flow (the shape)

The **llm-stepped** shape is the middle of the flow spectrum. The LLM does the
work of each step (judgement, tool use), but a **harness owns control flow** and
forces the LLM to declare and complete each step in order. It keeps alignment
tight without compiling the flow to a fixed artifact.

Don't pick this kind for a new flow: it needs `flow_step`, which agents don't have
by default. `llm-stepped-flow-router` says what to do when the operator already has
one or asks for one by name.

## Who owns the loop

The harness does. Each turn the LLM gets a **StepBriefing** — the step `body`,
its `branches`, results so far, and a `scope` line ("focus on this step; do NOT
do the next one yet"). The LLM does that step and reports the outcome; the
harness resolves the next step. The LLM **never** picks the next step, skips, or
reorders. It runs inline in the session via the `flow_step` tool — there is no
spawned process and no Node codegen.

## Pick it when

- The work needs LLM judgement at each step, AND
- the order must stay tight and auditable step by step (you want the harness to
  say "do this step, not the next"), AND
- no step needs a durable timer that must survive a single session.

The driver is a full agent, so ASK OPERATOR, RUN JOB and RUN FLOW run inline,
best-effort — they do NOT force another shape. If the steps are fully
deterministic, pick `state-machine` (compiled). If it is an open conversation the
LLM should drive freely, pick `agent`. Only a step needing a **durable timer** (a
delayed RETRY, or a standalone WAIT of hours/days) is a state-machine flow — the
stepper escalates that. (See `flow-select`.)

## Guarantees

- The harness enforces step order and scope; the LLM cannot run ahead.
- Branch resolution (IF/ELSE_IF/ELSE) and terminator scoping (STOP/RETURN/GOTO
  only on the active path) are done by the harness, not the LLM.
- One terminal action per step (`complete`/`branch`/`fail`/`return`/`stop`); the
  harness applies RETRY / ON ERROR / flow-level error handling on `fail`.

## How it is built + run

- Authored as a `shape: llm-stepped` FLOW.md — steps + keywords, using the shared
  `flowdown` authoring + `flowdown-lint`. No architect/compiler beyond the lint.
- Driven with the `flow_step` tool per the strict contract in `flowdown-executor`.
  `flow_runs_start` redirects here (llm-stepped runs inline, not spawned).

A flow declares this shape with ```llm-stepped``` in its `## Shape` section.
