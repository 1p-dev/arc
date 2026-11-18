---
name: heal-chat-recovery
parent: heal
description: "Recover lost or missing chats, broken or missing child-chat links, orphaned or broken session rows, missing transcript files, `.deleted.*` and `.reset.*` archives, stale chat metadata and typed Trash. Load when asked to heal a lost chat, find a missing child, repair a broken session, recover a missing file or transcript, restore Trash, or recover a deleted chat."
metadata:
  player-one:
    emoji: "🛟"
    always: false
tags: [heal, chat, recovery, lost-chat, missing-child, broken-session, missing-transcript, trash]
disable-model-invocation: true
---

# Recover chats and child sessions

Load `heal-scan-evidence` when the fault has not been evidenced yet. Load `heal-chat-history` before changing identity, transcript or Trash state. Resolve the configured SessionStore and transcript locations through the runtime. Never infer an instance path from a home directory or treat retired catalogue copies as live authority.

## Establish the target

Record the exact `sessionKey`, agent, expected `sessionId` generation, project, parent key and relation, known child keys, time clues and the requested outcome. Keep a newer live generation separate from an older archive or Trash snapshot at the same stable key.

Find the chat with read-only evidence, widening only as needed:

1. Use `debug_session_list` for active sessions filtered by agent, label and recency.
2. Use `search_query` with `type: "session"` or `type: "session_message"` and distinctive title or message text. Search the current project first in user-facing surfaces, then All Projects. A search hit is a lead from a derived index, not proof that runtime routing is healthy.
3. Use `debug_session_read` with the canonical key. If the runtime row is gone but the generation is known, pass `sessionKey` plus `sessionId`; for a job-owned chat, use the exact `transcriptFile` returned by `debug_job_trace`.
4. Use `debug_job_trace` to recover job session keys and match deleted transcripts against recorded activity time.
5. Inspect global Trash with `trash` action=list, the chat's project first (`projectId`), then every project, with `includeHidden: true` for a cron, subagent or flowdown run. A typed Trash proof takes precedence over archive-only recovery.
6. Run `oc_sessions_find_reset_stubs` for one agent and a narrow key prefix when a live row points to an absent JSONL or a directive-only reset stub. Treat its archive proposals as candidates until the header and a few real turns match the intended chat.

Do not use retired divergence scanners as an action source. They predate the runtime-owned catalogue, shared SessionStore and immutable Trash generation proof.

## Choose the narrowest repair

| Evidence | Safest action |
| --- | --- |
| Runtime row and live transcript agree, but the chat still reads an old path | Confirm the identities, then use `oc_sessions_reload`. |
| Runtime row exists, but it points at the wrong generation and the intended live JSONL header is verified | Use `oc_sessions_repoint`. This changes transcript identity, not arbitrary child relationships. |
| Runtime row is missing and an untrashed live JSONL with the matching header is verified | Use `oc_sessions_adopt`. Verify catalogue import afterwards. |
| The runtime catalogue row has an empty sessionId while SessionStore and the matching live JSONL agree | Run `oc_session_index_repair` with `apply: false`, review the exact proposals, then repeat with `apply: true`. |
| Current JSONL is missing or only a reset stub, an exact `.reset.*` or `.deleted.*` archive is verified, and no Trash proof exists | Use the proposal from `oc_sessions_find_reset_stubs`, then `oc_sessions_restore_from_archive`. Pass the returned archive path rather than constructing one. |
| A typed Trash item exists | Use `oc_sessions_restore_from_trash`, or `trash` action=restore for several exact keys. Restore and verify the complete parent-child subtree; never clear markers separately. |
| Runtime and catalogue metadata remain for an exact transcript generation proven absent, with no recoverable archive or Trash item | Use `oc_sessions_delete({ key })` through its verified `alreadyAbsent` path. It cleans the stale tree without inventing a Trash item. |
| A child link is broken outside typed Trash | Preserve the identities and stop at diagnosis. There is no safe public atomic relink for an arbitrary untrashed child tree. |
| More than one generation or archive could be correct | Stop and ask the operator to choose after showing dates, headers and content clues. |

## Child relationship invariants

Treat the authoritative session group as a tree, not as a key-name convention.

- Keep the cross-chat relationship separate from the JSONL message `parentId` tree. Repairing one cannot substitute for repairing the other.
- Every non-root child has one effective parent: `spawnedBy` first, otherwise `parentSessionKey`. If both fields exist and disagree, the relationship is conflicted.
- The parent records the child in `childSessionKeys`, and the child records the same parent. The authoritative group also reconciles reverse store links and the subagent registry so a raced forward link does not hide a child.
- Every member appears once, no chat is its own ancestor, and every descendant is included before a group mutation.
- Each member's runtime `sessionId` matches its intended transcript header. Parent linkage never justifies substituting a different generation.
- A typed Trash snapshot owns the captured parent relation, complete child membership and generation set. Restore the snapshot as one subtree and reject any newer live generation conflict.

`oc_sessions_adopt` and `oc_sessions_repoint` do not provide a general two-sided child relink. Direct `sessions.patch` calls can leave a half-link and `spawnedBy` is intentionally immutable once set. Do not hand-edit SessionStore or catalogue rows. When no valid Trash proof can restore the tree, hand the evidence to the operator and request a dedicated atomic relink or reconciliation endpoint.

## Absence versus uncertainty

An `ENOENT` from the correctly resolved authoritative target, after the surrounding store and directory were read successfully, proves that exact file is absent. It can satisfy verified deletion or stale-metadata cleanup. It cannot prove that another generation is the right one to restore.

An unresolved state directory, unreadable directory, `EACCES`, database error, malformed identity, non-file path, header mismatch, conflicting relationship or ambiguous archive is uncertainty. Stop without adopting, repointing, deleting, restoring or clearing Trash. Never translate a probe failure into ‘already absent’.

## Verify the recovery

1. Read the exact key again with `debug_session_read` and confirm the expected generation and real messages.
2. Read the authoritative session group and confirm every parent, child and generation. For Trash restore, compare the returned session-key set with the complete snapshot.
3. Confirm the active catalogue and Trash now show the intended state and project assignment.
4. Confirm search indexing rather than assuming it: check `search_index_status`, then query a distinctive recovered phrase with `search_query`. Adopt, catalogue repair and Trash lifecycle operations publish indexing events; allow the bounded scheduler to run.
5. If search remains stale, diagnose the lifecycle event and indexer path. Prefer a narrow session reindex. Use a full `search_reindex` only when the operator accepts the wider cost and no targeted repair is available.

Keep archives or displaced stubs until the chat, child tree and search result have all been verified.
