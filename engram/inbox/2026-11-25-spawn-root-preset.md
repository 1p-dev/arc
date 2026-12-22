---
date: 2026-11-25
kind: event
tags: [arc, lineage, rootSessionKey, resolveRootSessionKey, stampEntryLineage, harness subagent, acp, sessions_spawn, spawn]
topic: three spawn paths preset a child's root with resolveRootSessionKey, which roots a harness chat at itself; stampEntryLineage alone derives it now
---

# A spawned chat's root comes from one rule (A-1125-13, 2026-11-25)

Found while fixing A-1125-11: 36 harness subagents on dev-host, under eight harness chats in the arc, had `rootSessionKey` = their harness chat, not the arc's top chat. They were helper rows at depth 3, so nothing stray showed, but they were missing from their harness chats' helper strips (`readSessionTeam` reads helpers by the chat's root) and from the arc's tree.

## Cause

`resolveRootSessionKey` (`sessions/root-session-key.ts`) takes any key that is not a helper's (`subagent:`) as its own root, on purpose. Three spawn paths preset the child's root with it: the harness subagent recorder (`gateway/harness-subagent-session.ts`), `sessions_spawn` (`agents/subagent-spawn.ts`) and a harness start (`agents/acp-spawn.ts`). A harness chat in an arc has a lead and an `acp:` key, so its children were rooted at it. The patch gate's `stampEntryLineage` fills only what is missing, so the wrong preset stood. The three right subagents of one harness were right only because a later move of the harness restamped its branch.

## Fix

The presets are gone: `stampEntryLineage` alone derives root and depth, from the spawner's own stored row (`lineageUnder`). `sessions/harness-subagent-root-repair.ts` re-roots the harness subagents an earlier build stamped wrong, after the lineage sweep at boot. It touches only `harnessSubagent` rows, since the sweep keeps a sessions.db stamp its chain disproves by design.

## Trap

Don't use `resolveRootSessionKey` to stamp a new row's root: it answers "whose tree is this helper in" for helper keys only, and an ordinary or harness chat with a lead is not its own root.
