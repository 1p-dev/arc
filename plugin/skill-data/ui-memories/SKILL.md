---
name: ui-memories
description: "The Memories page (/manage/memories): the saved long-term memories that agents recall, grouped by memory system (per agent). The save_memory tool writes a memory; the memory_system tools inspect and manage systems; the easy-memory-search skill is the memory model; the memory-system skill creates a new system."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Memories (/manage/memories)

The durable things agents remember -- decisions, preferences, facts -- grouped by memory system (each agent has its own). The page lists systems and their entries; it updates live as memories are written. Talk to the operator about "what your assistant remembers", not memory systems and entries, unless they go technical.

## Acting on this page

- **Save a memory.** When the operator wants the assistant to remember something, the `save_memory` tool writes it -- the entry appears on the page without a refresh. This is the common action.
- **Inspect / manage systems.** The `memory_system_list` and `memory_system_get` tools list and read systems; the `memory_system_settings_get` and `memory_system_settings_set` tools read and adjust how a system behaves. Use them to answer "what does agent X remember" or to change a system's behaviour. To send the operator to one specific system, link its `/manage/memories/<slug>` route (per `web-ui-pages`) rather than the bare list.
- The operator edits or deletes individual entries on the page itself; that is their action, not a tool call you make for them.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Search index -- `/settings/search`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `easy-memory-search` skill -- the memory model: the search-then-work-then-save loop, how recall works (through the `context_search` tool), and when a lesson is worth saving. Start here before reasoning about what should be remembered or why a recall missed.
- The `memory-system` skill -- the create/manage router, for when the operator wants a whole new memory system (a new memory for an agent), not just a single entry.

Coverage is partial: saving and inspecting are fully supported; browsing and hand-editing entries are things the operator does on the page.
