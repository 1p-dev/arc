---
name: ui-vault
description: "Page skill for the Easy Vault UI at /manage/vault. Use for its searchable secure-item inventory, safe metadata, creation, rotation, access, deletion, lock status, redacted audit and migration controls. Routes migration failures to the hidden heal-vault-migration skill."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault (web UI)

Open Vault from [System → Vault](/manage/vault).

- The list searches names, descriptions, tags, aliases and provenance, and loads in bounded pages as the operator scrolls. It shows safe metadata such as type, state, version, created, updated, expiry and source. It never shows stored values.
- **Add secure item** stores an API key, private key, password, bundle, note or other secret. Give it a clear name, description and aliases so agents can find the right item.
- **Access requests** defaults to all projects and is the only approval surface for operator-controlled or cross-project sharing. The notification bell opens the matching request. Approve or deny it here; channel messages cannot approve it.
- **Access** shares immediate use with an agent or project, adds an agent owner, or explicitly blocks access. Project grants include eligible agents added later. **Operator controls sharing** prevents agent owners changing grants until it is switched off. Grant history records operator and agent changes.
- **Rotate** writes a new encrypted version. **Disable** stops use without deleting history. **Delete** permanently removes encrypted versions and grants after explicit confirmation; consumers using that reference will stop working.
- If the vault is locked, restore the separately mounted key or KMS access and reload the provider. Never recreate the key beside `vault.db` or re-enter every credential as a workaround.
- For legacy ENV/config discovery, collisions, consumer conversion or a missing mirrored provider, load `heal-vault-migration` and follow its read-only inventory first.
