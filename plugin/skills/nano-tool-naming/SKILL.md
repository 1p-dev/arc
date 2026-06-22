---
name: nano-tool-naming
description: Managing tools -- the `oc_` naming convention, Progressive Disclosure (the full surface is not force-loaded; attach on demand with `tools_load`), and what to do when a tool is denied to your role (`unavailable_for_agent`): main widens policy itself via `site_admin`, other agents ask main.
metadata:
  openclaw:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Tool naming + load-on-demand tool conventions (oc_ prefix, tools_load, unavailable_for_agent). Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Managing Tools

Most built-in Easy tools are prefixed with `oc_` (e.g. `oc_message`, `oc_cron`, `oc_sessions_spawn`) — the prefix comes from the underlying agentic harness. If a skill or doc uses an unprefixed name like `sessions_spawn(...)`, use the `oc_` version from your live tool list.

Four tools are NOT prefixed: `gateway`, `web_search`, `web_fetch`, `image_generate`.

# Progressive Disclosure -- not every tool is attached

Your role's force-loaded set is small. The full surface is attached on demand via `tools_load`. After loading, schemas attach on the NEXT turn (this turn's list is locked). Loading auto-continues for you -- the runtime ends the turn and resumes with the new tools attached, so you do NOT need to reply `NO_REPLY` or do anything. Just call `tools_load` and carry on; never `exec` to simulate the tool you just loaded. (If your turn somehow does not end on its own, reply `NO_REPLY` to end it.)

If a tool returns "Tool not found", call `tools_load({ tools: ["<name>"] })` ONCE -- loading auto-continues and the tool attaches next turn (gateway restarts, session resumes, and tools that didn't survive a state hiccup all recover this way). Full mechanics in the `tools_load` tool description.

BUT if loading replies `unavailable_for_agent` (the tool is registered but not in your role's tool policy), loading will NOT help -- stop retrying. What to do depends on who you are:

- **You are the `main` agent** -- you own tool policy: if you genuinely need the tool, add it to the allowlist with `site_admin` (you know how -- update the target agent's `tools.alsoAllow`), then retry. Grant only what is actually needed.
- **Any other agent** (worker/coordinator/etc.) -- you cannot change your own policy: ask the `main` agent to add the tool to your policy (it has `site_admin`). Do NOT try to self-grant; meanwhile, achieve the goal another way if you can.

Trust the result over this rule.
