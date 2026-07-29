---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Vault refs are handles, not values. Find safe metadata with `oc_vault`; pass only `vault:{id}` through an `easy-vault <command>`, `easy-vault env ...`, or `easy-vault file ...` segment so only its child gets the material, including within shell chains or pipelines. Creator access in the current project is immediate; other agent/project access is assigned once and persists until revoked. Easy prepares and closes internal bindings itself, so ordinary exec never requests or releases them. Use `exec.vaultImport` for command-generated secrets. Main may search all metadata; cross-project or operator-controlled sharing needs Vault UI approval. Legacy ENV/files remain for unconverted consumers. Load `vault-router`.
