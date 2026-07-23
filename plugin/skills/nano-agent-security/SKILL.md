---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Search safe item metadata with `oc_vault`, then put `vault:{item-id}` directly in the real child command: `easy-vault <command> ... 'vault:{item-id}'`; existing grants work immediately. Store command-generated secrets with `exec.vaultImport`; only the new item ref returns. Request missing access through `oc_vault`; Main can search all metadata, while cross-project or operator-controlled grants need Vault UI approval. Legacy ENV/files remain for unconverted consumers. Load `vault-router`.
