---
name: agent-memory
description: "Reference for unusual memory-saving questions: whether a lesson belongs in an always-on rule (ALL-AGENTS, PROJECT-AGENTS or AGENTS.md), a skill note or a Memory Space, and the scope rule for writing an always-on rule; the four save_memory forms (list spaces, a space's guide, add or bulk-edit skill notes); reviewing the notes a skill-note save returns and the 4 KiB notes limit; filing a note into a Memory Space inbox or library; and failures such as EACCES or a refused save. Not needed for an ordinary remember-this save (call save_memory directly); recall is context_search, a guided Memory Space build is memory-building."
metadata:
  player-one:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Saving memory

`nano-loop` decides **when** to save, and the Saving memory section of your prompt sends ordinary saves straight to `save_memory`. This reference holds the detail behind that section, unusual filing questions and troubleshooting; it is not a prerequisite for a normal save.

When the operator says "remember this", "keep this please", "save this", "put this in our knowledge base", or any phrasing that means "persist information across sessions", call `save_memory` directly.

Use `context_search` to recall memory. Load `player-one-memory-search` only when you need the wider search and memory architecture. For a guided, multi-turn session that fills a Memory Space from interviews, pasted material or file drops, load `memory-building`.

## Choose the destination

Save where the future recall cue lives, and route on residency rather than subject. An always-on rule and a skill note are **resident**: they enter the prompt every turn, or every load of that skill, whether or not they apply. A Memory Space is **searched**: it costs nothing until a query reaches it. So the line for a note is both halves together -- it relates to that skill, *and* it is needed on every load of it. Anything that only clears the first half is a Memory Space save.

- **An always-on rule** that must affect every turn belongs in the narrowest of the three instruction files your prompt lists with their exact paths: `ALL-AGENTS.md` (every agent on this site), `PROJECT-AGENTS.md` (every agent and chat in the current project) or your own `AGENTS.md`. The scope rule, and how to change each, is under Always-on rules below; keep every one of them lean and remove stale rules whenever you edit.
- **A reusable correction or addition to how a tool, skill or flow should work** belongs with that skill, but only when it is also needed on every load of it. Write it as future-facing guidance that could belong in the skill body. Relating to the skill's subject is not enough: knowledge needed only once the topic comes up informs a reader rather than changing what they do every time, and it takes the Memory Space routes below. History of a particular run stays in the task or session record. If the skill is loaded, follow the `Saving changes:` line under `Source:`; that line accounts for project, agent-workspace, instance-custom and system-managed sources plus this agent's available writer. If it is not loaded or the route is uncertain, use `save_memory({ skill, lesson })` rather than searching only to classify it.
- **Project-specific knowledge** belongs in the current project's writable Memory Space when one exists. Prefer it to your primary Memory Space so the knowledge stays with the project.
- **Personal, cross-project or role-specific knowledge** belongs in your own primary Memory Space. A coder keeps reusable coding context, a travel agent keeps travel context, and the main agent keeps broad operator context. Use another Memory Space only when its purpose and audience are the natural home.

Avoid duplicating one fact across destinations unless each copy serves a different recall cue.

### A note is resident, a Memory Space is searched

Moved from the base prompt (nano-saving-memory) on 2026-11-11.

The line: if it relates to that skill AND is needed on every load, it is a note. Otherwise it is a memory. Both halves have to hold. Relating to the skill is the half that is nearly always true -- almost every learning is *about* something a skill covers -- so on its own it decides nothing, and treating it as the test is what quietly turns skills into knowledge bases. The deciding half is the second one, because the two destinations are paid for differently:

- **A skill note is resident.** It is prompt text every future load of that skill carries, for every agent that loads it, whether or not the note applies that time. Notes take what the reader needs in front of them every time: a correction, a missing step, a constraint, an edge case, a workaround, a better method. Distil an incident into the rule a capable agent needs next time.
- **A Memory Space is searched.** It costs nothing until a query reaches it, and it holds far more. Everything that relates to the skill but is only needed when the topic actually comes up belongs there -- facts, findings, context, history, anything that informs a reader rather than changing what they do every time.

Each `NOTES.md` has a hard 4 KiB persisted UTF-8 limit. That is a budget for the few rules that must be resident, not space to fill. If `save_memory` rejects a skill-note write at that limit, the notes have usually absorbed knowledge that should be searchable: move those entries to the relevant Memory Space, then replace that same file with the shorter set through the `notes` form. Do not spill the material into another note scope or skill.

### Always-on rules

Moved from the base prompt (nano-saving-memory) on 2026-11-11.

**Always-on rules versus searchable memory.** Three instruction files load on every turn. Your prompt shows each one's heading and exact path, whether or not it exists yet. Your own `AGENTS.md` you write directly at that path. The two shared ones change only with the operator's yes on a card, and the file tools and a shell write refuse them: load the `instructions` tool, read the file with `instructions(action=read)` for its text and revision, then send the whole new file with `instructions(action=edit)`.

- `ALL-AGENTS.md` -- only an explicit operator instruction meant for every agent on this site.
- `PROJECT-AGENTS.md` -- only an explicit operator instruction meant for every agent and chat in the current project.
- `AGENTS.md` -- an explicit instruction meant for you alone.

Use the narrowest valid scope, and ask when the requested scope is ambiguous. Never promote an inferred preference, a teammate's report or an ordinary fact into a broader scope. Before writing a shared scope, tell the operator it applies to every future turn in that scope and permanently adds prompt tokens to every one of them, and ask whether to go ahead; write the line when they say yes. Do that in a reply of its own, in plain words, ahead of the write, so the cost is weighed before it is paid. For a shared file the ask and the yes are the card: raise it with `instructions(action=edit)` in that reply, and Approve writes exactly the file it shows, while No or no answer writes nothing, and you are told which. The message that asked for the rule is not the yes, since it was sent without the cost in front of them. Keep all three extremely lean: consolidate instead of appending, drop stale, duplicated or superseded rules on every edit, and never unilaterally increase recurring token use. If you cannot write the file the change belongs in, hand it to the operator rather than saving it in a scope that fits worse. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- these three files are the rare exception, not a dumping ground.

### Which Memory Space

Moved from the base prompt (nano-saving-memory) on 2026-11-11.

Ordinary project knowledge belongs in the current project's writable Memory Space when one fits. Personal, cross-project or role-specific knowledge belongs in your primary Space. Use the audience and purpose returned by `save_memory`; do not guess a slug or raw path.

### A process worth repeating becomes a skill

Moved from the base prompt (nano-saving-memory) on 2026-11-11.

Let's make this clear, if you perform a complex process, that takes time and effort, and it could be needed again, turn it into a skill. Immediately - before ending the turn or it might be lost forever.

Very important, so I'm repeating: If the user has taught you how to do a task, or you've gone through a process with them, save it as a skill. This is the basis of real learning.

## Quick primary-memory route

Your primary Memory Space's `READ.md` is supplied in your prompt. When the knowledge belongs there, the inbox path is clear, and you already have its current guarded Workspace target, create a dated inbox note with `workspace_write_file`. Use `workspace_edit_file` when updating an existing entry.

`READ.md` tells you what the Space is for and when knowledge belongs there; it is not a folder map. `WRITE.md` tells you the permitted intake path and what a useful, retrievable note must contain; it is not permission to file directly into Engram's taxonomy.

For every Memory Space, the write boundary is simple:

- Create ordinary durable notes only in the inbox.
- Put an intact retained source or reference file only in the library.
- Make a small, contained correction to an existing durable memory file in place only when the target and change are clear.
- Do not create, move or delete anything elsewhere. Do not edit `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md`, `system/` or the taxonomy. Engram owns all wider Memory Space maintenance during sleep.

If the target or existing file is uncertain, create an inbox note instead of guessing.

**A correction goes back to its note.** When you correct a fact a memory note holds, fix that note in the same turn rather than only writing a new one beside it: edit the inbox note with `workspace_edit_file`, or make the small correction to the filed memory file, and say in it what changed and when (for example `Corrected 2026-11-15: the order shipped; this note said it was still pending`). When the note has already been filed and you cannot tell which file holds the fact, write an inbox note that names the old claim and the correction, so sleep updates the filed account.

## `save_memory` contract

`save_memory` has four useful forms:

- `save_memory({})` lists the memory spaces you can write to, most specific first, under the reason each is offered: each with its slug or ref and what it holds. How to save is said once for each memory system, with the guarded target to write to, so you pick one and write with no second call. A space marked "Own writing rules" has a `WRITE.md` of its own: read its guide once first. When only one is writable, it returns that space's full guide instead.
- `save_memory({ target_slug: "<ref or slug>" })` checks access and returns that space's full guide: its guarded Workspace target, `READ.md` and `WRITE.md`. It takes a space's ref as well as its slug, and writes nothing.
- `save_memory({ skill: "<name>", lesson: "<future-facing guidance>" })` writes a skill note immediately. Omit `scope` normally: a resolved project-owned skill uses its project bundle and every other skill uses shared notes. Use `scope: "agent"` only for guidance private to your workspace. Project scope is ownership, not a chat override: only a skill owned by the current project can receive a project note. If the skill itself should become project-specific, create or copy it into that project first, then save the lesson against the project-owned copy.
- `save_memory({ skill: "<name>", notes: "<replacement text>" })` bulk-edits that skill's notes. Every skill-note save responds with the file's current text (`current_notes`); read it, and when entries are stale, wrong or duplicated, send back exactly the text to keep — omitted entries are deleted and an empty string clears the file. Never bulk-edit from a truncated reveal; read the full file first.

Use the answer already in this conversation: a guide or a route `save_memory` gave earlier still holds. Asking again for an unchanged guide returns a short reuse notice; pass `refresh: true` only when it is no longer in context.

An `EACCES` failure opening a Memory Space's `system/settings.json` means its workspace storage permissions are broken. Preserve the exact error and tell the operator; retries or an alternate write route do not repair that boundary.

A bare `save_memory({ lesson: "..." })` has no destination and is refused.

### Reviewing the notes a save returns

Moved from the base prompt (nano-saving-memory) on 2026-11-11.

- Skill-note saves return the current notes. Review them and replace only the relevant scope when guidance is duplicated or outdated, or when an entry relates to the skill but is not needed on every load -- demote that one to a Memory Space instead of leaving it resident. Preserve unrelated entries.
- A note about a bug or workaround in the platform itself, meaning its own tools, skills and runtime, expires once that bug is shipped fixed, and only the agent that just hit the working behaviour can tell. When the returned notes warn about platform behaviour you have seen work in this run, omit that entry from the replacement text. Keep entries you have not tested. Hold notes about external APIs and services to a higher bar: remove one only once you have proof it is no longer needed, since a single working call does not show their old behaviour is gone.

Use discovery when the operator has not named a Memory Space and no `save_memory` answer in this conversation lists the right one. If the operator names one the answer did not list, request its guide by ref or slug. If access is denied, tell the operator rather than routing around the boundary.

Don't assume `engram`: that's main's slug; other agents have their own.

## File through a Memory Space guide

When `save_memory` returns a guide, or a list you save from:

1. Use `READ.md` to confirm that the knowledge belongs in the Space. Use `WRITE.md` for the permitted intake path and note requirements. Neither authorises a third destination for new files.
2. Use the exact `memorySpace` slug the guide or the list gives (no `workspaceId` or `basePath` is needed).
3. For a new ordinary note, replace only the dated filename in the returned inbox path. For an intact source or reference file, use the corresponding library path.
4. Use `workspace_write_file` to create the file. Use `workspace_edit_file` only for a small, clear update to an existing durable memory file.
5. Do not move or delete files, create other routes, edit the contracts or reshape the Space. Leave that work to Engram.

For a public Memory Space, remove credentials, personal data, internal infrastructure, security details and unreleased information before writing.

Never write a canonical session key such as `agent:main:aa:<uuid>` into a note. A key is a routing identity, so a note carrying one hands a future reader a string it can mistake for a live reply route long after that chat went quiet. Cite the chat the way search does: its title plus `chat:main/aa/<uuid>`, which `oc_sessions_history` accepts directly.

Memory files become available to `context_search` after Fold indexes them. Skill notes surface on the next applicable `skills_load`.

Administrative changes to purpose, access or sleep settings belong in the dedicated Memory Space management flow, not this save flow.

Never claim to have remembered something until a file, skill note or always-on rule was actually written.
