---
name: ui-memories
description: "The Memories page (/manage/memories) and one Memory Space's Readme, Read, Write, Files, Fold, Access, Sleep and Projects tabs. Load when the operator asks what their agents remember, wants a Memory Space made, changed or searched, or asks about its indexing."
tags: [memories, memory-space, memory-spaces, remember, readme, read, write, files, access, sleep, project-connections, semantic-search, search, fold-health, usage, pause, resume, index-changes, re-index, rescan, trash, create, internal, public, remove-space, add-existing]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Memories (/manage/memories)

The durable things agents remember, grouped into agent-owned and shared **Memory Spaces**. The list is scoped to the project selected in the sidebar's project row, with **All**, **Internal** and **Public** audience filters (and the kind and tag filters below) (an internal Space stays private to the installation, a public one is surfaced to bots and customers), **New**, **Rescan** and a **Trash** of removed Spaces; searching it is the search box in its header row. Three counts (total, internal, public) sit in a row under the title, each Space's card links to its Fold tab and, once indexed, to its index on the Fold page, and an **Explain more** button beside the title opens this panel with the question already asked. It updates live as memories and Spaces change. Talk to the operator about "what your assistant remembers", not registries and entries, unless they go technical.

Memory Spaces are indexed by Fold, which embeds with its own models. The Admin **Embedding Models** page does not change how memories are found.

**Project scope.** When Projects is switched on and a project is picked from the project row at the top of the sidebar, this page shows only that project's memory systems, and the empty state offers **New Memory Space** and **Add existing...**: a list over the page of every Memory Space in every project, each with its projects on one line. Ticked ones join the selected project for use (Manage is set on the Project page or the space's **Projects** tab), and the project stays selected. An agent's own Memory Space reads "Follows its agent" and has no tick, because it goes where its agent goes. Which projects a system belongs to is set on its **Projects** tab, or with the `projects` skill.

**One list of every kind of memory space.** The page is one list, not two: this instance's Memory Spaces and the memories connected from a memory account sit in the same grid, each card with a chip naming the kind it is kept as ("Fold Community" for the instance's own Memory Spaces, "Fold" for a fold space, each the provider's own name as the runtime gives it), so the operator sees everything agents search in one place. They are managed differently and each opens its own way (Frank, 17 Nov 2026). Under the audience pills a row of filters appears once there is something to choose between: a **kind** control (All, Fold Community, Fold) whose counts are what choosing each would show, and a **tag** menu over the Memory Spaces' categories, with their counts; a tag chip on a card sets the tag filter. The filters combine with Internal, Public and the search box, and a connected memory has no tags and no audience, so it shows under All, and under a kind, and drops out under Internal, Public or a tag. The three tiles count the list: total, and the internal and public Memory Spaces.

A Memory Space opens its page with the eight tabs below. A connected memory opens its **card** in a sheet at the right: where it is kept (and for a server the operator runs, its host) and what leaves the instance, who owns the space, the account it came from, the level this instance holds on it (Viewer, Contributor, Editor, Admin), who pays (only for a provider that bills: "Your organisation pays", otherwise "Paid by the space's owner", which does not claim it is not the operator's), whether agents Use or Use and update it, why it is used ("Used automatically", "Used automatically: you moved it here", "Used automatically: someone else pays", or "Only when you pick it", which points at **Accounts**), and the projects it is used in. When another source reaches the same space, a space is meant to be connected once, so a warning line says "Also reached here as <name> (<ref>)" and the one step that removes it, and its entry carries a "Reached twice" chip. **Where it is used** changes its projects and Use or Use and update; **Disconnect** stops agents searching it and deletes nothing at the provider. The links to the space's page and Members tab in the provider's own web app are not shown yet: the provider gives no address for them.

Adding stays two actions: **New** makes a Memory Space; under the list, **Connect a memory from <account>** for each account that can, and **Add a memory provider**, which opens the Add an account dialog on its Memory group, whose spaces step connects what the key reaches in the same visit. The `memory-providers` skill has the rest.

## Acting on this page

- **Save a memory.** When the operator wants the assistant to remember something, `save_memory` finds the appropriate writable Space and returns its guarded Workspace target. Write a new ordinary note only to its inbox, or put an intact retained source only in its library; Engram handles classification during sleep. Once written, the entry appears on the page without a refresh. This is the common action.
- **Inspect / manage systems.** The `memory_system_list` and `memory_system_get` tools list and read systems; the `memory_system_settings_get` and `memory_system_settings_set` tools read and adjust how a system behaves. Use them to answer "what does agent X remember" or to change a system's behaviour. To send the operator to one specific system, link its `/manage/memories/<slug>` route (per `web-ui-pages`) rather than the bare list.
- **Reconcile from disk.** If a system's entries on the page look out of step with its files, the `memory_system_rescan` tool re-reads the folder and rebuilds the registry -- the same thing the page's **Rescan** button does.
- **Access and project connections.** The `memory_system_update_access` tool maintains compatible access rules. Normal project-level Use / Use and update connections belong to the `context_connections` tool; an agent-owned Space follows its canonical owner. Global access and broad writes need deliberate operator confirmation.
- **Sleep.** The `memory_system_sleep_trigger` tool starts consolidation for one Space; settings come from the `memory_system_settings_get` and `memory_system_settings_set` tools. The page shows the current run and inbox count. Global queue health and operator-only safety recovery live on Engram.
- **Fold health and indexing.** The `fold_status` tool reads the Space's index health, indexed contents, memory count, skipped-file counts with reasons, current-job tokens and optional persisted usage. `memory_system_get` includes the same indexing verdict as a `fold_status` block, which is the quick answer to "did my content actually index?". The `fold_indexing` tool pauses or resumes it, processes changes, or runs a confirmed full re-index.
- **Modernise an old Space.** A Space created before the current layout keeps its content under `engram/` rather than `memory/`, which the header pills and its Files tab both show. The `modernise-memory-space` skill converts one in place, keeping everything it remembers: nothing is re-learned and recall is unaffected. Offer it when the operator asks why a Space looks different from the others or wants them consistent, and say it is a tidy-up rather than a fix, because an old Space works exactly as well as a new one.
- **Removing a Space.** The page's **Remove** button unregisters it and asks up to two separate questions, both unticked: whether the files move to the workspace's `.trash/` (recoverable until it is purged), and, only when a Fold project is attached, whether that project goes with it. The index is the one that does not come back -- a Space restored from trash is re-indexed into a new project, so anything held only in the old one is gone. The `memory_system_delete` tool puts the same Fold question to you before it acts.
- The operator edits or deletes individual entries on the page itself; that is their action, not a tool call you make for them.

## A single memory system (`/manage/memories/<slug>`)

Opening one Space has eight tabs:

- **Readme** is its identity and purpose; the first heading is the display title.
- **Read** says what belongs in the Space, when agents should remember it there and when recalling it may help.
- **Write** gives intake paths, note-content and retrieval guidance, cross-reference conventions and safety restrictions needed by a writing agent.
- **Files** browses inbox entries, retained sources, concepts and dated records. The operator hand-edits files here; normal new memories follow the Write guidance and Engram handles internal filing. This tab reaches every Space, including one that lives inside another agent's workspace, which you cannot open yourself. When a repair needs files moved in a Space out of your reach, decide what should happen and walk the operator through doing it here, rather than telling them it cannot be done.
- **Fold** at `/manage/memories/<slug>/fold` shows index health, what is indexed, memory and file counts, any files fold saw but skipped (hover the pill for the reason, e.g. too small to index), token usage and semantic search scoped to this Space. Search results link to the original file and line; the `context_search` tool performs the same scoped recall when the assistant needs to answer. The tab also offers **Index changes**, pause or resume, and a separately confirmed full re-index.
- **Access** controls audience, ownership and compatible named access. Space and backing-Workspace access are related but distinct.
- **Sleep** shows consolidation health, inbox count, schedule and thresholds, and can start or follow a run.
- **Projects** connects a shared Space to projects as Use or Use and update. It is hidden when Projects is disabled.

The header pills show the Space's physical location and **Fold binding**, the semantic index that makes recall work. Wherever Fold is named, send the operator to this Space's Fold tab or to the global Fold page.

- A system recalls well only when it is **attached to a Fold project**. The detail view shows whether one is attached and flags a broken or missing binding; when none is attached, the `memory_system_attach_fold` tool binds one (the page's **Attach** panel does the same), after which agents can semantically recall from it.
- When a system's files have moved on disk, the `fold_relocate` tool re-points its existing Fold project at the new root without re-indexing -- same project, new home. That is a change of address; changing the shape *inside* a Space is `modernise-memory-space`, and moving a Space to a different home is `migrate-memory-systems`.
- When recall is missing entries the operator can plainly see on disk, the fix is usually an attach then a rescan -- the binding first, then the reconcile.
- A full re-index reprocesses the whole Space and can use substantial tokens. The `fold_indexing` tool reads the indexed scale first and requires `confirm_full_reindex: true`. **Index changes** skips unchanged files and needs no confirmation.
- A durable pause stops background indexing at safe boundaries, preserves queued work and can resume automatically. Search still works while paused and can still use tokens.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- This Space's Fold index -- `/manage/memories/<slug>/fold`
- All Fold indexes -- `/admin/fold`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `player-one-memory-search` skill -- the memory model: the search-then-work-then-save loop, how recall works (through the `context_search` tool), and when a lesson is worth saving. Start here before reasoning about what should be remembered or why a recall missed.
- The `memory-system` skill -- the create/manage router, for when the operator wants a whole new memory system (a new memory for an agent), not just a single entry.
- The `modernise-memory-space` skill -- converting one older Space to the current layout without disturbing what it remembers.

Coverage is partial: saving, semantic search, Fold health and usage, indexing controls, system inspection, ordinary settings, sleep triggering and project connections have tools. Browsing and hand-editing files, recoverable trash and destructive Space removal are operator actions on the page.
