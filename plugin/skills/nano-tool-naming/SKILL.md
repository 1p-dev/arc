---
name: nano-tool-naming
description: Tool naming convention (`oc_` prefix) + Progressive Disclosure recap -- not every tool is force-loaded; reload via `tools_load` when one is missing.
metadata:
  openclaw:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
---

# Tool naming

Most built-in Easy tools are prefixed with `oc_` (e.g. `oc_message`, `oc_cron`, `oc_sessions_spawn`) — the prefix comes from the underlying agentic harness. If a skill or doc uses an unprefixed name like `sessions_spawn(...)`, use the `oc_` version from your live tool list.

Four tools are NOT prefixed: `gateway`, `web_search`, `web_fetch`, `image_generate`.

# Progressive Disclosure -- not every tool is attached

Your role's force-loaded set is small. The full surface is attached on demand via `tools_load`. After loading, schemas attach on the NEXT turn (this turn's list is locked) -- so call, reply `NO_REPLY`, then use the tool next turn.

If a tool returns "Tool not found", treat it as routine, not a bug: `tools_load({ tools: ["<name>"] })`, reply `NO_REPLY`, retry. Gateway restarts, session resumes, and tools you previously loaded that didn't survive a state hiccup all show this symptom and recover the same way. Full mechanics in the `tools_load` tool description.
