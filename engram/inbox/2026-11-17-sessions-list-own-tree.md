---
date: 2026-11-17
kind: decision
tags: [sessions_list, oc_sessions_list, arc, session-tree, visibility, compact-output, sessions.list, keys-filter, context]
topic: oc_sessions_list lists the caller's own tree by default, the instance with scope instance, one line a session
---

# sessions_list: own tree by default (2026-11-17, task `sessions-list-shows-a-managers-own-tree`)

Arc protocol test 2 (2026-11-16): a management chat checking that nothing of its own was left running called `oc_sessions_list`, got 15 of the host's 23 sessions (other agents' among them) and paid about 17,000 tokens. A manager has no use for sessions outside its tree.

- **Default scope `tree`.** The sessions below the caller at every depth, read through `readOwnSessionTree` (agents/tools/sessions-list-scope.ts), which is `listSessionsProvenBelow` (sessions/session-subtree.ts) at `MAX_SUBTREE_DEPTH`, capped at 500. The catalogue lists the branch and the stored links prove each row below, through `leadKeyOf`, so a move (the `reportsTo` lane) is followed without change here. The visibility guard then runs over the tree before anything is listed, and the gateway's `sessions.list` takes the guarded keys (`keys`, a new filter) so filters, total and cursor behave as in the instance listing.
- **`scope: "instance"`** is the old listing, unchanged. Refused (`status: "forbidden"`) when the effective visibility is `tree` or `self` (a sandboxed agent clamped to its tree, or `tools.sessions.visibility`); allowed for `all` and `agent`. Below a top chat a session keeps the instance view too: no new gate by position, only the old visibility.
- **Compact by default.** One line a session drawn by `sessionLine` from the tree tool (subagents-tree-view.ts, now exported with a generic `depthFirst`), plus `· updated <UTC minute>`, under a header `Your tree: N sessions below you, M running.` counted over the whole visible tree, not one page. `full: true`, or any `messageLimit`, returns the old JSON rows (`sessions-list-row.ts`). In the test 2 shape (two divisions, six sessions) the default answer was measured against the instance's full rows in `sessions-list-scope.test.ts`.
- **Nothing widens.** Same guard, a2a policy, public-chat fencing and sandbox `spawnedBy` restriction in both scopes. A row's parent is named only when it is the caller or a visible tree row, so a visible helper under another agent's hidden one does not name it (review finding).
- **Gotcha for the move lane.** With visibility `tree`, the guard's `listSpawnedSessionKeys` (sessions-resolution.ts) asks `sessions.list` for `spawnedBy` = the caller, and the combined listing's `spawnedBy` filter (sessions-db.ts `combinedListWhere`, `canonicalSpawnedBySql`) reads the raw `spawnedBy`, not `reportsTo`. A session moved under a sandboxed or tree-visibility manager stays invisible to it until that filter reads the lead.
- **Left for the next release note:** agents should pass `scope: "instance"` to find a chat elsewhere; the 4.0.33 note's "find them with `oc_sessions_list`" is covered by the tree result's hint line.
