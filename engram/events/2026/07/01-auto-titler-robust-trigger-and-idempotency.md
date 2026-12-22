# Auto-titler: aggregate all reply text, and make "already titled" server-side

## Two bugs that stopped tool-heavy chats getting an auto-title
A new Agent Forge chat ("i'd like to make a new agent" → `agent_forge`) never got
an LLM title even though it had 433 words and `titleSetByUser = 0` (so provenance
was NOT the blocker). Two fragile client-side gates in `useAutoTitle` were at
fault:

1. **First-assistant pairing.** `collectExchanges` paired each user turn with the
   *single next assistant message*. In a tool-heavy turn that next message is
   often a text-less **tool call**, so `lastReplied` was empty → "agent hasn't
   replied" → it waited forever. The word count was undercounted for the same
   reason.
2. **`firstSeenCount` resume guard.** It recorded the user-message count at first
   observation and skipped anything > 1 as a "resume". But it was set from a
   *delayed* post-run `fetchHistory` (microtask + round-trip), so in a fast
   multi-turn / `[[oc:tools-loaded]]`-continuation flow the first observation
   already showed ≥2 user turns → a brand-new session was misclassified as a
   resume and permanently skipped.

## Fix
- **Aggregate all real text.** `gatherConversation` walks from the first real
  user message and sums ALL real user + assistant text (tool-only turns have no
  text, so they drop out naturally). Gate on "has any real assistant reply" and
  total word count, not on the message immediately after each user turn.
- **Server-side idempotency replaces the in-memory heuristic.** New
  `session_index.titleSetByAuto` flag, set by the `"auto"` write, which now lands
  only when `titleSetByUser = 0 AND titleSetByAuto = 0`. The hook's pre-check
  (`alreadyTitled`) skips when either flag is set. `firstSeenCount` is deleted.
  Auto-titling is now idempotent across reloads, tabs, and races without any
  client memory.
- **Three title sources.** `sessionIndexSetTitle(key, title, source)` is now
  `"user" | "auto" | "system"`, default **`"system"`** (writes display text, sets
  no flag). Placeholder seeds ("New Agent", "Edit: <flow>", fork copies) fall
  through to `"system"`, so they neither lock (the earlier "stuck on New Agent"
  bug) nor mark the session auto-titled (which would have blocked the real LLM
  title). Only `"auto"` sets `titleSetByAuto`; only `"user"` locks.

## Lessons
- **Don't infer "the agent replied" from the message right after the user.** Tool
  turns interleave text-less assistant messages; aggregate across the turn.
- **Prefer a durable server-side flag over per-instance UI memory** for
  "have we done X to this entity once". In-memory heuristics fed by async fetches
  are fragile under fast flows, reloads, and multiple tabs.

## Status
Shipped in 6360ae79 (plugin + UI) and **live-verified**: after deploy, a
tool-heavy agent-creation chat that had been stuck on its derived first-message
title received a proper LLM auto-title. The `titleSetByAuto` migration and the
`"system"`-default provenance guard are live.

Related: [title provenance default note](01-title-provenance-default-must-be-auto.md), auto-title-never-overwrites-user-title, and [session index](../../../concepts/projects/session-index.md).
