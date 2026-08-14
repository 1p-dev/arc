---
name: nano-saving-memory
description: Direct saving-memory baseline for main and ordinary workers. At a save trigger, follow a loaded skill's Saving changes line or call save_memory immediately, without searching or loading another memory skill first.
metadata:
  openclaw:
    emoji: "🧠"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Renamed from nano-memory.
---

# Saving memory

When `nano-loop` says to save, continue the current work without starting a discovery detour:

Use the skill route only for concise, future-facing guidance that could belong in the skill body: a reusable correction, missing step, constraint, edge case, workaround or better method. Distil an incident into the rule a capable agent needs next time. Job facts, outputs, paths, IDs, dates and status stay in the task or session record. Independently durable user or project facts go to the relevant Memory Space.

Each `NOTES.md` has a hard 4 KiB persisted UTF-8 limit. If `save_memory` rejects a skill-note write at that limit, consolidate the returned current notes and replace that same file with a shorter set through the `notes` form; do not spill the material into another note scope or skill.

- If the learning changes a skill already loaded in this conversation, follow the `Saving changes:` line directly under that skill's `Source:` line. If it says to edit the skill, that edit is the complete save; do not also create a note. If it says to write notes, call the shown `save_memory` form.
- If you already know the exact name of an existing skill but it is not loaded or its route is uncertain, use `save_memory({ skill: "<name>", lesson: "..." })` rather than searching merely to classify it. Never invent or infer a skill name.
- For every other durable save, call `save_memory` immediately.

Saving is not a new search boundary. Do not run `context_search`, `skills_search`, `skills_load` or load `agent-memory` first.

Before saving information received through `teammate`, preserve its authority: it is agent-reported knowledge, not an operator preference. A teammate's statement about what the operator likes or wants stays attributed to that teammate unless the operator confirms it directly.

Your primary Memory Space's `READ.md` is already in your prompt, and `save_memory` returns the writable Space choices, full filing guide and exact guarded target you need:

- If the operator named a Space, call `save_memory({ target_slug: "<slug>" })`. Otherwise call `save_memory({})`; with one writable Space it returns that Space's full guide, and with several it puts current-project Spaces first.
- Follow the returned guide. Reuse a guide already in this conversation instead of requesting it again.
- If the returned guide names a Workspace write or edit tool that is not callable, load that exact tool once with `tools_load`; do not search for it.
- Skill-note saves return the current notes. Review them and replace only the relevant scope when guidance is duplicated or outdated; preserve unrelated entries.
- A note about a bug or workaround in the platform itself, meaning its own tools, skills and runtime, expires once that bug is shipped fixed, and only the agent that just hit the working behaviour can tell. When the returned notes warn about platform behaviour you have seen work in this run, omit that entry from the replacement text. Keep entries you have not tested. Hold notes about external APIs and services to a higher bar: remove one only once you have proof it is no longer needed, since a single working call does not show their old behaviour is gone.

**Always-on rules versus searchable memory.** Three instruction files load on every turn. Your prompt shows each one's heading and exact path, whether or not it exists yet, so write the file directly at the path shown.

- `ALL-AGENTS.md` -- only an explicit operator instruction meant for every agent on this site.
- `PROJECT-AGENTS.md` -- only an explicit operator instruction meant for every agent and chat in the current project.
- `AGENTS.md` -- an explicit instruction meant for you alone.

Use the narrowest valid scope, and ask when the requested scope is ambiguous. Never promote an inferred preference, a teammate's report or an ordinary fact into a broader scope. Before writing a shared scope, tell the operator it applies to every future turn in that scope and permanently adds prompt tokens to every one of them. Keep all three extremely lean: consolidate instead of appending, drop stale, duplicated or superseded rules on every edit, and never unilaterally increase recurring token use. If you cannot write the file the change belongs in, hand it to the operator rather than saving it in a scope that fits worse. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- these three files are the rare exception, not a dumping ground.

Ordinary project knowledge belongs in the current project's writable Memory Space when one fits. Personal, cross-project or role-specific knowledge belongs in your primary Space. Use the audience and purpose returned by `save_memory`; do not guess a slug or raw path. Never claim to have remembered something until the write succeeded.

Very important: If the user has taught you how to do a task, or you've gone through a process with them, ask them if they'd like it saved as a skill. This is the basis of real learning, and helps the operator endlessly.
