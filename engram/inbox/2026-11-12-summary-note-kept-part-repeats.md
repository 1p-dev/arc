# After a compaction, two statements say it ran once, and both are needed

2026-11-12. Pi shows every compaction summary as "the conversation history before this point", but the summary the cache-reusing call makes covers everything up to its cut. When the minimum kept part starts before the cut, the messages just after the summary repeat its end word for word, and the agent's own request to compact follows them. On the dev host (rolls 13 to 15), the first reply after such a compaction often told the operator it had loaded a skill again and made a second compaction, though each transcript held one of each.

What was not obvious:

- The summary was not at fault: it said the compaction was done, as the instruction asks. The reader saw that, then the repeated steps and the compact call after it, and counted them twice.
- Two statements fix it, and neither is enough alone. The safeguard ends a summary made in advance with a fixed note from the runtime (`withPrecomputedSummaryNote` in `compaction-safeguard.ts`, 48c3518387): the messages just after it repeat its latest part, and a request to compact straight after them is the one this compaction answered. The completed compaction notice in `compaction-status.ts`, which comes last before the model's reply, says the conversation was compacted once, there (9afb27c279). First replies naming one compaction cleanly, on the dev host: the note alone 4 of 9 (roll 15), both 9 of 9 (roll 16), the notice alone 3 of 9 (roll 18, after the note was removed in b2f676610c as a simplification). So the note was put back.
- The summariser cannot know where the kept part will start, so the note is added in code, not asked of it. A note a model copies from an earlier summary is removed before the new one is added.
- The summarising call can still make a stray tool call. Its refusal (`CACHE_CALL_TOOL_REFUSAL`) says it is not part of the conversation; before that, one summary wrote it up as the runtime refusing the agent's compact call.
