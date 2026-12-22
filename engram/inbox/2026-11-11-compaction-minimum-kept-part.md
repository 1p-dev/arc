# A compaction always keeps some of the old conversation word for word

2026-11-11, commit 9f6857c80e. Operator's rule: after any compaction the context is the base prompt, the summary, then about `agents.defaults.compaction.keepRecentTokens` (default 5,000) of the old conversation word for word holding at least one agent reply, then anything else. A kept part already that large is left alone.

What was not obvious:

- The rule lives in the safeguard's `session_before_compact` (`withMinimumKeptPart`), not in compact.ts. Only there is every cut seen: Player One's policy cut, the cache-call checkpoint and Pi's own `findCutPoint` cut, which rounds towards keeping less and can keep just a user message.
- A first version moved the cut in compact.ts and widened Pi's `keepRecentTokens` override to match. When that override covered the whole generation, Pi's `prepareCompaction` found nothing to compact and the pause path failed with "could not resume the paused tool loop".
- Claude's replies in a tool loop with thinking carry no text, so "holds a reply" must count a tool call. Counting text alone made the walk back go as far as the limits allowed.
- Status and system entries are `role: "user"` messages. They must not start the kept part, and an operator message between a tool call and its result must not either, or the result is orphaned.
- An earlier compaction's summary and failed replies must not count towards the size.
- Without limits the walk can pull in a large tool result or leave the compaction little to do. A move adds at most the minimum again, except that while the kept part is under the minimum the one step that crosses it may be up to four times the minimum (6f76bf4243): with the plain limit, a self-compact after three large skill reads on dev-host kept 166 tokens. A move also takes at most half of what the cut summarises, and leaves the generation's first real message to be summarised. On small windows the minimum is capped at a quarter of the room after the base prompt.
- Outside safeguard mode, `settingsManager.reload()` drops `applyOverrides`, so the configured value cannot be read there. The safeguard is not installed there either, so the rule does not apply.
- A cut Pi made inside a turn stays a split turn while the moved start is inside that turn (`moveCompactionCut`), or the split-turn instructions are lost.

Known gaps: the details name the range the summary replaces, not the larger range a summary made in advance covers; file lists are not recomputed after a move; image-only user messages and steering stored as custom messages are not counted.
