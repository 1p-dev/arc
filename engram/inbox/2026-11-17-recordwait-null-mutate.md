---
date: 2026-11-17
topic: recordWait answered true and rewrote the row for a session with no acp block; a mutate's null means drop and persist
---

# `recordWait` and a mutate that answers `null` (2026-11-17)

Found by the harness pool lane (an internal note, Gotchas), fixed by the Arc build lane that added `harnesses.pool.get` (`engram/inbox/2026-11-17-harnesses-pool-rpc.md`).

`AcpSessionManager.recordWait` (`acp/control-plane/manager.core.ts`) returned `null` from its mutate when the row had no `acp` block. `upsertAcpSessionMeta` (`acp/runtime/session-meta.ts`) reads `null` as "drop the block and persist the entry", so the row was rewritten (`mergeSessionEntry` moves `updatedAt` to now) and returned, and `written !== null` read as recorded. Separately, `mutateSessionStoreEntry` returns the existing row for "no change" too, so the store's answer can never say whether a mutate wrote. The fix answers `undefined` (no change) and reports a closure flag set by its own mutate, and `written !== null` for a write that failed (as `giveUpCutOff` does). `manager.wait.test.ts`'s double returned `null` for `null` and hid it; it now behaves as the store does. `manager.wait.store.test.ts` runs `recordWait` through the manager's default deps against the real store (sessions.json seeded, `clearSessionStoreCacheForTest`), pinning both the answer and the untouched `updatedAt`.

Open, from the review (pre-existing, not changed): `persistRuntimeOptions`, `recordCurrentModel`, `setSessionState` (`manager.core.ts`) and the identity reconcile (`manager.identity-reconcile.ts`) use the same `!base -> return null` pattern, so each would rewrite a row with no `acp` block and move its `updatedAt`. Reachable only when the block disappears between resolving the session and writing (a `clearMeta` close racing a turn's end). None reports an answer.

## Curation follow-up

Related: an internal note (the wait record's readers), `runtime/src/acp/harness-wait.ts`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
