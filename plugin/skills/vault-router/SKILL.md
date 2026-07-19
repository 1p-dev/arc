---
name: vault-router
description: "Search or load this for Easy vault concepts, storing or finding API keys and secrets, grants and bindings, legacy ENV/file credentials, or converting old consumers. Routes to the hidden operational skills."
tier: core
tags: [vault, credentials, secrets, api-key, legacy, migration, grants, bindings]
metadata:
  openclaw:
    emoji: "🔐"
---

# Vault

Vault-native items keep values outside agent context and processes. Agents may search names, descriptions, tags and aliases, then ask `main` for the exact binding needed to use an item.

Existing ENV/file credentials remain available to their old consumers as `Legacy (agent-readable)` items until each consumer is checked and converted. Their exact ENV and saved credential names are searchable aliases. Vault-native installations have no legacy migration to run.

| Need | Load |
| --- | --- |
| Create, find or use an item; request permission; manage repeated use, grants or bindings | `vault-use` |
| Find a legacy ENV/file credential, inspect its consumers, repair a migration or convert it safely | `heal-vault-migration` |

Ordinary agents may search metadata and perform read-only usage discovery. Only `main` may approve authority, change a consumer's security profile, revoke access or retire a legacy source.
