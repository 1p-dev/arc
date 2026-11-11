---
name: nano-tool-list
description: The basic tools an agent loads by name. Only context_search, tools_load and skills_load are attached when a chat starts; everything else loads with one tools_load call and is usable in the same turn.
metadata:
  player-one:
    emoji: "\U0001F9F0"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded for every active agent since the lean tool kernel (Frank, 2026-11-07). Keep it a short list of the basics that left the kernel; anything else is found by context_search.
---

# Tools to load

Only `context_search`, `tools_load` and `skills_load` are attached when a chat starts. Load any other tool by name with `tools_load({ tools: [...] })`: it is callable in the same turn. Load several at once when you know you will need them, and don't search for a tool named here.

- `save_memory`: every save the loop asks for.
- `read`, `edit`, `write`, `exec`: files and commands.
- `oc_vault`: a secret, credential, API key or Vault item.
- `teammate_send`: message a teammate, or answer one. To start a teammate or use its other options, load `teammate`.
- `todo`: a multi-step task's TODO list.
- `timer`: a reminder or a check back later in this chat.
- `ui_show`, `ui_update`: show a card, change a shown one.

A tool you can't name: `context_search` with `attach: ["tools"]` finds and attaches it.
