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

Vault-native items are encrypted at rest and stay outside model context. Agents search names, descriptions, tags and aliases, then use immutable `vault:{item-id}` references. For a local command, `easy-vault` obtains existing permission or asks `main`, replaces each reference only when launching the child process, and scrubs exact secret values from its output.

Existing ENV/file credentials remain available to their old consumers as `Legacy (agent-readable)` items until each consumer is checked and converted. Their exact ENV and saved credential names are searchable aliases. Vault-native installations have no legacy migration to run.

| Need | Load |
| --- | --- |
| Create, find or use an item; request permission; manage repeated use, grants or sessions | `vault-use` |
| Find a legacy ENV/file credential, inspect its consumers, repair a migration or convert it safely | `heal-vault-migration` |

Ordinary agents may search metadata and perform read-only usage discovery. Only `main` may approve authority, change a consumer's security profile, revoke access or retire a legacy source. An approved child command receives the value as normal process data, so this path reduces routine exposure rather than containing a deliberately hostile command.
