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

This is the **save** side of memory. The **recall** side is `context_search` — it fans out across your memory systems (plus sessions, files, skills, tools, flows). You don't read a memory file by hand to recall; you search. For the full picture of how memory works on this platform, see `easy-memory-search`.

## Hard rule

When the operator says "remember this", "keep this please", "save this", "put this in our knowledge base", or any phrasing that means "persist information across sessions" or whenever you need to remember something — **never start by guessing a path and writing a file. Never guess a memory-system slug either.** Always call `save_memory({})` first to see what's writable for you, unless the operator named the system explicitly (e.g. "save this to easy-support-kb"). `engram` is main's slug; other agents have their own — assuming `engram` from a different workspace wastes turns.

For memory-system saves, `save_memory` is a **guide tool**, not a write tool: it checks your access and returns the target system's READ.md (the layout — which folders and categories exist) plus WRITE.md (the filing rules) plus the system root path. *You* then read both, decide the destination path, and use the guarded `workspace_write_file` or `workspace_edit_file` tool. These tools enforce effective Memory `manage` access. Writing without reading WRITE.md can destabilise the system's structure — every system has its own filing rules.

For the **skill-notes** route, `save_memory` writes immediately and returns a confirmation. That's the only route with side effects.

If `save_memory` returns an `access_denied` error, **tell the operator** so they can grant access via the Memories UI. Do not try to route around it.

For **bulk capture sessions** — the operator wants to sit down and fill a memory system across many turns (paste, file drops, quizzed answers) — load `memory-building` instead. This skill (`agent-memory`) is the per-save rule on interrupt-driven triggers; `memory-building` runs a guided multi-turn loop.

## The primary rule

**Save where the next turn's search will look.**

Before saving, predict the recall cue. What question would a future agent ask that should surface this lesson?

- If no future search would hit this memory, don't save. Writing it is noise.
- If the memory describes *how* a tool / skill / flow works, the right move is usually editing the skill (or its NOTES) -- not a memory entry. The skill is the recall cue.
- If the memory must apply every turn regardless of topic, edit `AGENTS.md` (the priming slot). Keep it lean.
- Otherwise, call `save_memory`.

## Resumable workflow checkpoints

Before a workflow pauses for external user action, a callback, a restart or work in a later session, preserve the goal, current state, next action and exact durable non-secret IDs or refs. Use the conversation TODO when the same session will resume. If `/new`, `/reset` or another chat may intervene, use `save_memory({})` to select the narrowest private or project memory system that future `context_search` will reach, then follow its write guide.

Never save secrets, tokens, one-time codes, authorisation URLs, or Vault binding, session or capability IDs. Never put tenant-specific checkpoints in shared skill notes. On resume, use the durable IDs directly. An access error means repair permission on the same object; search again only when exact lookup confirms the object is missing.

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

`save_memory` has **two response modes**:

- **Guide mode** (memory systems): returns markdown with the system's READ.md + WRITE.md inline. No file is written. You then use guarded `workspace_write_file` to create a file or `workspace_edit_file` to update one.
- **Direct-write mode** (skill notes only): writes the NOTES.md file immediately and returns a confirmation.

### Memory-system route — saving to a shared knowledge base

When you have content that belongs in a memory system (an operator-provided document, a learning to remember, an observation to file):

**Step 1 — discover before you guess.**

**Default: `save_memory({})` with no arguments.** The tool returns the list of memory systems you have write access to (slug, root, audience, purpose, categories). If only one is writable for you it skips the list and returns that system's full guide directly.

You can save any list of memory space results to AGENTS.md, to save time later. Though make a note that new memory storage areas may appear, and others be removed - so check back if things don't add up.

Do **not** assume the slug. Different workspaces have different slugs — main's primary memory is `engram`, but other agents' engrams register as `<agent>-engram` (e.g. `lena-engram`, `coordinator-engram`), and you may still meet legacy names like `general-mem`. Guessing `engram` from a different workspace wastes turns; the tool returns `system_not_found` and you have to retry. The empty-args call is one round-trip and tells you exactly what's available.

Only pass `target_slug` when:

- The operator named the system explicitly ("save this to easy-support-kb"), OR
- You're in a multi-step task and you already discovered the slug earlier this session and saw its READ/WRITE.

In both cases `save_memory({ target_slug: "<slug>" })` returns the system root path, audience, purpose, the full READ.md (layout), and the full WRITE.md (filing rules).

If access is denied: the tool returns `access_denied`. Tell the operator; don't try to bypass.

**Step 2 — read both READ.md and WRITE.md.** READ.md tells you the layout (which categories exist, where events live, what shape concept files take). WRITE.md tells you the filing rules (where new entries go, naming conventions, voice, dedup behaviour, whether to update an existing file vs. create a new one). You need both: READ.md so you know what's *there*; WRITE.md so you know how to *add to it*.

**Step 3 — save through the guarded Workspace tools** at the destination WRITE.md gives you, against the layout READ.md describes. Use `workspace_write_file` to create a file and `workspace_edit_file` to update an existing file. The system root is in the `save_memory` response; everything else (inbox path, concepts path, events path) comes from READ.md. Do not use an unscoped raw file tool for Memory content.

**Step 4 — if WRITE.md doesn't cover your case** (no clean category fit, two rules conflict, the voice doesn't match): note the issue in the file body you just wrote, AND edit `WRITE.md` itself to capture the clarification for future saves. Append a one-line entry to `system/changelog.md` when you change a contract file. Memory systems are designed to evolve — see "Memory systems are mutable" below.

**Public memory systems**: the audience field will say `public ⚠️`. Public means external users (customer-facing bots, support endpoints, indexers) can read the content. Re-read your file body for credentials, internal hostnames, customer PII, unreleased product details, security info, internal pricing — anything embarrassing if leaked. If unsure, pick an `internal` system instead.

### Skill notes route — saving a lesson tied to a specific skill

```
save_memory({ skill: "<skill-name>", lesson: "<one sentence>" })
```

Appends to that skill's `NOTES.md` **immediately** (no separate write step). Omit `scope` to follow the resolved skill: a project-owned body writes only to its project bundle, while other bodies default to shared notes and may use `scope: "agent"`. Future `skills_load` calls surface the applicable lesson with its scope label. Use this route when the lesson is about a tool or skill mechanic and should ride with the skill, not a memory system.

### Bare lesson — removed

```
save_memory({ lesson: "<one sentence>" })   ← refused, no destination
```

This used to be the "engram-core" fallback that wrote to a workspace-local `engram/memory.md` (the v1 engram shape). It's gone. Every workspace that should have memory has a registered memory system now (via the v0.2.2 upgrade), so a bare lesson with no `target_slug` or `skill` is always a routing mistake. The tool refuses the call and returns the writable-systems list so you can pick one.

## When to edit a skill or AGENTS.md instead

If the same mistake has happened twice, the skill is wrong. Fix it -- don't paper over with a memory entry.

- **Lesson is about how to use a tool / skill / flow** → edit the skill body, or append via `save_memory({ skill, lesson })` (lands in the skill's NOTES.md).
- **Lesson must apply on every turn regardless of topic** → edit `AGENTS.md`. Rules only; no mechanics (mechanics live in skills). Keep it under ~30 lines as a rough budget -- every byte costs every turn. When a line stops being every-turn important, demote it via `save_memory`.

## Be honest about what's worth saving

Most save triggers should not produce a save. Routine completions, things obvious from the tool used, things only relevant to this one turn -- not lessons. If no future search would hit it, the write is noise. The trigger fires to make you *consider* saving, not to commit you.

## Memory systems are mutable

A memory system's contract files (`README.md`, `READ.md`, `WRITE.md`, `access.json`) are not immutable. When the operator asks for the system to behave differently -- "be stricter about filing", "stop putting things in inbox, just write straight into concepts", "let the support bot read this", "use date-based shards instead of topic-based" -- **edit the relevant contract file**.

- Filing rules, naming conventions, sharding strategy, dedup behaviour → edit `WRITE.md`.
- Structure map, categories, voice expectations for consumers → edit `READ.md`.
- ACLs (who reads / writes / searches — the r/w/s flags) → call `memory_system_update_access`. Don't hand-edit `system/access.json`; the tool validates the shape, bumps the changelog, and emits the update events.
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

A memory-system save (you wrote a file under `<root>/memory/inbox/` after the save_memory guide) lands inside the Fold-indexed memory zone, so it's recallable on the next `context_search` — but only after Fold's next sync. The flow is:

1. `save_memory({ target_slug })` returns the READ.md + WRITE.md guide.
2. You write the file to `<root>/memory/inbox/<date>-<slug>.md` (or wherever WRITE.md directs).
3. Fold's next sync indexes the new file — from then on `context_search` finds it, inbox or not.
4. Later, the engram sleep pass consolidates inbox → `<root>/memory/concepts/<cat>/...`. That changes the *structure* (raw note → curated concept file), not the searchability — the entry was already recallable from the inbox.

So recall latency is Fold-sync latency, usually short. Do **not** offer a sleep pass to make a save "available sooner" — `memory_system_sleep_trigger` files inbox notes into concepts; it does not make anything recallable that wasn't already. In the SAME conversation you still have the content in your active context, so you can "remember" it inline.

When the operator asks you to remember something and you save it, tell the truth about timing:

> "Noted. I've saved it to <slug>'s inbox — it'll be searchable as soon as the index picks it up, usually within minutes."

NOT:

> "Remembered." *(fine in spirit, but don't promise instant recall in a brand-new session — the index may not have synced yet)*

All of this presumes the system has a Fold project attached — no Fold project, no fan-out, no recall. If `context_search` never returns hits from a system you know has content, check the binding with `memory_system_attach_fold({ slug })`; it verifies and heals broken or stale bindings and is safe to run any time.

For skill-notes saves, recall IS instant — the lesson lands in `<skill>/NOTES.md` which `skills_load` surfaces every time. The timing caveat is specifically about memory-system writes waiting on the next index sync.
