---
name: memory-system
tags: [memory, memory-space, knowledge-base, engram, create, store, remember, admin, space, sleep]
description: "Router for creating or administering a Memory Space through a short plain-English conversation. Load when the operator says create a memory system, make a place to remember X, build a knowledge base for Y, I want to store Z, or asks to inspect, configure or remove an existing Memory Space. Creation records purpose, visibility and scope without inventing a taxonomy."
metadata:
  player-one:
    emoji: "🧠"
    always: false
    summary: "Creating a Memory Space or knowledge base (a place to remember X, for the operator, an agent or the public, in one project or everywhere) through a short plain-English conversation and memory_system_create, without inventing folders or a taxonomy; and administering one: inspect it, change or trigger its Engram sleep, repair its Fold search index, register an existing one, or delete and trash it. Applies when the operator asks to create, configure or remove a memory system or knowledge base. Adding content to an existing Space is memory-building."
disable-model-invocation: true
---

# Memory Space router

Guide the operator in plain English, then use the dedicated `memory_system_*` tools. Do not expose storage jargon or build folders by hand.

## Creating a Memory Space

### Critical rules

1. Do not ask about folders, categories, naming schemes or taxonomy. A new Memory Space starts neutral. Engram discovers and maintains its useful shape from material that actually arrives.
2. Do not inspect another Memory Space as a template or select a `memory-style-*` skill for a new Space. Current routing never auto-loads or injects these compatibility protocols. Load one by exact name only when an existing legacy Space's own contract or explicit operator configuration names it, and stop after Engram cleanup replaces that contract.
3. Draft the concise `README.md` identity document as the creating agent and pass it to the create tool, which writes it immediately. Do not draft `READ.md` or `WRITE.md`; the tool seeds `READ.md` from the summary and writes provisional intake guidance. Its `WRITE.md` begins `new engram space, not slept yet`, which tells Engram to refine both agent-facing guides during the first sleep.
4. Create only through `memory_system_create`. Never use shell or workspace file tools to scaffold a Memory Space.
5. Re-creating an existing slug is a metadata refresh, not an edit or repair. It must not overwrite or reshape the existing files.

### Short conversation

If the request might refer to an existing space, call `memory_system_list` first. If it exists and the operator wants to add content, load `memory-building` instead of creating a duplicate.

For a bare creation request, ask only:

> What would you like to remember in it?

Use one bundled follow-up only for facts that remain genuinely unclear:

- Who will read it: just the operator and their agents, or customers and public-facing bots?
- For a shared space, should it be available in the current project or everywhere, and should agents only use it or also contribute?
- Will it mainly receive ordinary notes, retained source files, or both? This does not choose a taxonomy. It only helps explain `inbox/` and `library/`.

An agent's first primary Memory follows that agent and needs no separate project/global choice.

Propose the result without a folder tree:

> **<friendly name>**
>
> <one short paragraph covering what it remembers, who it is for and where it is available. Explain that it starts simple and organises itself as real material arrives.>
>
> Sound right?

For a public space, add this warning plainly:

> Anything saved here may be read outside your instance. Do not put credentials, private personal data, internal hostnames, unreleased details, security information or other confidential material in it.

### Commit after approval

Call `memory_system_create` with:

- `slug`, `title`, `audience` and a concise `readme` describing purpose and intended readers. This becomes the new Space's `README.md` and should lead with its title.
- `summary` as one or two short sentences describing the Space and what it contains. This becomes `SUMMARY.md`, shown in agent search results without clipping. When omitted for compatibility, the tool seeds it from the README's purpose paragraph.
- `owner_agent` only for that agent's first canonical primary Memory.
- For shared Memory, `connection_scope` and `link_policy`. Project scope defaults to the current chat project. Resolve another named project with `project_list`. Global `manage` requires explicit confirmation.
- Optional `settings.sleep` only when the operator has deliberately changed the defaults.

Do not pass a category list, extra folders, a style skill, or authored READ/WRITE bodies. The tool creates only the neutral skeleton:

```text
<root>/
  README.md
  SUMMARY.md
  RECALL.md
  READ.md
  WRITE.md
  system/
    access.json
    settings.json
  memory/
    inbox/
    library/
```

`README.md` holds identity and purpose. `SUMMARY.md` is the short description shown with agent search results and is copied into the initial `READ.md`. `RECALL.md` starts as an empty four-tier quick index which Engram maintains. `READ.md` tells agents what belongs in the Space, when to use it and links to that optional overview. `WRITE.md` gives only intake and note guidance. `memory/inbox/` is the normal durable intake, `memory/library/` is for source or reference files that should remain intact, and `system/` is operator metadata and is not searched. Engram may create other folders later when the stored knowledge justifies them; that internal taxonomy does not belong in READ or WRITE.

Check `fold_indexing` before declaring success. It should be verified/indexed. If indexing cannot be verified, call `memory_system_attach_fold`; if repair fails, tell the operator that recall will not work until Fold is repaired.

Then offer to fill the new space. If they agree, load `memory-building` and hand over the known slug. Fresh knowledge should be captured in `memory/inbox/`; retained source files go to `memory/library/`. Do not pre-empt Engram by building a concept tree during hydration.

## Sleep

Sleep is the background pass that admits pending inbox work, preserves useful detail, classifies it, merges related knowledge and evolves the Memory Space's own retrieval shape.

The first eligible sleep for a new space is also its initial shaping and cleanup pass. It removes the provisional new-space marker only after READ and WRITE have their accurate, distinct agent-facing roles. Later cleanup passes are scheduled separately from ordinary consolidation.

The runtime database owns scheduling, queue state, run history and safety controls. Normal defaults are enabled, 15 pending files and 48 hours. Starts for the same Memory Space are never closer than 60 minutes. The global concurrency default is two.

Use `memory_system_settings_get` and `memory_system_settings_set` to inspect or change per-space thresholds. Use `memory_system_sleep_trigger` for a manual eligible run. Use `engram_status` for coordinator diagnostics.

Disable sleep only for a deliberately operator-maintained archive or similarly direct-write space. If agents will normally add notes, keep sleep enabled and write those notes to the inbox.

## Existing spaces

Existing files, taxonomies, explicit zones and migrated legacy layouts are grandfathered. Do not flatten or replace them with the neutral bootstrap. Read their current contracts before changing settings or content.

## Tool reference

| Tool | Use |
|---|---|
| `memory_system_create` | Create the neutral skeleton, register it, connect scope and attach Fold. |
| `memory_system_list` | List registered spaces and their current state. |
| `memory_system_get` | Read one space's contracts, access, settings and inbox state before managing it. |
| `memory_system_settings_get` | Read per-space sleep settings. |
| `memory_system_settings_set` | Change per-space sleep settings without altering its files. |
| `memory_system_update_access` | Maintain legacy ACL metadata. Normal sharing uses project/global connections. |
| `memory_system_register` | Register an existing on-disk or legacy Memory Space. It is not a creation shortcut. |
| `memory_system_rescan` | Reconcile registry metadata with existing files without reshaping them. |
| `memory_system_attach_fold` | Attach, verify or repair the Fold binding. |
| `fold_relocate` | Re-point the same Fold project after an authorised physical move. |
| `memory_system_sleep_trigger` | Queue an eligible sleep pass. |
| `engram_status` | Inspect coordinator, queue, cooldown and fault state. |
| `memory_system_delete` | Unregister a confirmed target, optionally moving its files to recoverable trash. It asks before the Space's Fold search index goes too: answer `delete_fold_project` only with what the operator said. |

Use `save_memory` and `context_search` for content rather than administration.

## Deleting a Memory Space

Always identify the exact target and confirm whether the operator wants to unregister it only or also move its files to recoverable trash.

- `trash: false` unregisters it and leaves the on-disk folder intact.
- `trash: true` unregisters it and moves the folder under the workspace's `.trash/memory-systems/` area.

Never hard-delete a Memory Space, edit the registry with SQL, or perform bulk deletion without confirming each target. Afterward, state what was removed and where recoverable files remain.

## Boundaries

- Do not use shell, raw filesystem traversal or raw SQL to administer Memory Spaces.
- Do not show a technical form or ask the operator to approve internal storage details.
- Do not invent a starting taxonomy, even when the role or subject seems obvious.
- Do not claim a new space is recallable until Fold verification succeeds.
- Do not load this creation flow when the request is only to add material to an existing space.

For the full search, access and save model, load `player-one-memory-search`. Ordinary durable captures call `save_memory` directly under the force-loaded `nano-saving-memory` rule. For guided initial capture, load `memory-building`.
