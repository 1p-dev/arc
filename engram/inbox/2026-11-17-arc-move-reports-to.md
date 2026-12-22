---
date: 2026-11-17
kind: event
tags: [arc, reportsTo, leadKeyOf, move, reparent, adopt, arc.move, division, lineage, lead index, LIVE_ROW_OWNS, childSessionKeys, re-organising]
topic: A session's place is the stored reportsTo, read only by leadKeyOf, and teammate move, reparent and arc.move rewrite it
---

# A session's place is reportsTo, and a move rewrites it (2026-11-16 to 17)

Task: an internal plan (Frank: "a couple of new tool methods, and a skill"; the skill is part of the skills rewrite). Five steps, each its own commit.

## The shape

- **One reader of who is above.** `leadKeyOf` (`runtime/src/sessions/session-lineage.ts`) returns `reportsTo ?? spawnedBy ?? parentSessionKey`. Every module that copied the `spawnedBy || parentSessionKey` chain calls it now, and `session-lineage.one-owner.test.ts` fails on a new copy. `leadLinkOf` is the same lead with the field a Trash restore writes it into. `spawnedBy` stays immutable, as history: who started the chat.
- **The place is stored.** The stamp gate (`session-lineage-stamp.ts`) fills `reportsTo`. sessions.db v9 filled it once for old rows (`fillReportsToOnce`, marker `reports_to_filled`) and added `idx_sessions_lead` on `LEAD_SQL`, a COALESCE of the three fields, so a row a writer left unstamped is still found under its lead. Every children query reads that index. The v3 indexes on `spawnedBy` and `parentSessionKey` are kept: an older build a tenant rolls back to names them in `INDEXED BY` and fails without them.
- **A run's end cannot undo a move.** `reportsTo`, `arcTeam`, `role`, `spawnDepth` and `rootSessionKey` are in `LIVE_ROW_OWNS` (`config/sessions/merge-load-state.ts`), and the chokepoint in `store.ts` treats a full-value write that changes a set place as stale. Checked before adding them: no lifecycle write originates those fields for an existing row (the patch gate, the reset, the label takeover and the arc team writes all go round the merge).
- **The move** (`sessions/arc-move.ts` the rule, `arc-move-store.ts` the writes, `agents/team-chat/teammate-move.ts` the tool side): one queue for every move; the caller has descendants reach on a turn from inside, is a manager or the top chat, is proven strictly above the session, and is `under` or above it. It writes the moved row only while it still reports where the move found it, then the catalogue, the managers' `childSessionKeys`, and the depth and root of the branch below, read from the store's lead index (not the catalogue). The registry's runs get the new manager as controller and requester, a harness's credential is minted again, and one `arc-moved` entry names the new manager's key and the division id.
- **reparent** moves a division's lead. **arc.move** (operator-only RPC, like `arc.approve`) brings a chat with no manager into a division.

## Gotchas found on the way

- **The forward list was authority.** `listControlledSpawnedSessions` (`agents/subagent-control.ts`) built a run view owned by the controller for every key in its `childSessionKeys`, with no proof, so a stale copy of the old manager's list would have let it kill and steer a moved teammate. It now counts a child only while `leadKeyOf(child)` is the controller; the session group (the Trash tree) filters the same way.
- **Whole-map readers canonicalise the lead.** `mergeSessionEntryIntoCombined` (`gateway/session-utils.ts`) canonicalised only `spawnedBy`; with `reportsTo` read first it canonicalises both, or a bare `main` lead no longer matched its parent.
- **A restore replaces the row whole now** (`SessionStore.replace`, preserveLoadState false): an import may land on a chat in the Trash, whose row is still there, and the place it brings must win.
- **Not followed on purpose:** the `sessions.list` `spawnedBy` filter (a sandboxed agent's visibility of what it spawned), and the root of a non-subagent chat in `resolveRootSessionKey`.
- **Live-row stamps are not proof.** A forged `rootSessionKey` grants nothing: every authority check climbs `reportsTo`/`spawnedBy` links with stamps untrusted.

## Not built (Frank to confirm, or open in the plan)

A manager adopting a chat on its own word; re-parenting a division with no live manager (ARC.md only); unplaced helpers' division inheritance after a move; old journal entries and lock rows keep their division; moves across projects are refused.
