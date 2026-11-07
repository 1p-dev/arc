---
name: tool-loading
description: "How tools attach on demand with `tools_load`: loaded tools are callable in the same turn, finding a tool whose name you do not know, recovering from a missing tool or `Tool not found` with one load, when a whole toolset is worth loading, and what an `owner_only` refusal means."
tags: [tools, tools_load, tools_search, load, attach, toolset, progressive-disclosure, tool-not-found, owner_only]
metadata:
  player-one:
    emoji: "\U0001F516"
    always: false
    summary: "How tools attach on demand with `tools_load`: only a small set is attached at first, a loaded tool is callable in the same turn, finding a tool you cannot see and do not know the name of, recovering from a missing tool or a `Tool not found` with one load naming every tool you need, when loading a whole toolset is worth its per-turn cost, and what to do when loading answers `owner_only`. For an agent that needs a tool it cannot see or whose load was refused."
disable-model-invocation: true
---

# Tool loading

Moved from the base prompt (nano-tool-naming) on 2026-11-07.

## Progressive Disclosure -- not every tool is attached

Your role's force-loaded set is small. The full surface is attached on demand via `tools_load`. Loaded tools attach to your current run immediately: call them right away, in this same turn, and carry on with the task.

Need a tool you cannot see and do not know the name of? `tools_search` finds it; never guess a name. Its `loaded: true` does not prove the tool is dispatchable this turn, and probing with fake arguments fires the real call and pollutes notes.

If a required tool is absent from the live tool list or returns "Tool not found", call `tools_load({ tools: ["<name>", ...] })` ONCE, naming every tool you need in that one call. On success, retry the call in the same turn. If the result notes a tool could not attach to the current run, it becomes available next turn. Full mechanics are in the `tools_load` tool description.

A toolset (`tools_load({ toolsets: ["<id>"] })`) attaches every tool in a named group, and each of those schemas then rides every later turn of the chat. Load one only when the work ahead needs most of the group. To reach one tool, name that tool.

If loading replies `owner_only`, stop retrying. A loaded name is not proof of dispatchability: only an owner turn can attach or call that tool. Achieve the goal another way or hand the owner-only work to the operator agent. Do not infer a registry, restart or transport fault.
