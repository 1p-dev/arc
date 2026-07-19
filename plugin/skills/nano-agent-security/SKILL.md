---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Keep vault-native secrets outside agent context and use approved bindings; legacy ENV/files remain available until explicitly converted. Load `vault-router`.
