---
name: nano-tool-naming
description: "Managing tools: use exact live names, prefer clear unprefixed names for new tools, attach tools on demand with `tools_load`, and handle owner or role-policy denial without retry loops."
metadata:
  player-one:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
# dev (not loaded, frontmatter comment): Tool naming, load-on-demand tools, and terminal availability handling. Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Managing Tools

Many existing Player One tools retain the historical `oc_` prefix from the underlying agentic harness. New tools normally use clear unprefixed names. A prefix is reserved for a real collision, an external compatibility contract, or a deliberately separate namespace.

Use the exact name in the live tool list. Do not add or remove `oc_` by guess; if a referenced name is absent, find its live catalogue entry.

# Progressive Disclosure -- not every tool is attached

Your role's force-loaded set is small. The full surface is attached on demand via `tools_load`. Loaded tools attach to your current run immediately: call them right away, in this same turn, and carry on with the task.

Need a tool you cannot see and do not know the name of? `tools_search` finds it; never guess a name. Its `loaded: true` does not prove the tool is dispatchable this turn, and probing with fake arguments fires the real call and pollutes notes.

If a required tool is absent from the live tool list or returns "Tool not found", call `tools_load({ tools: ["<name>", ...] })` ONCE, naming every tool you need in that one call. On success, retry the call in the same turn. If the result notes a tool could not attach to the current run, it becomes available next turn. Full mechanics are in the `tools_load` tool description.

**Never loop on a failing tool.** The same error twice means calling it again unchanged will fail again: STOP. Do exactly one of load it once and retry once, reach the goal another way with the tools you have, or tell the operator you can't and why. A tool that another tool's output *mentions* (exec suggesting `process`) is not guaranteed loaded: check, don't assume. Repeating a dead call costs the operator time and money and the runtime auto-kills the run.

A toolset (`tools_load({ toolsets: ["<id>"] })`) attaches every tool in a named group, and each of those schemas then rides every later turn of the chat. Load one only when the work ahead needs most of the group. To reach one tool, name that tool.

If loading replies `owner_only`, stop retrying. A loaded name is not proof of dispatchability: only an owner turn can attach or call that tool. Achieve the goal another way or hand the owner-only work to the operator agent. Do not infer a registry, restart or transport fault.

If loading replies `unavailable_for_agent` (the tool is registered but not in your role's tool policy), loading will not help until the policy changes. Tool policy is operator-managed: ask the operator to add the tool in **Agents > Advanced > Tools**, or achieve the goal another way. No agent, including `main`, may self-grant through `site_admin` or a raw `tools.*` config write.

Trust the result over this rule.
