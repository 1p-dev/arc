---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Secrets stay outside model context and agent processes. Collect them through secure user entry, search vault metadata, and use an approved broker binding; load `vault-use` for the contract or ask main for permission.
