---
name: ui-memories
description: "The Memories page (/manage/memories): the saved long-term memories that agents recall, grouped by memory system (agent-owned and shared). The save_memory tool returns a system's filing guide and the agent writes the entry; the memory_system tools inspect and manage systems; the easy-memory-search skill is the memory model; the memory-system skill creates a new system."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Memories (/manage/memories)

The durable things agents remember -- decisions, preferences, facts -- grouped by memory system (agents own their primary memory; shared and operator systems sit alongside). The page lists systems and their entries; it updates live as memories are written. Talk to the operator about "what your assistant remembers", not memory systems and entries, unless they go technical.

**Project scope.** When Projects is switched on and a project is picked from the dark project-name selector in the header, this page shows only that project's memory systems, and the empty state offers to add existing ones or switch back to Default Project. Which projects a system belongs to is set on its **Projects** tab, or with the `projects` skill.

## Acting on this page

- **Save a memory.** When the operator wants the assistant to remember something, `save_memory` finds the appropriate writable Space and returns its guarded Workspace target. Write a new ordinary note only to its inbox, or put an intact retained source only in its library; Engram handles classification during sleep. Once written, the entry appears on the page without a refresh. This is the common action.
- **Inspect / manage systems.** The `memory_system_list` and `memory_system_get` tools list and read systems; the `memory_system_settings_get` and `memory_system_settings_set` tools read and adjust how a system behaves. Use them to answer "what does agent X remember" or to change a system's behaviour. To send the operator to one specific system, link its `/manage/memories/<slug>` route (per `web-ui-pages`) rather than the bare list.
- **Reconcile from disk.** If a system's entries on the page look out of step with its files, the `memory_system_rescan` tool re-reads the folder and rebuilds the registry -- the same thing the page's **Rescan** button does.
- The operator edits or deletes individual entries on the page itself; that is their action, not a tool call you make for them.

## A single memory system (`/manage/memories/<slug>`)

Opening one system shows its entries, a **Search** tab that runs the same recall the agents use (the `context_search` tool, scoped to that system), and its **Fold binding** -- the semantic index that makes recall work.

- A system recalls well only when it is **attached to a Fold project**. The detail view shows whether one is attached and flags a broken or missing binding; when none is attached, the `memory_system_attach_fold` tool binds one (the page's **Attach** panel does the same), after which agents can semantically recall from it.
- When a system's files have moved on disk, the `fold_relocate` tool re-points its existing Fold project at the new root without re-indexing -- same project, new home.
- When recall is missing entries the operator can plainly see on disk, the fix is usually an attach then a rescan -- the binding first, then the reconcile.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Search index -- `/settings/search`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `easy-memory-search` skill -- the memory model: the search-then-work-then-save loop, how recall works (through the `context_search` tool), and when a lesson is worth saving. Start here before reasoning about what should be remembered or why a recall missed.
- The `memory-system` skill -- the create/manage router, for when the operator wants a whole new memory system (a new memory for an agent), not just a single entry.

Coverage is partial: saving and inspecting are fully supported; browsing and hand-editing entries are things the operator does on the page.
