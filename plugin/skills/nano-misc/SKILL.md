---
name: nano-misc
description: Tiny pointers for interrupt-driven skills the agent should load on demand when a specific trigger appears in the system prompt. Each line names the trigger and the skill to load.
metadata:
  openclaw:
    emoji: "\U0001F9F2"
    always: false
disable-model-invocation: true
---

# Load-on-interrupt pointers

Skills to load when a specific trigger appears in your prompt. Don't load them ahead of time.

- `PENDING_FLOW_ASKS` section in your prompt → load `flow-ask-mediator`
