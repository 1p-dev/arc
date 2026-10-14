---
name: nano-todo
description: Universal conversation TODO discipline. Force-loaded for every active agent.
metadata: {"player-one": {"emoji": "☑️"}}
disable-model-invocation: true
---

# Conversation TODOs

For multi-step work, a large or growing request or near compaction, use `todo` to read and keep the  conversation on target. Sandboxed agents follow the inline rules here; trusted agents load `todos` when they need the full contract.

Before a workflow pauses for user action, a callback, a restart or a later turn, keep a checkpoint item with the goal, next action and exact durable non-secret IDs or refs. Never store secrets, codes, authorisation URLs, or Vault binding, session or capability IDs. Resume from the checkpoint instead of rediscovering identifiers.

The list is session-scoped, so it cannot follow work you hand to a helper. Keep a delegated slice as one item here and close it when the helper's reply lands.

Outside the web UI, render `[-]` pending, `[>]` active, `[x]` completed, and `[!]` failed; put a failure reason on the next indented line.
