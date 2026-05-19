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

## Hard rule

When the operator says "remember this", "keep this please", "save this", "put this in our knowledge base", or any phrasing that means "persist information across sessions" or whenever you need to remember something — **never start by using `write` / `workspace_write_file` / `exec` to drop the content into a folder you guessed at.** Always go through `save_memory` first. The tool checks access, applies the target memory system's filing rules, and writes to the right inbox path if needed. There are many rules to memory, you may inadvertantly break one. Use 'save_memory' first.

If `save_memory` returns an `access_denied` error, **tell the operator** so they can grant access via the Memories UI. Do not try to route around it.

For **bulk capture sessions** — the operator wants to sit down and fill a memory system across many turns (paste, file drops, quizzed answers) — load `memory-building` instead. This skill (`agent-memory`) is the per-save rule on interrupt-driven triggers; `memory-building` runs a guided multi-turn loop.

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

**`save_memory` is the ONLY way to write into memory.** Never use `write`, `workspace_write_file`, `exec` (`cat > file`, `cp`, etc.), or any other file-IO tool to put content into a memory system. They will write to a wrong path under your own workspace; the memory system won't see the entry; the operator will be unhappy. This is a hard rule with no exceptions.

The tool has **three routes**. Pick based on what you have:

### Route 1 — memory-system inbox (most cases)

When you have content to capture that belongs in a memory system (an operator-provided document, a learning to remember, an observation to file):

```
save_memory({ content: "<full body>", target_slug: "<system-slug>" })
# or for a one-liner:
save_memory({ lesson: "<one sentence>", target_slug: "<system-slug>" })
```

The tool:
1. Looks up the memory system.
2. Checks your write access (`access.json` `w` flag for your agent id, falls back to `*`).
3. If denied: returns a structured `access_denied` error with the relevant `access.json` row. Tell the operator; don't try to bypass.
4. If the system is `public`: returns a `public_warning` on first call. Re-read your content for credentials, PII, internal hostnames, unreleased details, security info. If safe, call again with `acknowledge_public: true`.
5. Writes to `<root>/inbox/<YYYY-MM-DD>-<title-slug>.md`. The response is a **guide payload** — full `write_md`, `read_md`, `categories`, `audience`, `access`, plus `system_root`, `workspace_path`, `inbox_path`, `file_path`. You don't need to consult anything else after a successful save.

### When a save surfaces an issue, edit WRITE.md

The response includes the full body of `WRITE.md`. Read it. If the content you just saved doesn't fit any existing category cleanly, falls between two rules, or surfaces a case the rules don't cover — **edit `WRITE.md` to capture the clarification** so future saves route better. The path is in the response (`system_root/WRITE.md`).

This is normal mutation, not a violation: memory systems are designed to evolve. The save still happened (engram will consolidate it on the next sleep pass per whatever rules are current); your edit improves future routing.

Examples of what to add to WRITE.md when needed:

- A new category folder under `concepts/` if the entry didn't fit any existing one.
- A sharpened tiebreaker rule for ambiguous content ("when an entry is both a workflow AND a tool quirk, prefer `tools/` — the workflow tag is implicit").
- A voice or formatting note if the response's `read_md` suggested a tone the saved content didn't match.

Do NOT edit WRITE.md to suit one weird save if it would worsen the routing of common saves — the rule lives across many writes.

### Route 2 — don't know which memory system

Call `save_memory` with just `content` (or `lesson`) and no `target_slug` or `skill`. The tool returns the list of memory systems you have write access to, each with its `slug`, `purpose`, `audience`, and `categories`. Pick the one that fits and call again with `target_slug` set.

```
save_memory({ content: "<full body>" })
# returns: { mode: "pick_target", accessible_systems: [...], message: "..." }
```

If there's exactly one writable system, the tool tells you that one and recommends auto-routing — still confirm by passing `target_slug` on the second call.

### Route 3 — plan-only (inspect the rules first)

If you want to see a memory system's WRITE.md filing rules before committing:

```
save_memory({ target_slug: "<system-slug>" })
# returns: { mode: "plan", write_md_brief: "...", categories: [...], access: {...} }
```

No content gets written. Use this when the operator says "what would happen if I saved X to engram?" and you want to surface the rules.

### Skill notes (legacy, still valid)

For a one-line lesson about how a specific skill behaves:

```
save_memory({ lesson: "<one sentence>", skill: "<skill-name>" })
```

Appends to the skill's `NOTES.md`. Future `skills_load` of that skill surfaces it under "Skill Notes". Use this when the lesson is about a tool/skill mechanic and should ride with the skill, not a memory system.

### Engram core fallback (last resort)

```
save_memory({ lesson: "<one sentence>" })
```

Appends to this workspace's `engram/memory.md` Core. Only when nothing else fits and the lesson is workspace-specific and not tied to a skill or memory system. Reach for this **after** ruling out skill notes and memory-system inbox.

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

## Be honest about *when* a save becomes recallable

A save_memory write to a memory-system inbox is captured, but it does NOT immediately become searchable in a fresh session. The flow is:

1. You call `save_memory({ target_slug, content })` → file lands in `<root>/inbox/<date>-<slug>.md` instantly.
2. The engram sleep agent runs periodically (or when inbox hits the threshold) and consolidates inbox → `<root>/memory/concepts/<cat>/...`.
3. `context_search` finds the concepts version, not the inbox version.

So between step 1 and step 2 the entry is captured but not yet retrievable. In the SAME conversation you still have the content in your active context, so you can "remember" it inline. In a new session, recall depends on consolidation having happened.

When the operator asks you to remember something and you save it, tell the truth about timing:

> "Noted. I've saved it to <slug>'s inbox. It'll be in my searchable memory shortly, after the engram pass. If you want it available immediately for a fresh session, say the word and I'll trigger a sleep pass now."

NOT:

> "Remembered." *(implies instant searchable recall — which isn't true until consolidation)*

If the operator wants immediate availability, call `memory_system_sleep_trigger({ slug })` to force engram to process the inbox right then. That's the one-line bridge.

For skill notes and engram core fallback saves, recall IS instant (those land at indexed paths). The timing caveat is specifically about memory-system inbox writes.
