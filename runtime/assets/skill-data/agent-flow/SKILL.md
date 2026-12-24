---
name: agent-flow
description: "What an agent-shape flow is and when to pick it: the LLM owns the control loop over the durable concierge backbone (reach out, gather, decide). Read after flow-select picks the agent shape; protocol detail is in concierge, authoring in agent-charter."
color: amber
emoji: "🤝"
vibe: The LLM-driven shape — a charter and a backbone, the model decides the moves.
metadata:
  player-one:
    emoji: "🤝"
    always: false
tier: core
tags: [flowdown, flows, shapes, agent, concierge, descriptor]
disable-model-invocation: true
---

# Agent flow (the shape)

The **agent** shape is the LLM-driven end of the flow spectrum: the LLM owns the
control loop over a durable backbone. The lightest shape — a charter, no
compiler. Pick it for open-ended back-and-forth with people where the model
decides who to contact, what to say, and when (reach out → gather → decide).

## Who owns the loop

The LLM does. The flow (the **concierge backbone**) is durable plumbing: it sends
the agent's message to each contact on their channel, awaits replies, correlates
them, holds per-campaign state across restarts, and injects each reply into the
operator's session as an `[[e:inbound-flow-message]]` turn. The LLM reads the
reply and decides the next move. Steps in the charter are a **playbook**, not
compiled control flow.

## Pick it when

- The interaction is a conversation with one or more people, not a fixed script.
- Who/what/when is a judgement call the model should make per reply.
- People reply out of order, partially, or not at all — and that is fine.

If the steps and branches are fixed, pick `state-machine`. If it needs judgement
per step but a tight, enforced order, pick `llm-stepped`. (See `flow-select`.)
Reliability-critical rules still belong in the backbone/tools as hard gates, not
soft charter prose — an agent flow can also call a `state-machine` sub-flow for
deterministic work.

## Guarantees (from the backbone)

- One message per contact; no thread leakage; one partner never sees another's
  reply (privacy invariant).
- Suspend/resume across replies that arrive hours or days apart; state survives
  restarts.
- Correlation by a short run code (email subject `[FL####]`) and by sender; the
  telegram path holds the conversation lock so the main agent stays silent.

## How it is built + run

- It does NOT compile an artifact. It **instantiates the shared backbone**
  (`runtime/assets/flow-backbones/concierge/`) behind a **charter** — author it with
  `agent-charter`.
- The protocol you follow while it runs (reading inbound cards, auth/security,
  per-contact tailoring, the actions) is in the `concierge` skill — load it
  whenever an agent/concierge flow is running.
- Run + route via the shared invoke (`flowdown-invoke` / `flow_runs_start`).

A flow declares this shape with ```agent``` in its `## Shape` section.
