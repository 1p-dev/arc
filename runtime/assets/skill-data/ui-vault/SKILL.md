---
name: ui-vault
description: "The Vault page (/admin/vault): the secure-item inventory (Items), pending access requests (Requests), the sharing audit (Activity), per-item sharing with projects and agents, and lock status. Load when the operator asks about a stored secret, an access request, who can use an item, or a locked vault."
tags: [vault, secrets, secret, credentials, password, api-key, items, inventory, tabbed, requests, approve, deny, activity, history, audit, sharing, share, global-scopes, creation, value-replacement, deletion, lock, locked, unlock, legacy, migration, import, capability-grant, capabilities, process-inspection, item-access, review-approval, approve-capability, revoke]
parent: ui-admin
metadata:
  player-one:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault (web UI)

Open Vault from System → Vault in the sidebar. The list page has three tabs: **Items**, **Requests** and **Activity**. Each item page has **Overview**, **Requests** and **Activity** scoped to that item.

- **Items** lists secure items with search across names, descriptions, tags, aliases and provenance (tag and alias chips are clickable and run the same search). A golden key marks a vault-native item; a muted file key plus the `Legacy (agent-readable)` badge marks an import whose old ENV or file source still exists. Older-credential import sits at the bottom of this tab. Stored values are never shown anywhere in the UI.
- **Add secure item** stores an API key, private key, password, bundle, note or other secret. A clear name, description and aliases help agents find the right item. **Replace value** writes a new encrypted version. **Disable** stops use without deleting history. **Delete** removes encrypted versions and grants after confirmation, and anything still using that reference stops working.
- **Requests** holds sharing changes waiting for an operator: cross-project shares, blocks and anything on operator-controlled items. Each row names its item. Review shows the exact item ID and name, authenticated requester, recipient type and immutable ID, project scope, rights, reason and lasting effect before approval; an unknown or inconsistent identity cannot be approved, but can be denied. `?request=<id>` deep-links land here highlighted; when the request is no longer pending the page says it was already approved, denied or expired and points to Activity. Operators never create requests for their own actions: a direct share applies immediately. A request also appears as a card in the chat that raised it, so the operator can approve or deny where they are asked rather than only on this tab; the bell notification still arrives as well. Deciding it there resumes that chat, and the grant and the decision are written together, so an approved request is never left live against a row still showing as pending. Below the item requests (**Item access**), in a **Capabilities** section of its own, this tab also holds capability grants -- standing permissions an agent needs that belong to no single item, such as **process inspection** (reading another process's environment, memory or maps, and attaching a debugger or tracer). No agent holds one by default, main included, and an agent refused for want of one raises the request onto this tab and into the bell. **Review approval** opens a review naming the capability, the agent and its scope and what the agent tried; with **Approve capability** the agent holds it for every command it runs in that scope until an operator revokes it here (**Revoke** on the grant's row), and **Deny** turns a request down. Deciding one does not resume the chat that asked: tell that agent to run the command again once it is granted.
- **Activity** shows append-only sharing history with exact principals, scopes, rights and active or revoked state, plus the redacted use audit. A use row that only read or resolved an item successfully is kept for 72 hours; writes, sharing changes and refusals stay. **Review access** opens the authoritative grant on its item page. Secret values are never recorded.
- **Share** (item Overview) manages grants as removable chips: projects, and agents grouped by scope project (home project first; an "Anywhere" row for global entries such as all trusted agents). `+ Add agent` has an `in <project>` scope control: home project by default, any named project, or **All projects** for every project including future ones. Sharing lets agents find the item; an operator share to an agent audience also includes use. For secure notes, a checkbox adds read. The **Only operators can share** switch makes every share need an operator decision.
- **Current access** is the authoritative list of every active grant, including its exact principal ID, scope, rights, creator, date and expiry. `?grant=<id>` highlights one grant. Removing access requires confirmation and blocks future use; a value already handed to a process cannot be recalled. **Connected uses** are automatic bindings created from grants, not grants themselves; disconnecting one does not remove its underlying grant. A scoped block wins over broader sharing.
- If the vault is locked, restore the separately mounted key or KMS access and reload. Never recreate the key beside `vault.db` or re-enter every credential as a workaround.
- For legacy ENV/config discovery, duplicates, consumer conversion or a missing mirrored provider, the `heal-vault-migration` skill holds the read-only inventory workflow.

## Related places

- [Provider settings](/admin/providers) -- model provider keys and sign-in
- [Agents](/agents) -- the agents an item can be shared with
- The `page.navigate` panel command can take the operator to these; the `web-ui-pages` skill is the authority for any route not listed here.
