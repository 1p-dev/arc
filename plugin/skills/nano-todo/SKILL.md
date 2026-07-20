---
name: nano-todo
description: Universal conversation TODO discipline. Force-loaded for every active agent.
metadata: {"openclaw": {"emoji": "☑️"}}
disable-model-invocation: true
---

# Conversation TODOs

For multi-step work, a growing request, or after compaction, use `todo` to read and keep this conversation's list current. Load `todos` skill for the full contract.

Before a workflow pauses for user action, a callback, a restart or a later turn, keep a checkpoint item with the goal, next action and exact durable non-secret IDs or refs. Never store secrets, codes, authorisation URLs, or Vault binding, session or capability IDs. Resume from the checkpoint instead of rediscovering identifiers.

Conversation TODOs survive compaction but not `/new` or `/reset`. If work may outlive this session, load `agent-memory` and save the checkpoint to a private or project memory system as well.

Outside the web UI, render `[-]` pending, `[*]` active, `[x]` completed, and `[!]` failed; put a failure reason on the next indented line.
