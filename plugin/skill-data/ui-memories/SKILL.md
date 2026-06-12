---
name: ui-memories
description: "The Memories page (/manage/memories): the saved long-term memories that agents recall, grouped by memory system (per agent). What the assistant can save and manage here, and where the deep memory model lives. Load easy-memory-search for the search-work-save loop."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Memories (/manage/memories)

The durable things agents remember -- decisions, preferences, facts -- grouped
by memory system (each agent has its own). The page lists systems and their
entries; it updates live as memories are written. Talk to the operator about
"what your assistant remembers", not memory systems and entries, unless they go
technical.

## Acting on this page

- **Save a memory.** When the operator wants the assistant to remember
  something, use `save_memory` -- the entry appears on the page without a
  refresh. This is the common action.
- **Inspect / manage systems.** The `memory_system_*` tools list and read
  systems, read and set their settings, and manage access
  (`memory_system_list`, `memory_system_get`, `memory_system_settings_get` /
  `_set`). Use them to answer "what does agent X remember" or to adjust how a
  system behaves.
- The operator edits or deletes individual entries on the page itself; that is
  their action, not a tool call you make for them.

## Deep material

- `easy-memory-search` -- the memory model: the search-then-work-then-save loop,
  how recall works (`context_search`), and when a lesson is worth saving. Load
  it before reasoning about what should be remembered or why a recall missed.

Coverage is partial: saving and inspecting are fully supported; browsing and
hand-editing entries are things the operator does on the page.
