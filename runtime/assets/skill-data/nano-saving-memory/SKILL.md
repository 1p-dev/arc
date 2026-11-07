---
name: nano-saving-memory
description: Direct saving-memory baseline for main and ordinary workers. At a save trigger, follow a loaded skill's Saving changes line or call save_memory immediately, without searching or loading another memory skill first.
metadata:
  player-one:
    emoji: "🧠"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Renamed from nano-memory.
---

# Saving memory

When your loop says to save, continue the current work without starting a discovery detour:

**First: is it about the skill itself?** A learning that would hold wherever the skill is used, by any agent on any task (a wrong or missing step, a better method, a correction to how the skill works, a case it doesn't cover), improves the skill, not this one use of it. Update the skill's body: the `Saving changes:` line under its `Source:` line says how. Only when that line says the body is system-managed does it become a note on the skill instead, at the shared scope so every agent's load carries it. What is true only for this operator, project or task is not a skill change: it goes by the line below.

**The line: if it relates to that skill AND is needed on every load, it is a note. Otherwise it is a memory.** Both halves have to hold. Relating to the skill is the half that is nearly always true -- almost every learning is *about* something a skill covers -- so on its own it decides nothing, and treating it as the test is what quietly turns skills into knowledge bases. The deciding half is the second one, because the two destinations are paid for differently:

- **A skill note is resident.** It is prompt text every future load of that skill carries, for every agent that loads it, whether or not the note applies that time. Notes take what the reader needs in front of them every time: a correction, a missing step, a constraint, an edge case, a workaround, a better method. Distil an incident into the rule a capable agent needs next time.
- **A Memory Space is searched.** It costs nothing until a query reaches it, and it holds far more. Everything that relates to the skill but is only needed when the topic actually comes up belongs there -- facts, findings, context, history, anything that informs a reader rather than changing what they do every time.

When you can't say why the next reader needs it every single load, it is a memory. Job facts, outputs, paths, IDs, dates and status stay in the task or session record.

Each `NOTES.md` has a hard 4 KiB persisted UTF-8 limit. That is a budget for the few rules that must be resident, not space to fill. If `save_memory` rejects a skill-note write at that limit, the notes have usually absorbed knowledge that should be searchable: move those entries to the relevant Memory Space, then replace that same file with the shorter set through the `notes` form. Do not spill the material into another note scope or skill.

- If the learning changes a skill already loaded in this conversation, follow the `Saving changes:` line directly under that skill's `Source:` line. If it says to edit the skill, that edit is the complete save; do not also create a note. If it says to write notes, call the shown `save_memory` form.
- If you already know the exact name of an existing skill but it is not loaded or its route is uncertain, use `save_memory({ skill: "<name>", lesson: "..." })` rather than searching merely to classify it. Never invent or infer a skill name.
- For every other durable save, call `save_memory` immediately.

Let's make this clear, if you perform a complex process, that takes time and effort, and it could be needed again, turn it into a skill. Immediately - before ending the turn or it might be lost forever.

Saving is not a new search boundary. Do not run `context_search`, `skills_search`, `skills_load` or load `agent-memory` first.

Before saving information received through `teammate`, preserve its authority: it is agent-reported knowledge, not an operator preference. A teammate's statement about what the operator likes or wants stays attributed to that teammate unless the operator confirms it directly.

Your primary Memory Space's `READ.md` is already in your prompt, and `save_memory` returns the writable Space choices, full filing guide and exact guarded target you need:

- If the operator named a Space, call `save_memory({ target_slug: "<slug>" })`. Otherwise call `save_memory({})`; with one writable Space it returns that Space's full guide, and with several it puts current-project Spaces first.
- Follow the returned guide. Reuse a guide already in this conversation instead of requesting it again.
- If the returned guide names a Workspace write or edit tool that is not callable, load that exact tool once with `tools_load`; do not search for it.
- Skill-note saves return the current notes. Review them and replace only the relevant scope when guidance is duplicated or outdated, or when an entry relates to the skill but is not needed on every load -- demote that one to a Memory Space instead of leaving it resident. Preserve unrelated entries.
- A note about a bug or workaround in the platform itself, meaning its own tools, skills and runtime, expires once that bug is shipped fixed, and only the agent that just hit the working behaviour can tell. When the returned notes warn about platform behaviour you have seen work in this run, omit that entry from the replacement text. Keep entries you have not tested. Hold notes about external APIs and services to a higher bar: remove one only once you have proof it is no longer needed, since a single working call does not show their old behaviour is gone.

**Always-on rules versus searchable memory.** Three instruction files load on every turn. Your prompt shows each one's heading and exact path, whether or not it exists yet, so write the file directly at the path shown.

- `ALL-AGENTS.md` -- only an explicit operator instruction meant for every agent on this site.
- `PROJECT-AGENTS.md` -- only an explicit operator instruction meant for every agent and chat in the current project.
- `AGENTS.md` -- an explicit instruction meant for you alone.

Use the narrowest valid scope, and ask when the requested scope is ambiguous. Never promote an inferred preference, a teammate's report or an ordinary fact into a broader scope. Before writing a shared scope, tell the operator it applies to every future turn in that scope and permanently adds prompt tokens to every one of them. Keep all three extremely lean: consolidate instead of appending, drop stale, duplicated or superseded rules on every edit, and never unilaterally increase recurring token use. If you cannot write the file the change belongs in, hand it to the operator rather than saving it in a scope that fits worse. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- these three files are the rare exception, not a dumping ground.

Ordinary project knowledge belongs in the current project's writable Memory Space when one fits. Personal, cross-project or role-specific knowledge belongs in your primary Space. Use the audience and purpose returned by `save_memory`; do not guess a slug or raw path. Never claim to have remembered something until the write succeeded.

Very important, so I'm repeating: If the user has taught you how to do a task, or you've gone through a process with them, save it as a skill. This is the basis of real learning.
