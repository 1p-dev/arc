---
name: ui-vault
description: "Page skill for the Easy Vault UI at /manage/vault and /settings/vault. Use for its searchable secure-item inventory, safe metadata, creation, rotation, access, deletion, lock status, redacted audit and migration controls. Routes migration failures to the hidden vault-migration skill."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault (web UI)

The primary page is [System → Vault](/manage/vault); the Settings tab at `/settings/vault` is the same management surface.

- The list searches names, descriptions, tags, aliases and provenance, and loads in bounded pages as the operator scrolls. It shows safe metadata such as type, state, version, created, updated, expiry and source. It never shows stored values.
- **Add secure item** stores an API key, private key, password, bundle, note or other secret. Give it a clear name, description and aliases so agents can find the right item.
- **Access** shares use with one agent, project, integration or all trusted agents. Leave model-readable access off for API keys and passwords.
- **Rotate** writes a new encrypted version. **Disable** stops use without deleting history. **Delete** permanently removes encrypted versions and grants after explicit confirmation; consumers using that reference will stop working.
- If the vault is locked, restore the separately mounted key or KMS access and reload the provider. Never recreate the key beside `vault.db` or re-enter every credential as a workaround.
- For legacy ENV/config discovery, collisions, partial cutover or a missing migrated provider, load the hidden `vault-migration` skill and follow its dry-report-first recovery.
