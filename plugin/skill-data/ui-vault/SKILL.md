---
name: ui-vault
description: "Page skill for the Easy Vault UI at /manage/vault. Use for its tabbed secure-item inventory (Items), pending operator access requests (Requests), sharing history and audit (Activity), per-item sharing with projects and agents including global scopes, creation, value replacement, deletion, lock status and legacy migration import. Routes migration failures to the hidden heal-vault-migration skill."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault (web UI)

Open Vault from System → Vault in the sidebar. The list page has three tabs: **Items**, **Requests** and **Activity**. Each item page has **Overview**, **Requests** and **Activity** scoped to that item.

- **Items** lists secure items with search across names, descriptions, tags, aliases and provenance (tag and alias chips are clickable and run the same search). A golden key marks a vault-native item; a muted file key plus the `Legacy (agent-readable)` badge marks an import whose old ENV or file source still exists. Older-credential import sits at the bottom of this tab. Stored values are never shown anywhere in the UI.
- **Add secure item** stores an API key, private key, password, bundle, note or other secret. A clear name, description and aliases help agents find the right item. **Replace value** writes a new encrypted version. **Disable** stops use without deleting history. **Delete** removes encrypted versions and grants after confirmation, and anything still using that reference stops working.
- **Requests** holds sharing changes waiting for an operator: cross-project shares, blocks and anything on operator-controlled items. Approve or deny in place; `?request=<id>` deep-links land here highlighted. Operators never create requests for their own actions: a direct share applies immediately.
- **Activity** shows the append-only sharing history and the redacted audit log. Secret values are never recorded.
- **Share** (item Overview) manages grants as removable chips: projects, and agents grouped by scope project (home project first; an "Anywhere" row for global entries such as all trusted agents). `+ Add agent` has an `in <project>` scope control: home project by default, any named project, or **All projects** for every project including future ones. Sharing lets agents find the item; an operator share to an agent audience also includes use. For secure notes, a checkbox adds read. The **Only operators can share** switch makes every share need an operator decision.
- **Approved access** lists durable use entries bound automatically from grants; **Other access** lists blocked principals and system-level grants. A scoped block wins over broader sharing.
- If the vault is locked, restore the separately mounted key or KMS access and reload. Never recreate the key beside `vault.db` or re-enter every credential as a workaround.
- For legacy ENV/config discovery, duplicates, consumer conversion or a missing mirrored provider, the `heal-vault-migration` skill holds the read-only inventory workflow.

## Related places

- [Provider settings](/settings/providers) -- model provider keys and sign-in
- [Agents](/agents) -- the agents an item can be shared with
- The `page.navigate` panel command can take the operator to these; the `web-ui-pages` skill is the authority for any route not listed here.
