# A chat in the Trash leaves its parent's live tree

Roll 53 on dev-host (`.local/arc-build/test-dev-host-57.md`): a coding harness under an arc's main chat was moved to the Trash on its own. A fresh page still listed it under the arc in the sidebar, and the later move of the arc's tree to the Trash was refused with `items[] must name every chat in the linked tree … Add to items[]: <the trashed harness>` until the caller named it.

## Why

A move to the Trash removes no link. The store entry keeps `spawnedBy`, the catalogue row keeps `leadKey` and `rootKey`, and `session_index.deletedAt` is never set (a chat is hidden only by the `trash_index` row that captured its current generation). Player One has two linked-tree reads, and neither looked at the Trash:

- **The store tree**: `traverseSessionGroup` in `runtime/src/gateway/session-utils.ts` (`loadSessionGroup`, `loadSessionGroupCooperatively`). It serves `session_group.get` (the UI's floating tree and the UI's and `oc_sessions_delete`'s trash flows, which name every member in `trash.move` items) and the `trash.move` / `trash.purge` tree checks (`trash/chat-trash.ts`, `assertAuthoritativeTrashTree`).
- **The catalogue tree**: `runtime/src/chat-catalog/session-team.ts`. It serves `session_team.get` (the sidebar's team rows and the chat-input strip), `session_team.tree` (the tree modal) and the arc readers in `sessions/session-subtree.ts`.

## What changed (2026-11-15)

- The store walk leaves out a child whose current generation is in the Trash (`isChatGenerationTrashed`, `trash/store.ts`), with everything under it. The asked-for chat and the chain above it always stay, so a trashed chat still answers its own group. A chat that never had a generation counts as trashed when its record captured none, as the catalogue rule reads it. `loadSessionGroup(key, { includeTrashed: true })` (and `session_group.get {key, includeTrashed: true}`) keeps them. The checks that ask whether anything still exists under a chat ask for it: permanent deletion's linked-children check (`loadPermanentDeleteLinkedChildren`, `sessions.ts`), `trash.purge`'s linked-child check (`trash.ts`), the ghost-row proof (`session-index.ts` server method) and the UI's forced purge (`deleteMatchingLiveChildrenForForcedTrash`, `ui/src/lib/chat-trash.ts`). A review caught the last two: without them a trashed child outside the purged record would be left pointing at a deleted parent.
- The catalogue's live-row rule moved to `runtime/src/chat-catalog/live-row.ts` (`ACTIVE_SESSION_INDEX_WHERE`). `readSessionTeam` (helpers, counts, depth) and `readSessionTeamTree` use it, so the sidebar, the strip and the tree modal list live helpers only. A team's project move (`sessionIndexTeamKeys`) uses it too, as its comment already said ("Trashed rows stay where they are").
- The `trash.move` tree check takes a chat already in the Trash named in `items[]` without counting it, so callers that named it to get past the old refusal still work. Its existing Trash record is left as it is.
- Restore needs nothing: the links never went, so a restored child is back under a live parent in both trees.
- Test: `runtime/src/gateway/server-methods/trash.child-trashed-alone.test.ts` (real store, catalogue, Trash and handlers). Gotcha met writing it: a store entry seeded without `playerOneSessionVersion` gets an empty transcript from `ensureAppendableSession` (no header), and the Trash proof then answers `trash_chat_transcript_lineage_ambiguous`. Seed the version, as `agent.spawned-chat-trash.test.ts` does.

## Left as they were, on purpose

- **Halt, branch stop, arc team founding, label takeover** read `readSessionTeamBranchPages` (`listEverySessionBelow`), which still lists trashed chats. A halt must reach anything that could still run, and a raw `trash.move` does not abort the chat (the UI and `oc_sessions_delete` do).
- **The arc tree view, the journal's branch scope, `hasSessionBelow` and descendant targets** read `readSessionTeamBranch` (`listSessionsBelow`), which shares `rowsUnderSql` with the halt and still lists trashed chats. Filtering there would also drop a trashed worker's journal entries from a branch read. Open: should the tree view leave them out?

## Still open

- The Trash keeps its own tree by `trash_index.parentKey`. A child trashed alone keeps its parent's key there, so when the parent is trashed later, the Trash shows them as one tree, and restoring or purging the parent takes the child with it.
- A child restored while its parent is in the Trash is live but has no row in the sidebar: its team root is hidden.
- `trash.move {type, key: <child>, sessionId}` with no `items[]` is refused with `trash_chat_tree_parent_conflict`, because the root seed asserts no parent and the root is never given the tree's parent (`adoptAuthoritativeParents` skips it). The UI and `oc_sessions_delete` pass the parent, so only raw RPC callers meet it. Not verified live.
