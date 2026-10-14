---
name: state-machine-flow
description: "What a state-machine flow is and when to pick it: a deterministic, compiled control-flow artifact (the v5 Node system). Read after flow-select picks the state-machine shape, before building or running one. Routing + lifecycle live in flow-router."
color: violet
emoji: "⚙️"
vibe: The deterministic shape — fixed steps, fixed branches, compiled to a runnable artifact that runs the same way every time.
metadata:
  player-one:
    emoji: "⚙️"
    always: false
tier: core
tags: [flowdown, flows, shapes, state-machine, descriptor]
disable-model-invocation: true
---

# State-machine flow (the shape)

The **state-machine** shape is the deterministic end of the flow spectrum: a
compiled artifact owns the control loop. Steps and branches are fixed at compile
time and execute the same way every run. This is the v5 "Node" system; in v6 it
is one shape among three (see `flow-select`).

## Who owns the loop

A compiled `artifact.mjs` does. The author writes a `FLOW.md`; the compiler turns
its steps into deterministic transitions; the runtime spawns and drives the
artifact. The LLM is called only where a step explicitly delegates judgement
(`RUN JOB`, an agent step) — the control flow itself is not the LLM's to change.

## Pick it when

- The process must run identically every time (compliance, billing, anything
  auditable transition by transition).
- Steps and branches are known up front; ordering is load-bearing.
- You want a durable, replayable record of exactly which transition fired.

If the work needs LLM judgement at each step, prefer `llm-stepped`; if it is an
open-ended conversation the LLM should drive, prefer `agent`. A state machine is
also the shared substrate the other shapes build on, so reliability-critical
logic often lives here even inside an agent flow (it can call a state-machine
sub-flow via `flow_runs_start`).

## Guarantees

- Deterministic transitions; same input ⇒ same path.
- Exit-and-resume across waits (a run goes `suspended`, not `completed`, when it
  awaits a human or timer, and resumes from its saved step).
- Full run + event log, saved result, and build/source traceability.

## Build + run it

The lifecycle (author → lint → compile → accept → run → triggers → providers →
debug) is owned by **`flow-router`** — read it next for the state-machine shape.
Its building blocks:

- author: `flowdown`; lint: `flowdown-lint`; compile: `flowdown-compile`
  (coordinator/plan/direct + the `flowdown-compiler-*` family); run:
  `flowdown-invoke` / `flow_runs_start`.
- the pattern catalogue (approval / batch / webhook / race / cli / sub-flow /
  fanout) lives in `flow-shapes` — match the process to a pattern and copy its
  reference flow.

A flow declares this shape by omitting `## Shape` (state-machine is the default)
or by writing ```state-machine``` in it.
