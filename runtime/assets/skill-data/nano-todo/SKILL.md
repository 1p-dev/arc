---
name: nano-todo
description: Universal conversation TODO discipline. Force-loaded for every active agent.
metadata: {"player-one": {"emoji": "☑️"}}
disable-model-invocation: true
---

# Conversation TODOs

When a task takes several steps, keep them in `todo`, shown or hidden: the operator's Dashboard shows your progress from it. Sandboxed agents follow the inline rules here; trusted agents load `todos` when they need the full contract.

The list survives a compaction. While any item is pending or in progress, every turn carries one line saying how many are open, such as `Todo: 3 open (1 in progress).`; it is gone once none is. The line is a count, not the list: when you need the items or their detail, after a compaction most of all, `todo` view gives them.

Keep each item's text a short line the user can scan, and put its instructions, IDs and conditions in its `detail`, which the web card shows folded.

For your own working steps, keep a separate list: `list: "<name>"` with `hidden: true`. The chat doesn't draw it, so never write it out in a message. Use a shown list for what the person is following. Never put something you need from them only in a hidden list: ask with the question or approval tools, or in your reply.

Before a workflow pauses for user action, a callback, a restart or a later turn, keep a checkpoint item whose line names the goal, with the next action and exact durable non-secret IDs or refs in its detail. Never store secrets, codes, authorisation URLs, or Vault binding, session or capability IDs. Resume from the checkpoint instead of rediscovering identifiers.

The list is session-scoped, so it cannot follow work you hand to a helper. Keep a delegated slice as one item here and close it when the helper's reply lands.

Outside the web UI, render `[-]` pending, `[>]` active, `[x]` completed, and `[!]` failed; put a failure reason on the next indented line.
