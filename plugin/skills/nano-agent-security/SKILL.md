---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Vault refs are handles, not values: Easy authorises the ref, then `easy-vault` gives it only to the child process. Use one direct wrapper: `easy-vault command ...`, `easy-vault env KEY='vault:{id}' command`, or `easy-vault file KEY='vault:{id}' -- command` when the child needs a private file; put the complete secret-using flow inside it because outer chains and hidden refs fail closed. An agent-created item already belongs to that agent in the current project; otherwise search safe metadata and request durable access with `oc_vault` once. Store command-generated secrets with `exec.vaultImport`; only the new ref returns. Main can search all metadata, while cross-project or operator-controlled grants need Vault UI approval. Legacy ENV/files remain for unconverted consumers. Load `vault-router`.
