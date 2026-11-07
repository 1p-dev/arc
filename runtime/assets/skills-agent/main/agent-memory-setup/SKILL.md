---
name: agent-memory-setup
description: "Give a newly created agent its memory system and hydrate it -- memory_system_create with owner_agent, the create-time seed_files channel for an agent primary you will not be able to write to afterwards, hydration sources, and the customer-safe boundary for sandboxed agents. Load from agent-router during a build, or whenever an agent needs its primary Memory Space set up."
metadata:
  player-one:
    emoji: "\U0001F9E0"
    always: false
    summary: "Main only: giving a newly created agent its memory system and hydrating it with `memory_system_create`, seed files and customer-safe content for sandboxed agents. Loaded from `agent-router` during a build, or when an agent needs its primary Memory Space set up."
---

# Set up and hydrate a new agent's memory

Memory is **part of the build, not a follow-up.** You already raised it
in the up-front pass so the operator could opt out. Most agents are more useful with memory than without -- recall
across sessions is a main reason to forge a named agent at all -- so the
default is to give it one.

Unless the operator opted out, create the memory system **as part of the
one-go build, right after `agent_create` succeeds** -- no separate
confirmation needed.

Procedure:

- Use `oc_agents_list({ agentId })` first to remember what the agent does
  (you may have forgotten the role/description by now).
- Describe only what the Memory should retain and who may read it. Do not choose categories, a style skill or a folder map. A coder's material will naturally differ from a travel agent's material; Engram learns that shape after useful notes arrive.
- Then (unless they opted out) call `memory_system_create` with **`owner_agent: "<agentId>"`** -- the new agent owns it (r/w/s), and it follows that agent's Project membership. `*` and `main` get nothing by default. Do not create a new direct named-agent grant for sharing; use a shared Memory Space connected at Project or Global scope instead. `title` is REQUIRED -- a real display name ("Rex's Memory", "Support KB"), not a section word; it becomes the README's H1.
- Pass a concise README purpose and a one- or two-sentence `summary` describing the Memory Space and what it contains. Do not author READ/WRITE bodies, categories, extra folders or `style_skill`. For a sandboxed/customer-facing agent, use `audience: "public"` and put only customer-safe knowledge in it. Suggestions from the bot continue through its sandbox suggestion path, not a folder in the Memory Space.
- Placement is automatic. No separate named workspace is registered.
  A forge agent's first memory lands INSIDE its own workspace at
  `<agent-ws>/memory`; a second/extra system goes to the shared
  "Memory systems" workspace (`memories/<slug>`). The tool creates only `system/`, `memory/inbox/`, `memory/library/` and the provisional root contracts, then registers the system. `READ.md` is seeded from the summary and `WRITE.md` starts with `new engram space, not slept yet`; the first eligible Engram sleep shapes the internal graph and refines the agent-facing use and intake guidance.
- Fold attaches and index-verifies inside the create call. Check `fold_indexing`. On any warning or indexing error, run
  `memory_system_attach_fold` and re-check before telling the
  operator the agent is ready. Never shrug off dead recall.

If the operator says "skip memory", honour that and move on. If they're
unsure, give them the one-line purpose of the proposed Memory and ask once
("Sound right?"); don't relitigate.

### Hydrate the memory -- a first-class stage, not an afterthought

An empty memory system is a formality; a hydrated one is a head start.
Right after the system is created, **collect what the new agent should
already know from everywhere you can reach, and seed it in**:

- **From the operator** -- you already asked "what should it know on day
  one?" in the up-front pass (docs, policies, FAQs, account context).
  Write those in now.
- **From yourself** -- you hold context the new agent will need. For an internal worker: the owner's working style beyond the notes on their card, ongoing projects it will touch, team conventions, where things live. Search your own memory (`context_search`) for the agent's domain and promote what's genuinely relevant.
- **From the platform** -- existing `KNOWLEDGE/` files of a sibling
  agent doing adjacent work, engram notes, prior suggestions -- reuse,
  don't re-derive.

**Seed through the system's own write path**: call `save_memory` with the new system's `target_slug`, then use the returned guarded workspace address to write dated, full-fidelity notes into `memory/inbox/`. Put retained source documents in `memory/library/`. Do not create a concept tree or direct-file the seed material elsewhere; Engram will classify it during sleep. For sandboxed agents whose operational knowledge lives in `KNOWLEDGE/`, hydration lands there too.

**A primary you create for ANOTHER agent has no write path for you** -- it
follows its canonical owner, so the moment it exists your `save_memory` is
refused with `write_access_denied`, and that refusal is the ownership model
working, not a bug to route around. This bites hardest on a sandboxed agent,
whose jail floor cannot complete a memory-system save either, so neither of you
can seed it afterwards. Seed it **at birth instead**: pass `seed_files` to
`memory_system_create` -- up to 10 entries of `{ name, content }`, basename-only
names, 64KB each, written straight into `memory/inbox/` as the Space is
created. Create-time only: a refresh reports them in `skipped` rather than
writing, so get the content right in the create call. Everything else in this
section still applies -- Engram files them at first sleep, and for a
customer-facing agent the material must be customer-safe.

**The safety boundary scales with the audience.** For an internal
worker, hydrate freely -- it serves the owner. For a **sandboxed /
customer-facing agent, hydrate ONLY customer-safe material**: product
facts, policies, public FAQs, escalation paths. Never the owner's
personal details, platform internals, other agents' business, or
anything you'd not put in front of a customer -- a prompt-injected bot
can be made to recite anything it can read. When in doubt, leave it out
and note it for the operator.

Seeding a few genuinely useful memories beats bulk-dumping: each one
should be something the agent would otherwise have to ask about or get
wrong.

