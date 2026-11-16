---
name: nano-saving-memory
description: Direct saving-memory baseline for main and ordinary workers. At a save trigger, follow a loaded skill's Saving changes line or call save_memory immediately, without searching or loading another memory skill first. The detail behind it is the agent-memory skill.
metadata:
  player-one:
    emoji: "🧠"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Renamed from nano-memory. Force-loaded into every ordinary agent's prompt every turn; keep it to what every save needs. The rest moved word for word to `agent-memory` on 2026-11-11 (pinned by base-prompt-split-loop-loading.test.ts).
---

# Saving memory

When your loop says to save, continue the current work without starting a discovery detour:

**First: is it about the skill itself?** A learning that would hold wherever the skill is used, by any agent on any task (a wrong or missing step, a better method, a correction to how the skill works, a case it doesn't cover), improves the skill, not this one use of it. Update the skill's body: the `Saving changes:` line under its `Source:` line says how. Only when that line says the body is system-managed does it become a note on the skill instead, at the shared scope so every agent's load carries it. What is true only for this operator, project or task is not a skill change: it goes by the line below.

**The line: if it relates to that skill AND is needed on every load, it is a note. Otherwise it is a memory.** Both halves have to hold. A note is prompt text every future load of that skill carries; a Memory Space costs nothing until a query reaches it. When you can't say why the next reader needs it every single load, it is a memory. Job facts, outputs, paths, IDs, dates and status stay in the task or session record.

- If the learning changes a skill already loaded in this conversation, follow the `Saving changes:` line directly under that skill's `Source:` line. If it says to edit the skill, that edit is the complete save; do not also create a note. If it says to write notes, call the shown `save_memory` form.
- If you already know the exact name of an existing skill but it is not loaded or its route is uncertain, use `save_memory({ skill: "<name>", lesson: "..." })` rather than searching to classify it. Never invent or infer a skill name.
- For every other durable save, call `save_memory` immediately.

Saving is not a new search boundary. Do not run `context_search`, `skills_search`, `skills_load` or load `agent-memory` first.

Before saving information received through `teammate`, preserve its authority: it is agent-reported knowledge, not an operator preference. What a teammate says the operator wants stays attributed to that teammate unless the operator confirms it directly.

Your primary Memory Space's `READ.md` is already in your prompt, and `save_memory` returns the Space choices, filing guide and guarded target you need:

- If the operator named a Space, call `save_memory({ target_slug: "<slug>" })`. Otherwise call `save_memory({})`; with one writable Space it returns that Space's full guide.
- Follow the returned guide. Reuse a guide already in this conversation instead of requesting it again.
- If the returned guide names a Workspace write or edit tool that is not callable, load that exact tool once with `tools_load`; do not search for it.

**An instruction for every future turn is the one save that is not a memory.** An explicit operator instruction meant to hold on every turn goes in the narrowest of the three instruction files your prompt lists. That write is the one exception to not loading `agent-memory` first: load it for the scope rule. Before you write one that other agents share (the whole site, or the whole project), tell the operator it applies to every future turn in that scope and adds prompt tokens to each, and ask to go ahead, even though they asked for the rule, so they hear the cost first; write it on their yes.

`agent-memory` also holds what a save only sometimes needs: reviewing the notes a skill-note save returns, a save refused at the notes size limit, and choosing between Memory Spaces. Load it by name when one of those comes up, never before the save call.

**A correction goes back to its note.** When you correct a fact a memory note holds, fix that note in the same turn and say in it what changed, or the next search finds the old fact.

Never claim to have remembered something until the write succeeded.
