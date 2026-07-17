---
name: heal-vault-migration
description: Hidden recovery runbook for existing providers, skills, flows and integrations broken by migration from environment variables, config and credential files into the encrypted Easy vault.
parent: heal
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Heal vault migration

Use this when something that worked before the vault upgrade is missing, ambiguous or still expects plaintext. Ordinary agents identify the consumer and item metadata, then ask `main` to perform management or approval work. Sandboxed and passthrough agents have no vault tools.

## What changed

Active API keys and other supported credentials migrate once on gateway boot. Values now live in the encrypted vault. Agent processes receive approved use through bindings, not plaintext environment variables, config fields or credential files. Dormant and lazy integrations migrate when their real consumer is configured.

## Recovery

1. Call `oc_vault_manage` with `action: "status"`, then `migration_status`. A transient failure stays pending and retries at the next normal boot.
2. Search with `oc_vault` by provider, old ENV name, saved name, account hint and aliases. Search returns metadata only. If use is denied, request an exact binding from `main`.
3. Preserve collisions. Distinct plausible values stay as separate items, with stable labels such as `APIKEY1` and `APIKEY2` when metadata cannot distinguish them. Test one candidate at a time through its intended trusted integration or broker binding.
4. Fix the consumer, not the old storage:
   - Provider, image, voice, Fold or channel: reconnect its native vault reference or integration grant.
   - Existing skill or CLI: remove `entries.env`, raw `process.env` reads and credential-file reads. Use the service connector, or an approved binding through `vault-use`.
   - Existing Flowdown flow or provider: declare `{ name, bindingId, consumer, purpose }`, use `rt.credentials.request/use/release`, then recompile and test the active artefact.
   - Generated template or helper: accept a binding name and non-secret configuration only. Unsupported protocols need a named broker adapter.
5. Exercise the real consumer while the legacy source is unavailable. Existence in the vault is not verification.
6. Run `migration_status` again. Use manual `migration_import` or `migration_cutover` only with operator approval after a persistent automatic-migration failure.

## Safety

- Never print, compare, log or copy secret material. Import and byte verification stay server-side.
- Import copies first. Cutover removes only an owned source whose bytes and intended consumer were verified.
- A cut-over external ENV source may still be injected by the host, but the migrated consumer ignores it.
- An existing vault with a missing key stays locked. Restore its original key source and call `reload_keys`; never initialise over it.
- Do not restore plaintext as a fallback. If the protocol cannot be brokered safely, leave the integration unavailable and request an adapter.

Recovery is complete when the active consumer uses the intended item through a minimum grant and exact binding, its old plaintext path is gone or ignored, restart still works, and no secret reached chat, logs or an agent process.
