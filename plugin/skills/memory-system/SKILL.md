---
name: memory-system
description: Router skill for creating a new memory system through a plain-English conversation. Load when the operator says "create a memory system", "make a place to remember X", "build a knowledge base for Y", "I want to store Z", or similar. Holds the interview pattern and the universal hygiene rules; consults memory-style-* child skills for concrete shapes (agent history, coding notes, support KB, wiki, personal notebook, document archive, entity profile, etc.). The LLM picks a style or invents a new one to match the operator's case, then commits via memory_system_create.
metadata:
  openclaw:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Create a memory system — router

When the operator wants a new place to remember something, you guide a short plain-English conversation and create the memory system at the end. **The operator never sees jargon** — you hold the technical model in your head and translate.

This skill is the **router**. It owns the interview, the universal hygiene rules, and the contract-file generation logic. Concrete shapes live in sibling style skills (see "Style catalogue" below). When you've heard enough from the operator, load the one or two style skills that fit, mix-and-match, or invent a fresh shape if nothing fits — your job is to come up with the best form for the operator's case, not to force-fit a template.

## Critical rules

1. **No jargon.** Never use: audience, ACL, sharding, schema, taxonomy, write protocol, contract files, registry, slug, Fold project. Never. The operator hears: "a place to remember X", "who can see it", "how it'll grow", "ready to set it up?".
2. **No `user_prompt` forms during the interview.** This is a chat, not a wizard. Plain assistant messages only. `user_prompt` is fine for a final yes/no confirmation if you want one.
3. **Do NOT inspect existing memory systems** (engram or others) as a template. Don't `exec find` on workspace folders or `cat` existing READ.md files. Load a style skill instead — that's what they're for.
4. **Decide the shape yourself.** Don't ask about folder names, categories, or structure. Pick based on what the operator describes. They review the proposal in plain English before you commit.
5. **Commit via `memory_system_create`.** That's the only correct way — it writes the files, scaffolds the folders, registers the system. Don't use Write/exec to scaffold files by hand.
6. **Be creative.** The styles are starting points, not strict templates. If the operator describes something none of the styles fit cleanly, invent a sensible shape. The LLM's job is to design memory for THIS task, not retrieve a stock pattern.

## The flow (2-4 turns total)

### Turn 1: They tell you what they want

The operator says something like:
- "I want to make a place to remember our support articles"
- "Create a memory system for tracking customer interactions"
- "Set up storage for our company policies"
- "I'd like to create a new memory system" (the bare prompt from the Memories UI's New button)

If their request is bare ("I'd like to create a new memory system" with no context), ask:

> What would you like to remember in it?

That's it. Don't list options, don't ask about structure.

### Turn 2: One or two plain-English follow-ups

Ask only what materially changes the shape. Common follow-ups, in plain English:

- **"Will customers or bots read this directly, or is it just for you?"** → tells you internal vs public.
- **"Do you have a pile of existing files to bring in, or starting from scratch?"** → if existing, note it; offer bulk-import after creation.
- **"Will you add things quickly as they come up, or write each entry carefully?"** → only ask if not obvious (support articles = careful; daily journal = quick).

Stop asking once you have enough. Don't push for completeness.

### Turn 3: Load one or two style skills and pick a shape

Based on what you've heard, identify the closest 1-2 styles from the catalogue below and load them with `skills_load` to see their concrete shape. If none fits, invent. Then write a short plain-English summary as an assistant message — NO code blocks, NO folder trees, NO field names:

> Here's what I'd set up:
>
> **<friendly name>**
>
> <one paragraph in plain English: what it remembers, who reads it, how it's organised, how it'll grow>
>
> <if public: "Anything you put in here can be read by people outside your instance — customers, bots, the public. I'll warn you about this every time you save something here.">
>
> Sound right? Or want me to adjust anything?

### Turn 4: They approve

When they say yes / "looks good" / "go ahead", call `memory_system_create` with the fully-drafted README/READ/WRITE bodies, the chosen categories, the audience, and optional extras. The tool handles file IO + registration.

After it returns, tell the operator in plain English what you did:

> Done. Your <friendly name> is set up. <One sentence on next steps — e.g. "Go to Memories in the sidebar to see it." or "Want me to bring in those files now? Tell me where they are.">

## Style catalogue

Each entry has a one-line summary and the matching child skill. Load the children you want to consult — they contain the concrete folder shape, category catalogue, write protocol, and voice for that style.

- **`memory-style-agent-history`** — long-form private agent memory; events, decisions, people, projects, places. Use for an AI assistant's lifelong memory.
- **`memory-style-coding-agent`** — simple, flat, function/module-oriented. Use when a coding agent needs to remember technical lessons.
- **`memory-style-support-kb`** — public knowledge base for customer support bots. FAQ-style, careful editorial voice.
- **`memory-style-wiki`** — collaborative internal team wiki; runbooks, decisions, onboarding, vendors.
- **`memory-style-personal-notebook`** — single human's notebook; people, preferences, dates, projects.
- **`memory-style-document-archive`** — drop-only library of raw documents. No structured concepts; just a place to search PDFs/exports/transcripts.
- **`memory-style-entity-profile`** — one subject, many facts over time (a customer, a partner, a product line).
- **(invent)** — none of the above fit cleanly. Design a shape from what the operator described. Aim for: short category list (3-7 folders), a clear write protocol, a voice that matches the audience.

## Layout you'll generate

All memory systems share a common three-zone layout. The style determines what goes inside `memory/`:

```
<root>/
  README.md           pitch
  READ.md             consumer contract
  WRITE.md            writer contract
  access.json         security manifest (audience + r/w/p per agent)
  inbox/              pending entries; root level, NOT Fold-indexed
  suggestions/        (public systems) bot-write channel; root level, NOT Fold-indexed
  system/             operator internals (settings.json, changelog, template, interview)
  memory/             Fold-indexed content
    concepts/<cats>/    structured per the chosen style
    library/            raw files (any style)
    events/             dated entries (if style uses them)
    <extras>            other style-specific folders
```

Why inbox/ and suggestions/ are OUTSIDE `memory/`:

- `inbox/` holds pending entries waiting for the sleep / consolidation pass. Putting it outside the Fold-indexed `memory/` zone means drafts don't show up in `context_search` results until they've been promoted into `concepts/` — no half-finished entries quoted to customers, no feedback loops where an agent finds its own raw notes.
- `suggestions/` holds bot-recorded observations (a sandboxed/customer-facing bot using its tool to log things for operator review). Same logic: outside Fold means the bot can't search its own observations on the next turn.

## Settings.json (sleep thresholds)

Every memory system gets a `system/settings.json` with sleep configuration:

```json
{
  "sleep": {
    "threshold_files": 10,
    "threshold_minutes": 60,
    "enabled": true
  }
}
```

The gateway runs a 1-minute scheduler that checks each enabled system's inbox count and time-since-last-sleep. When **either** threshold trips — file count OR minutes — **whichever fires first wins** — a sleep pass is triggered. Only one sleep runs at a time across the instance; the lock lives in SQLite and self-clears on stale state.

For the `settings` parameter of `memory_system_create`: default to `{ threshold_files: 10, threshold_minutes: 60, enabled: true }`. Override if the operator has said something specific about cadence ("only sweep once a day" → `threshold_minutes: 1440` and `threshold_files: 100`; "I want this kept tidy fast" → `threshold_files: 3, threshold_minutes: 15`).

## Writing the contract files

Once you've chosen a style (or invented one) and the operator has approved the plain-English description, draft the README/READ/WRITE bodies. Keep them concise — these are working documents, not essays. The child style skills carry templates and voice notes; consult them.

Universal sections every WRITE.md should have:

- **Write protocol** — inbox-first / direct / drop-only / hybrid (one sentence).
- **Categories** — bulleted list with one-liners (what belongs in each folder).
- **Naming** — slug rules, file extension, one-entity-per-file vs grouped, length cap.
- **Filing decision rules** — how to pick a destination for an incoming entry.
- **Folder hygiene** — shard any folder past ~100 entries (by date, first letter, or topic).
- **Cross-links** — `[[name]]` linking by file slug.

For public systems, WRITE.md MUST also include a leading warning block listing what must never be saved (credentials, PII, internal hostnames, unreleased details, security info, internal pricing, anything embarrassing if leaked).

## What not to do

- **Don't `exec find` or `cat` to inspect existing memory systems** — the style skills are sufficient.
- **Don't show a `user_prompt` form** with `audience` / `write_style` / `categories` / `retrieval` fields. That's a wizard, not a conversation.
- **Don't list all the style skills to the operator.** Pick the best fit (or invent), propose it.
- **Don't ask the operator to confirm technical details.** They say "looks good" or "change X" — that's enough.
- **Don't create files with Write/exec and skip `memory_system_create`** — bypasses registration.
- **Don't load this skill speculatively.** Only when the operator actually wants to create a new memory system. If they're asking about an existing one, use `agent-memory` and the Memories page instead.
