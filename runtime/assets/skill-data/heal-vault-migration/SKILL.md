---
name: heal-vault-migration
description: Hidden runbook for finding, repairing and safely converting legacy ENV, config and credential-file consumers without breaking existing installations.
parent: heal
metadata:
  player-one:
    emoji: "🔐"
disable-model-invocation: true
---

# Heal legacy vault use

Use this when an existing provider, job, skill, flow, script or integration still expects an ENV/config/file credential, or when a previous vault import left it missing or ambiguous. New vault-native installations have no legacy migration to run. Sandboxed and passthrough agents have no vault surface.

## Compatibility rule

For an existing installation, a vault copy is a searchable bridge, not a cutover. Keep the customer-owned ENV/file source available to its old consumers and mark the item `Legacy (agent-readable)` until every consumer is known, converted and tested. Exact ENV names, saved credential names and safe file basenames belong in aliases; preserve every plausible alias and collision.

Infrastructure-managed credentials are native, not legacy. For example, the runtime securely reconciles its supplied `GROQ_API_KEY`; agents must not migrate, project or request its material.

## Discover and assess

1. Record the provider, old ENV or saved name, safe file basename, config field and failing consumer. Never record the value.
2. Search `oc_vault` by the exact old identifier, then fuzzy terms. If no result is clear, omit `query` and page through all candidates with `nextCursor`. Keep ambiguous values as separate candidates and test them one at a time.
3. Ask Main to search all Vault metadata when the item is outside this project; use the operator Vault details page for native-reference checks. Also perform read-only searches for the identifier and aliases across active config, jobs and task payloads, Flowdown source and generated templates, skills, scripts, dynamic tools, MCP configuration and provider stores.
4. Classify each hit as active consumer, source template/generator, example, stale reference or unknown. Unknown and uninspectable consumers block retirement.

## Convert one consumer

1. Produce a short impact list and identify the immutable vault reference for each value.
2. Update both the active consumer and any template or generator that recreates it. Trusted platform integrations store native references; shell and CLI consumers run through `player-one-vault` with literal `vault:{item-id}` arguments; Flowdown artefacts use `rt.credentials.request/use/release`.
3. Test the real operation. Migrated legacy items retain broad trusted-agent use to match their previous exposure; otherwise obtain one durable assignment through `oc_vault`, using the Vault UI only for cross-project or operator-controlled access, then retry. Vault-backed CLI and Flowdown executions use a separate clean runtime identity. Include the normal schedule or trigger and a restart where relevant.
4. Re-run the usage search and repeat for every consumer.

Retire the old source only after the final scan is clear, all consumers pass securely, and the operator explicitly approves binding-aware deletion. There is no global cutover action. `migration_import` may make a non-destructive copy only when the item is missing and the operator has confirmed the source.

## Safety

- Never print, compare, log or copy secret material.
- Never disable a shared legacy source to test one consumer.
- Preserve collisions instead of guessing which key is correct.
- An existing vault with a missing encryption key stays locked. Restore its original key source and call `reload_keys`; never initialise over it.

Recovery is complete when every affected consumer works after restart, the legacy source remains available unless explicitly retired, and no secret reached chat, logs or storage outside the intended child process.
