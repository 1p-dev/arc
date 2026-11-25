---
name: heal-chat-history
description: "How Arc maps chats to transcript generations, which runtime stores are authoritative, how Trash proofs protect delete and restore, and which recovery tool fits missing, blank, diverged or deleted chat history. Load for missing history, stuck loading, vanished messages, duplicate chats, reset stubs, Trash restore or permanent-delete verification."
color: emerald
emoji: "🧷"
vibe: Recover the proven transcript generation, preserve newer live generations, and never turn an uncertain probe into a deletion.
metadata:
  player-one:
    emoji: "🧷"
    always: false
tier: core
tags: [heal, session, transcript, jsonl, session-index, recovery, trash, knowledge]
disable-model-invocation: true
---

# Chat history recovery

## Authorities and derived state

| Surface | Authority | Recovery rule |
| --- | --- | --- |
| Transcript JSONLs | Message content and generation lineage | The session header `id` must match the filename generation ID. Reset, deleted and live variants can all belong to one chat lifetime. |
| `sessions.db` through the runtime SessionStore | Current sessionKey to sessionId routing, runtime metadata and parent links | Use runtime session RPCs. Never read or edit a retired `sessions.json` file as current state. |
| `$PLAYER_ONE_STATE_DIR/1p.db` | Active chat catalogue, project membership and immutable typed Trash records | `session_index`, `session_projects` and `trash_index` are runtime-owned. Use catalogue or Trash APIs and lifecycle RPCs. |
| In-process binding cache | Current runtime transcript-path bindings | `oc_sessions_reload` clears it; `oc_sessions_repoint` clears it as part of an identity change. SIGUSR1 does not. |

Search is a derived index rebuilt from transcripts and domain events. Chat-history paging offsets also live in `1p.db`, but remain a separate disposable cache. Restore leaves paging offsets intact; verified permanent purge removes offsets for every captured generation.

The old `session_index` and `trash_index` tables in `jobs/orchestration.db` are rollback evidence after migration, not live catalogue authority. The orchestration DB still owns unrelated job data. Do not repair a chat by writing its legacy catalogue rows.

## Identity and Trash proof

`sessionKey` is the stable URL identity. `sessionId` is a transcript generation ID and can change after reset or rotation.

A Trash item snapshots the session generation at deletion time: agent, current sessionId, every proven transcript generation, project, parent relationship and child membership. This snapshot is immutable. A marker for sessionKey K and generation S1 must never hide, restore or purge a newer live K/S2.

Moving a chat to Trash keeps its runtime row and transcript files. Active catalogue queries hide only the generation that matches the Trash snapshot. The complete linked child-chat tree moves with the parent.

Restoring from Trash must repoint every captured parent and child to its snapshot current generation, verify parent links, then remove the complete Trash subtree. Use `oc_sessions_restore_from_trash({ key })`. A newer generation at the same key is a conflict and must be preserved.

Permanent deletion must work from the immutable Trash proof, not a mutable group response or a caller-supplied list. It purges all captured transcript generations for every child, verifies runtime rows and links, drops their paging offsets, then removes Trash and catalogue rows. `purgeOutcome: "already_absent"` is success only when authoritative probes completed and every verification flag is true. `unverified`, permission errors, database errors and failed probes are failures.

If ordinary permanent deletion finds that the session key now belongs to a different generation, its refusal is protecting that current chat. A key whose catalogue row carries no generation is a chat whose first turn never bound one, not a rival chat, and ordinary permanent deletion removes it. With explicit operator approval, `mode: "force_permanent"` removes only the immutable generations captured by the broken Trash record. It must not abort, unbind, remove routing for or overwrite the different current generation. It may tolerate stale or missing parent metadata from the captured generation, but incomplete transcript proof and filesystem or database uncertainty still block deletion.

## Tool routing

- `oc_sessions_repoint({ key, sessionId })` reconnects a stable sessionKey to a proven live transcript generation, clears stale `sessionFile` compatibility data and the binding cache, and emits `sessions.changed`.
- `oc_sessions_adopt({ key, sessionId })` recreates a missing runtime row from an existing, verified JSONL and imports its metadata into the runtime chat catalogue.
- These, `oc_sessions_restore_from_trash`, `oc_sessions_delete`, `oc_sessions_batch` and `oc_sessions_recover_all` are owner-only and work only from a turn the operator or this installation's own agents drive. Anything else (a contact's message, another instance's chat, a sandboxed agent, work passed on from one of them) gets `operator_only` or `sandboxed_agent` and nothing changes: tell the operator, and don't try another way.
- `oc_sessions_restore_from_archive({ key, archive, sessionId })` verifies an archived JSONL header, renames that exact generation into place and adopts it. It rolls the rename back if the runtime write fails.
- `oc_sessions_restore_from_trash({ key })` restores the complete immutable Trash subtree, including child chats and parent links.
- `oc_sessions_delete({ key })` moves the complete chat tree to Trash. `mode: "permanent"` is irreversible and requires verified deletion of every captured generation before Trash markers are removed. Use `mode: "force_permanent"` only after the operator explicitly approves deleting a broken Trash record; it preserves any different current generation at the same key.
- `oc_session_index_repair({ apply: false })` repairs only an existing 1p.db catalogue row whose sessionId is empty while `sessions.db` names a non-empty generation and its JSONL is proven present. Dry-run first.
- `oc_sessions_find_reset_stubs` finds runtime generations that are valid but contain only reset or model-switch directives and pairs them with a likely reset archive.
- `oc_sessions_reload` clears the binding cache when disk and databases agree but messages still land in an old transcript.

## Missing transcript semantics

An `ENOENT` result from a healthy authoritative probe means that exact file is already absent. For deletion this can count as done; for restore or catalogue repair there is nothing at that path to reconnect.

An unreadable directory, `EACCES`, database failure, malformed identity, header mismatch or other probe failure is uncertainty. Stop. Do not create a Trash marker, remove one, apply a repair or report permanent deletion from an uncertain result.

If a runtime row and catalogue row point to a transcript that is authoritatively absent, clean stale metadata rather than inventing a Trash item. A recoverable reset or deleted archive is different: inspect its header and use the archive restoration tool.

## Reset swaps

A reset, a `/model` change or a channel rotation can archive the previous JSONL and create a fresh generation under the same sessionKey. The runtime store, catalogue and cache can all agree on the fresh generation while the user sees a blank chat.

The usual reset-stub signature is a small JSONL, a session header rooted in the runtime process directory, only gateway-injected directive acknowledgements, and a larger `.reset.<timestamp>` archive created at the same instant.

Run `oc_sessions_find_reset_stubs`, inspect the proposed archive header and a few turns, then use `oc_sessions_restore_from_archive`. Do not use catalogue repair for a reset stub because its sessionId linkage is already valid.

## Catalogue-only repair

Use `oc_session_index_repair` when the 1p.db catalogue row exists but its sessionId is empty. It compares against `sessions.db` through SessionStore, proves the target JSONL is a regular file and updates only the existing catalogue row. It leaves runtime routing, transcripts, Trash proofs and history paging offsets unchanged.

Start with a narrow dry run:

```
oc_session_index_repair({
  agentId: "main",
  sessionKeyPrefix: "agent:main:aa:",
  apply: false,
  maxFixes: 200
})
```

Apply only reviewed proposals. `transcript-already-absent` is a clean skip. `transcript-probe-failed` blocks apply until the storage path can be verified.

## A transcript that holds a credential

When a tool printed one of the gateway's own credentials into a chat before the exec output was redacted, the value is in the persisted transcript. `chat.redactCredentials {sessionKey}` finds it without anyone naming or seeing it: the gateway searches for the values of its own credential-named variables and answers with the entries and the variable names it found, nothing more. That is the dry run and it is the default; read it first. `chat.redactCredentials {sessionKey, apply: true}` rewrites those entries with `[REDACTED:NAME]` markers and keeps every id, parent and sequence, so links into the chat stay valid, and the paging index rebuilds itself. Rotate the credential as well; the marker names which one.

## Symptom map

| Symptom | Likely fault | Action |
| --- | --- | --- |
| Sidebar row opens nothing | Catalogue sessionId is empty or differs from runtime | Dry-run `oc_session_index_repair`; use `oc_sessions_repoint` when the runtime identity itself is wrong. |
| Chat opens with only model-switch lines | Valid reset stub replaced the useful generation | Run `oc_sessions_find_reset_stubs`, inspect the archive, then restore it. |
| Messages appear then vanish after refresh | Binding cache points at an old path | Confirm disk and database identities, then run `oc_sessions_reload`. |
| Two URLs write to one transcript | Two runtime keys share a generation | Decide ownership and repoint one key. Never leave both writers attached. |
| Search finds chats but sidebar does not | The chat may be intentionally hidden, or the derived search and bounded catalogue view differ | Open the result and check for **Unhide** first. Only inspect catalogue filtering and recency after ruling out an intentional hide; do not touch transcripts. |
| Trash restore misses a child | Incomplete group restore or parent-link verification | Stop and use `oc_sessions_restore_from_trash` on the group; do not clear markers manually. |
| Permanent delete reports a missing transcript | Could be already absent or a failed probe | Accept only `already_absent` with every verification true. Treat `unverified` as failure. |
| Permanent delete reports a generation or parent mismatch | The Trash proof is stale or its old hierarchy is broken | Preserve the current generation. With explicit operator approval, use `force_permanent` to purge only the immutable Trash generations. |

## Guardrails

- Never hand-edit `sessions.db`, `1p.db`, the legacy catalogue copies or transcript files during active writes.
- Never remove Trash markers before every captured generation and child has been verified.
- Never let an older Trash snapshot overwrite or delete a newer live generation.
- Rename a recovery stub or archive aside instead of deleting it until the restored chat is verified.
- Do not merge JSONLs manually. Their `parentId` chain is semantic state, not display order.
- `messageCount` is derived metadata. Verify the rendered transcript and actual JSONL rather than repairing counts first.
- Run bulk recovery sequentially. Bounded lifecycle events prevent websocket and indexing floods.

When the operator teaches a recovery rule that should apply everywhere, update this skill and record the incident in memory so the next repair starts with the learned constraint.
