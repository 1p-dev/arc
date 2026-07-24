---
name: nano-agent-security
description: Security boundary for secret collection and use by ordinary agents.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

Vault refs are handles, not values: Easy authorises the ref, then `easy-vault` substitutes it only inside the child process so it stays outside model context. Put every process that needs the secret inside one direct wrapper; a quoted multiline `sh -c` payload is supported, while commands chained or piped after it and refs hidden in generated scripts or files are outside the protected launch. Search safe metadata and request access with `oc_vault`; existing grants work immediately. Store command-generated secrets with `exec.vaultImport`; only the new ref returns. Main can search all metadata, while cross-project or operator-controlled grants need Vault UI approval. Legacy ENV/files remain for unconverted consumers. Load `vault-router`.
