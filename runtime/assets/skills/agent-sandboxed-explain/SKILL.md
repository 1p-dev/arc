---
name: agent-sandboxed-explain
description: "Plain-language explanation of what a sandboxed agent is, what information it can use, which actions it can take, and why it never joins teams or jobs. Any agent can explain this; only main can create or alter one. Load when an operator asks what a sandboxed, jailed, customer-facing or public agent can and cannot do, how it differs from a worker, or whether it can reach data, tools, channels or other agents."
tags: [sandbox, agents, customer-facing, capabilities, explanation]
metadata:
  player-one:
    emoji: "🔒"
    summary: "Plain-language explanation of what a sandboxed agent (a public, customer-facing bot reached by web chat, Telegram, WhatsApp or email) can know and do: its own knowledge and granted read-only memory, notifying its owner, owner-built sandbox_* tools, and why it has no shell, Vault or web search and never joins teams or jobs. For any agent answering an operator's question about one; creating or changing a sandboxed agent is main's job through agent-router."
---

# Sandboxed agents in plain language

**Explaining is not changing.** Any agent can use this to answer what a
sandboxed agent is and what it can do. **Only main can create, configure,
tune or retire an agent** -- if the operator wants a change rather than an
explanation, say that plainly and point them at main, which routes it through
`agent-router`. A sandboxed agent cannot alter even itself; that is the design,
not a fault.

A sandboxed agent is a standalone customer-facing specialist with one narrow job. People normally reach it through web chat or a connected channel such as Telegram, WhatsApp or email. It is designed to handle untrusted customer messages without exposing the owner's wider system.

## What it can know

It can read its owner-written role, instructions and knowledge, search its own workspace, and read memory systems or workspaces that the owner explicitly grants. Those grants are deliberate and read-only. It does not have a general view of Player One or the owner's internal data.

This means 'it has no data unless a tool is built' is not accurate. It can already use its own knowledge and explicitly granted reference material. A tool is needed when it must read from or act on an external system that has not been provided as safe reference material.

## What it can do

It can answer users from the information it is allowed to read, ask the user for missing details, notify the human operator, keep a conversation TODO and record write-only suggestions for its owner to review.

Shared with another Player One instance, it answers that side with `remote_send`, and its owner can talk to it privately in the same chat.

Reads from or actions in external business systems require a narrow owner-authored `sandbox_*` tool built and assigned for that exact purpose. Credentials stay outside the sandbox, fixed inputs and destinations limit the action, and only approved response fields return to the agent.

## What it cannot do

It has no shell, Vault access, general web or internal search, global skill catalogue, arbitrary file-writing, self-editing or agent-spawning access. It cannot widen its own permissions or install a new capability.

It is not a worker, coordinator or teammate. Never place it in a team roster, job, delegation chain or team-chat thread. Use a trusted internal worker or coordinator for administrative, open-ended or multi-agent work.

## The useful mental model

Treat it like a public-facing specialist with an owner-written handbook, explicitly shared reference shelves and a small set of pre-approved forms. It can serve customers within that boundary. Anything broader goes back to the owner.
