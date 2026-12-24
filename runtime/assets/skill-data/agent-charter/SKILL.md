---
name: agent-charter
description: "Author an agent-shape flow: write its CHARTER — a `shape: agent` FLOW.md that gives the LLM a goal, a playbook, the skills and contacts it needs. No keyword control flow, no codegen; the charter is wired onto the shared concierge backbone. Read when creating or editing an agent flow."
color: amber
emoji: "✍️"
vibe: Writing an agent flow means writing a charter, not code — goal, playbook, the kit it draws on.
metadata:
  player-one:
    emoji: "✍️"
    always: false
tier: core
tags: [flowdown, flows, shapes, agent, authoring, charter]
disable-model-invocation: true
---

# Authoring an agent flow (the charter)

An agent flow is **not compiled**. You write a **charter** — a `shape: agent`
FLOW.md — and the platform wires it onto the shared concierge backbone
(`runtime/assets/flow-backbones/concierge/`). You give the LLM what it needs and the goal;
it drives the rest (skill-first-principles). Worked example:
`private-repo/1p/plans/concierge/details/examples/calendar.FLOW.md`.

## What a charter contains

- **`## Shape`** — ```agent```.
- **`## Description`** — what the flow is for, in plain English. The first
  paragraph becomes the LLM's standing goal.
- **`## Entry Point`** — the arguments to start it (e.g. `people`, `purpose`,
  `operator`). Agent flows are direct-callable.
- **`## What This Process Needs`** — the kit the LLM loads at the right moment:
  helper skills (`skill:writing-style`, `skill:calendar`), channels
  (`channel:email`, `channel:telegram`), and `skill:concierge` (the protocol).
- **`## Steps`** — a **playbook**, not control flow. Real-action keywords are
  fine (**ASK OPERATOR**, **RUN SKILL**, **RUN FLOW**); drop the compiled-control
  keywords (IF/GOTO/WAIT/RETURN/STOP). The LLM may reorder, loop, or handle
  replies out of order. Steps are optional.
- **`## Business Rules`** + **`## Healing`** — the invariants and what is safe to
  change vs warn the operator about (e.g. never change who is contacted or the
  privacy rule without a warning).
- **`## On Flow Error`** — report to the operator with whatever was gathered.

## Hard rules vs soft prose

Reliability-critical guarantees (privacy: one message per contact, no leakage;
correlation; suspend-don't-finalise) live in the **backbone**, not the charter —
do not restate them as soft steps and do not weaken them. The charter sets the
goal, voice, and playbook; the backbone enforces the plumbing.

## Validate (no state-machine compiler)

Charter validation only: a goal/Description is present, the Entry Point parses,
and every `skill:` and `contact:` it names resolves. There is no architect,
codegen, or transition linter — that is the state-machine shape.

## Then

Route back via `agent-flow-router`: instantiate the backbone with this charter
and run it (`flowdown-invoke` / `flow_runs_start`). While it runs, the operating
manual is the `concierge` skill.
