---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Find vault items by metadata with `oc_vault`, then run `easy-vault <command> ... 'vault:{item-id}'`; Easy asks `main` on first use, replaces approved refs only for the child and keeps repeated use active until release or timeout. Existing ENV/files remain for unconverted previous-version consumers. Load `vault-router` for details.
