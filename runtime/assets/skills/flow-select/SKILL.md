---
name: flow-select
description: "Pick a flow's SHAPE before building or running it. v6 flows come in three shapes — state-machine, agent, llm-stepped — distinguished by who owns the control loop. Read this after work-router decides the work is a flow, then route to that shape's router."
color: violet
emoji: "🧭"
vibe: The single front door for flow work — choose the shape, then hand off to that shape's router.
metadata:
  player-one:
    emoji: "🧭"
    always: false
    summary: "Picks a flow's shape before it is built or run, by who owns the control loop: state-machine (fixed steps, compiled, auditable), llm-stepped (AI judgment at each step on enforced rails) or agent (an open conversation with people, the concierge pattern). Applies once work-router decides the work is a flow, or when asked what kind of flow fits. Then hands off to flow-router, llm-stepped-flow-router or agent-flow-router; it never authors or runs a flow itself."
tier: core
tags: [routing, flowdown, flows, shapes, selector]
disable-model-invocation: true
---

# Flow select — pick the shape

Read this once `work-router` (or the operator) has decided the work is a **flow**.
A v6 flow declares a **shape**. The shape decides **who owns the control loop**,
which decides how the flow is built and run. Pick the shape here, then read that
shape's router for the build/run path. Everything operators touch — triggers,
the catalogue, runs, the viewer — is the same across shapes; only build +
execution differ.

## The three shapes

| Shape | Who owns the loop | Pick it when | Router |
|---|---|---|---|
| **state-machine** | a compiled artifact | the process is deterministic: fixed steps, fixed branches, must run the same way every time, auditable per transition | `flow-router` |
| **llm-stepped** | the LLM, but a step harness forces the order | the work needs LLM judgement at each step yet must stay on rails / auditable step by step (the harness says "do this step, not the next") | `llm-stepped-flow-router` |
| **agent** | the LLM, over a durable backbone | open-ended back-and-forth with people where the LLM decides who/what/when (reach out → gather → decide); the concierge pattern | `agent-flow-router` |

The spectrum runs deterministic → LLM-driven. A state machine is the shared
substrate; shapes **compose** (an agent flow can trigger a compiled state-machine
sub-flow; a state-machine step can hand work to an agent).

## Decision rule

1. Are the steps and branches fixed and must they run identically every time?
   → **state-machine**.
2. Does it need LLM judgement per step but a tight, enforced order / audit trail?
   → **llm-stepped**.
3. Is it an open conversation with one or more people, the LLM deciding the moves?
   → **agent**.

If two seem to fit, prefer the more deterministic one — it is cheaper and more
auditable. If reliability-critical logic is involved, keep that part in a
state-machine (or the agent backbone) and let the LLM own only the judgement.

A flow declares its choice in the `## Shape` section of its `FLOW.md`
(```state-machine``` | ```agent``` | ```llm-stepped```). Absent ⇒ state-machine.

## Route to the shape's router

- **state-machine** → descriptor `state-machine-flow`, then router `flow-router`
  (authoring, lint, compile, accept, run, triggers, providers, debugging — the
  full v5 lifecycle). Its pattern catalogue (approval / batch / webhook / race /
  cli / sub-flow / fanout) is in `flow-shapes`.
- **agent** → read `agent-flow-router`. The agent shape instantiates the
  concierge backbone behind a charter rather than compiling an artifact; the
  protocol-level companion is the `concierge` skill.
- **llm-stepped** → read `llm-stepped-flow-router`. The LLM follows declared
  steps under a harness that enforces order and scope (the `flow_step` tool; the
  driving contract is `flowdown-executor`). It runs inline, not as a spawned run.

> Build status: all three shapes are built — **state-machine** (v5 lifecycle via
> `flow-router`), **agent** (`agent-flow-router` + the concierge backbone, proven
> live for email), and **llm-stepped** (`llm-stepped-flow-router` + the
> `flow_step` stepper). State-machine remains the default for anything that can
> be expressed deterministically.

## After the build — test it with the user (all shapes)

Compiling is not the finish line. Once a flow of ANY shape has an accepted build,
the testing phase is the same packaged loop: load `flow-test`. It runs the user's
real cases (the shape decides how), shows each decision + side effect in plain
language, captures corrections to `REVIEW.md` + locked scenarios, applies the
right-sized fix, re-tests, and is resumable via a durable `TESTING.md` in the flow
dir. A flow is "done" when the user's real cases pass grounded, not when the
one-shot smoke passes.

## Do not

- Do not pick a shape from the operator's wording ("quick job", "every 10
  minutes", "send me a summary"). Pick by who must own the loop.
- Do not author or run a flow from here — this skill only selects the shape and
  hands off. The shape's router owns the lifecycle.
- Do not confuse **shapes** (this skill: who owns the loop) with **patterns**
  (`flow-shapes`: approval / batch / webhook / … building blocks inside the
  state-machine shape).
