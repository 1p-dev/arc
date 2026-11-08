---
name: vault-router
description: "Search or load this for the Player One Vault: storing, finding or using API keys, secure notes and other secrets; connecting providers and services; grants, project scope and operator requests; legacy ENV/file credentials; or converting old consumers. Gives the basic model and routes to the detailed operational skills."
tier: core
tags: [vault, credentials, secrets, api-key, secure-note, connection, oauth, projects, legacy, migration, grants, bindings]
metadata:
  player-one:
    tools: [oc_vault]
    summary: "Router for the Player One Vault: storing, saving, finding or using an API key, token, password, private key or secure note; using a secret in a command without exposing it (`vault:` references); generating a random secret; granting an agent or project access. Routes to `vault-use` (create, search, import, reference, access), `connect-credentials-router` (connect a provider or OAuth account), `ui-vault` (the Vault page: requests, grants, replace, delete), `projects` (moving work between projects) and `heal-vault-migration` (legacy ENV or file credentials)."
    emoji: "🔐"
---

# Vault

Vault is Player One's encrypted store for API keys, private keys, passwords, secure notes and other secret data. Values stay outside model context. Agents work with safe metadata and stable references; a usable agent/project assignment is granted once and remains valid until revoked. The agent that creates an item can use it immediately in that project.

Use the path owned by the consumer. Trusted runtime integrations and connection tools keep a native reference and resolve it server-side. Agent-controlled commands use an immutable `vault:{item-id}` reference through `player-one-vault`, which replaces it only for the launched child and scrubs exact secret values from output; a reference in the `exec` `env` parameter is refused rather than resolved. Ordinary use does not manually request or release a binding. A fresh random secret nobody holds yet comes from `oc_vault` `generate`, which mints it server-side with length and format requirements and returns the reference, revealing the value once at creation only when asked. Command-generated secrets enter through `exec.vaultImport`, which returns only the new reference.

| Need | Load |
| --- | --- |
| Create, search, list, use or import an item; understand references; request or manage durable assignment | `vault-use` |
| Connect a provider, OAuth account or named service, or bind a credential into config | `connect-credentials-router`, then the service skill it selects |
| Use the operator Vault UI for items, pending requests, grants, activity, replacement, deletion or legacy import | `ui-vault` |
| Move a chat or its work to another project, or understand how project moves affect Vault access | `projects` |
| Find a legacy ENV/file credential, inspect its consumers, repair a migration or convert it safely | `heal-vault-migration` |

Existing ENV/file credentials remain available to their old consumers as `Legacy (agent-readable)` items until every consumer is checked and converted. Their ENV and saved credential names remain searchable aliases. New installations have no legacy migration to run.

Moved from the base prompt (nano-misc) on 2026-11-07.

- Vault-native installs skip migration; existing ENV/files stay usable and their mirrored Vault items keep legacy-wide access until checked conversion.

Project scope is an access boundary. Main may search metadata across all projects and tell another agent that a candidate exists, but it cannot silently share across projects. Vault access does not move with a chat or other entity; review it through `projects` and use the authenticated Vault UI for cross-project or operator-controlled approval. An authorised child receives the value as normal process data, so Vault reduces routine exposure rather than containing a deliberately hostile command.
