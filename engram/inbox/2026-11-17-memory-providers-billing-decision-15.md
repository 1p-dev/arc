---
date: 2026-11-17
kind: build
tags: [memory-providers, billing, decision-15, memoryUse, when-picked, migrated, paid-by-other, withoutUnpicked, connectedSaveMemories]
topic: Billing per decision 15: the account's switch, a migrated space's card, no yes where someone else pays
---

# Memory billing per decision 15 (2026-11-17)

Decision `08-setup-from-an-agent-and-the-ui.md` (Frank: "yes to all"). Commits: 448df92800 and the reconnect fix 931ec5c727.

- `accounts/connection.ts`: `MemoryConnection.yes?: "migrated"`; `memoryUse(connection, accountPlace)` → `account` | `migrated` | `paid-by-other` (`held.payer === "other"`) | `when-picked`; an account that cannot be read → `when-picked` (fails closed).
- Read by search's `withoutUnpicked` (`search/sources/policy.ts`) and `connectedSaveMemories`; the connected view carries `use`.
- `updateMemoryConnection` and `connectMemory` (reconnect) keep the stored `yes` and `held` (the reconnect case was the billing review's finding).
- `paid-by-other` never fires yet: Fold's listing says only `via: owner` for certain (see the capabilities note). The review flagged that once a provider reports `other`, `held` is never refreshed, so a space that later moves into the operator's own organisation would stay `paid-by-other`: refresh `held` on update or Test, or check at use time, before any provider reports it.
