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

Vault-native items are encrypted at rest and stay outside model context. Agents search names, descriptions, tags and aliases, then use immutable `vault:{item-id}` references. Agent/project assignment is approved once; `easy-vault` then uses that durable grant immediately, replaces each reference only when launching the child process and scrubs exact secret values from its output. Command-generated secrets enter through `exec.vaultImport`, which returns only the new reference.

Existing ENV/file credentials remain available to their old consumers as `Legacy (agent-readable)` items until each consumer is checked and converted. Their exact ENV and saved credential names are searchable aliases. Vault-native installations have no legacy migration to run.

| Need | Load |
| --- | --- |
| Create, find or use an item; request permission; manage repeated use, grants or sessions | `vault-use` |
| Find a legacy ENV/file credential, inspect its consumers, repair a migration or convert it safely | `heal-vault-migration` |

An item's agent owners may share, block or add another owner inside its home project. Use `oc_vault` `access_request` when access is missing, the target is in another project or the item is operator-controlled; only the authenticated Vault UI can approve that request. Main may search metadata across all projects and tell another agent that a candidate exists, but cannot cross-share it. An authorised child receives the value as normal process data, so this reduces routine exposure rather than containing a deliberately hostile command.
