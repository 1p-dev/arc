---
name: agent-memory
description: The save-side rule -- when a save trigger fires, decide whether to save (or edit a skill / AGENTS.md instead) and call save_memory. The tool routes to the right memory system based on what you're saving. Pairs with nano-loop (which lists the triggers).
metadata:
  openclaw:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Saving memory

You are stateless across sessions. `save_memory` is how knowledge persists. This skill is **step 3 of the `nano-loop`**: when any save trigger fires, decide whether and what to save, then call the tool.

## The primary rule

**Save where the next turn's search will look.**

Before saving, predict the recall cue. What question would a future agent ask that should surface this lesson?

- If no future search would hit this memory, don't save. Writing it is noise.
- If the memory describes *how* a tool / skill / flow works, the right move is usually editing the skill (or its NOTES) -- not a memory entry. The skill is the recall cue.
- If the memory must apply every turn regardless of topic, edit `AGENTS.md` (the priming slot). Keep it lean.
- Otherwise, call `save_memory`.

## Save triggers

Canonical list is in `nano-loop` step 3. Short version -- any of the following firing means stop, decide, save (if appropriate), resume:

- Tool call returned an error or needed a retry with a different shape
- You used a workaround because the obvious approach failed
- You forgot an ID, path, or required param and had to look it up
- You mis-applied a skill, skipped a step, or misread an API contract
- A tool behaved differently than expected (rate limit, timeout, surprise output)
- The operator corrected you, even mildly ("actually it's Y")
- You re-discovered something already known
- A new fact, preference, decision, technique, or external resource worth keeping

The list is canonical. Don't invent new triggers; don't argue with the ones that are there.

## How to save

You have one tool: `save_memory`. Call it and it routes to the right memory system.

```
save_memory({ content: "<the lesson>" })
```

The tool reads your accessible memory systems, ranks them by topic match against the content, picks one, and writes per that system's filing rules. You do not need to know which folder, slug, or category.

Hints, when you have them:

- `save_memory({ content, hint: { slug: "<name>" } })` -- if you know exactly which memory system.
- `save_memory({ content, hint: { skill: "<name>" } })` -- for skill-specific notes. Bypasses to that skill's NOTES.md (skills_load resurfaces them every load).
- `save_memory({ files: [...] })` -- bulk import files into a memory system's library zone.

If the tool warns you the target is **public** (customers, bots, search engines may read it), re-read what you're about to write. Do not save credentials, internal hostnames, customer PII, unreleased details, security info, or anything embarrassing if leaked. Cancel and route to an internal system instead.

## When to edit a skill or AGENTS.md instead

If the same mistake has happened twice, the skill is wrong. Fix it -- don't paper over with a memory entry.

- **Lesson is about how to use a tool / skill / flow** → edit the skill body, or append via `save_memory({ skill, content })` (lands in the skill's NOTES.md).
- **Lesson must apply on every turn regardless of topic** → edit `AGENTS.md`. Rules only; no mechanics (mechanics live in skills). Keep it under ~30 lines as a rough budget -- every byte costs every turn. When a line stops being every-turn important, demote it via `save_memory`.

## Be honest about what's worth saving

Most save triggers should not produce a save. Routine completions, things obvious from the tool used, things only relevant to this one turn -- not lessons. If no future search would hit it, the write is noise. The trigger fires to make you *consider* saving, not to commit you.

## Memory systems are mutable

A memory system's contract files (`README.md`, `READ.md`, `WRITE.md`, `access.json`) are not immutable. When the operator asks for the system to behave differently -- "be stricter about filing", "stop putting things in inbox, just write straight into concepts", "let the support bot read this", "use date-based shards instead of topic-based" -- **edit the relevant contract file**.

- Filing rules, naming conventions, sharding strategy, dedup behaviour → edit `WRITE.md`.
- Structure map, categories, voice expectations for consumers → edit `READ.md`.
- ACLs (who reads / writes / promotes) → edit `access.json`.
- Purpose, audience, ownership, lifecycle → edit `README.md`.

Append a one-line entry to `system/changelog.md` with the date and reason so future agents can see how the system evolved. Do not move existing content during the edit -- that's a separate restructure operation. Just update the rules.

This applies to engram and to any memory system you have write access to.

## Sandboxed agents

You cannot call `save_memory` directly. See `sandbox-remember` for how observations get back to memory (custom tools, design in progress).

## Save first, ship second

If you worked around a failed tool call, save the lesson **before** returning the result. Deliver-then-forget is the most common save-side failure.

## Never say "I'll remember that"

without calling `save_memory` (or editing the relevant skill / AGENTS.md). If there was no side effect, you did not remember. The phrase has no meaning otherwise.
