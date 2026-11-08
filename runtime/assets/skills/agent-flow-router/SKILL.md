---
name: agent-flow-router
description: "Route agent-shape flow work to the right part: understand the shape (agent-flow), author a charter (agent-charter), the concierge protocol companion, the backbone substrate, or run it. Read after flow-select picks the agent shape."
color: violet
emoji: "🤝"
vibe: The agent shape's router — charter in, concierge backbone underneath, the LLM driving the loop.
metadata:
  player-one:
    emoji: "🤝"
    always: false
    summary: "Router for building, editing or running an agent-shape flow, where an LLM drives the loop over the shared concierge backbone (an outreach campaign that messages contacts and acts on their replies): the shape itself (agent-flow), writing its charter (agent-charter), the backbone protocol (concierge), the build-chat pre-flight (flow-build-chat) and starting a run (flowdown-invoke). Read after flow-select picks the agent shape; not for state-machine or llm-stepped flows."
tier: core
tags: [routing, flowdown, flows, shapes, agent, concierge]
disable-model-invocation: true
---

# Agent flow router

Read this after `flow-select` picks the **agent** shape (the LLM owns the loop
over a durable backbone — the concierge pattern). This skill only routes; the
parts it points at carry the detail.

## Before building (operator is present)

**First action when the operator is about to build/recompile: `load [[flow-build-chat]]`.** It carries the shape-agnostic pre-flight discipline AND the beta notice you must give the operator at the start of every build chat — read the FLOW.md (`## Description` / `## What This Process Needs` / `## Setup`) + `REVIEW.md`, execute `## Setup` WITH the operator, record every decision to `REVIEW.md`. Only then proceed to the agent-specific bits below (charter wiring, backbone instantiation).

## The agent shape in one breath

The LLM is the program; the flow is durable plumbing — it reaches each contact
on their channel, awaits replies, correlates them, holds state across
restarts, and surfaces each reply into the operator's session as an
`[[e:inbound-flow-message]]` turn. The LLM decides what to do with each reply.
You do **not** compile an artifact: an agent flow **instantiates the shared
concierge backbone** behind a charter.

## Route to the part you need

| You want to… | Read |
|---|---|
| understand the shape — model, guarantees, when to pick it | `agent-flow` (descriptor) |
| author/edit an agent flow (write its charter) | `agent-charter` |
| understand the protocol the backbone speaks (actions, correlation, privacy, the muzzle) | `concierge` |
| see the backbone substrate itself | `plugin/flow-backbones/concierge/` (artifact + charter template + manifest) |
| run / trigger it | `flowdown-invoke` (shared invoke; `flow_runs_start`) |
| compose with another shape (e.g. call a state-machine sub-flow for deterministic work) | `flow-select` → that shape, then `flow_runs_start` by run code |

## Keep it on rails

- The backbone authors no content — the LLM composes every message; the backbone
  delivers it and brings the reply back. Privacy invariant: one message per
  contact, no thread leakage, never reveal one partner's reply to another.
- Reliability-critical rules live in the backbone/tools as HARD GATES, not soft
  charter prose.
- The agent shape is the lightest: a charter, no architect/compiler/linter
  beyond charter validation. If the work is deterministic, prefer state-machine;
  if it needs judgement on rails, prefer llm-stepped (`flow-select`).

## Do not

- Do not write keyword control flow (IF/GOTO/WAIT/RETURN) in an agent charter —
  steps are a playbook the LLM follows, not compiled transitions.
- Do not hand-run the backbone; instantiate + invoke through the lifecycle.
