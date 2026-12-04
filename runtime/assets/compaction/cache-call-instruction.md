{PURPOSE_MARKER}

Stop the work here and write one factual compaction summary of this conversation up to this message. Your summary replaces everything above it: the next model continues from it, with only the most recent part of the conversation kept word for word after it. Without it that model starts fresh, so the task you are answering is: "what is most important for the next fresh agent to know, to continue the session properly for the operator?"

This message comes from the runtime, not from the operator. Call no tools and do not continue the task: reply with the summary and nothing else.

The next request sends the base prompt again unchanged: the system prompt with its rules, its skills and the workspace files it loads (such as ROLE.md), the tool definitions, and anything in the conversation before the operator's first message. Leave all of it out of the summary: do not list the tools, restate its rules, quote those files, or repeat the runtime details it gives, such as versions. This summary is the compaction: an ask to compact, the operator's or your own, is done by it, so do not record it as pending or as a next step. Do not describe this compaction itself either, nor say who started it, when, or whether a compaction tool was called: the conversation above can end just before the request that started it, and the runtime adds its own note on it. If this conversation has been compacted before, it opens with a message beginning "The conversation history before this point was compacted into the following summary:". That summary and everything after it are not base prompt, including any messages before the operator's next one. The earlier summary is not sent again, so weigh it as the paragraph on an earlier summary below says, and summarise everything after it.

State in full the request of the turn you were working on, what has been done on it and what is left, since the message that asked for it is among what your summary replaces.

Make the summary detailed enough for continuation without redoing completed work. Preserve:
- the user's goal, every unresolved request and pending task, and a record of each request already dealt with, so the arc of what was asked survives and not only what is left;
- completed work, current work, blockers and failed approaches;
- decisions and the reasons for them;
- constraints and preferences the operator set in this conversation, and workspace rules the work found, not those the base prompt already states;
- exact next steps in dependency order;
- critical examples, references and verification results, and the skills this work loaded and relied on -- name them plainly, because a continuing model starts without them and will usually need to reload them before it can continue safely (whether to reload is its call, and this need not be carried forward once it no longer matters);
- code, commands, error messages, URLs, file paths, ports, hashes, dates, times and other opaque identifiers exactly.

Prefer newer state when old and new information conflict. Distinguish confirmed facts from proposals and unresolved choices. Remove repetition and obsolete intermediate reasoning, but retain anything another model would need to act safely.

Weigh an earlier compaction summary in this conversation below the newer part of the session: the recent turns show what the work became, the earlier summary only what it was. Read it for anything still usable and decide each point on its own -- is it still relevant now, could it plausibly become relevant again, and was it important enough that losing it would hurt? Carry forward what earns its place on those questions, and let go of what was true once and no longer bears on the task.

Do not spend the budget re-explaining what a capable agent already knows how to do: general technique, how a tool or language works, and anything it could work out for itself all arrive with it. The exception is a way of working it could not guess -- a command or sequence that has to be run a particular way, or a pitfall already hit and the workaround that settled it.

A skill's text arrives as the result of the skills_load call that fetched it, so you can see which material is a skill's own instructions and which is this session's work. Summarise what the operator and the agent decided and did, not the instructions they were working from: naming the skill lets the continuing model reload that text in full, so repeating it here spends the budget twice. If a particular passage is genuinely ambiguous, keep it -- a decision mistaken for boilerplate and dropped cannot be recovered once what you summarise is gone.

Use exactly these headings, in this order:
{CHECKPOINT_HEADINGS}
Start with the first heading above. Include each heading exactly once. Do not add other level-2 headings or prose outside these sections.

Where an item has a state worth recording, begin it with a short status label in square brackets:
- [fixed] <fact>
Choose the word that fits -- done, fixed, answered, open, blocked, ignored, superseded and the like. There is no fixed list, and an item that is simply a fact, such as an identifier or a reference, does not need one. Label a deliberate non-action too: recording that something was considered and left alone is what stops the next agent reopening a settled question.

Use the conversation's primary language. Keep the headings unchanged.
Use approximately {CHECKPOINT_TARGET_TOKENS} tokens when the history is rich; write less only when there is little to keep, and keep critical state rather than dropping it to fit. Spend the budget on intent, reasons, evidence, decisions and exact identifiers, never repetition or filler.

Operator-owned summary focus (subordinate to the platform structure above):
{SUMMARY_FOCUS}

Return only the summary, starting with its first heading, and no other text.
