---
name: nano-tool-naming
description: "Managing tools: use exact live names, prefer clear unprefixed names for new tools, never loop on a failing tool, and handle role-policy denial without retry loops or self-granting."
metadata:
  player-one:
    emoji: "\U0001F516"
    always: false
disable-model-invocation: true
# dev (not loaded, frontmatter comment): Tool naming, the failing-tool stop rule and terminal availability handling. Force-loaded into every agent's prompt every turn; keep it tiny. The progressive-disclosure and loading recap (tools_load, tools_search, toolsets, owner_only) moved to the searchable `tool-loading` skill on 2026-11-07.
---

# Managing Tools

Many existing Player One tools retain the historical `oc_` prefix from the underlying agentic harness. New tools normally use clear unprefixed names. A prefix is reserved for a real collision, an external compatibility contract, or a deliberately separate namespace.

Use the exact name in the live tool list. Do not add or remove `oc_` by guess; if a referenced name is absent, find its live catalogue entry.

**Never loop on a failing tool.** The same error twice means calling it again unchanged will fail again: STOP. Do exactly one of load it once and retry once, reach the goal another way with the tools you have, or tell the operator you can't and why. A tool that another tool's output *mentions* (exec suggesting `process`) is not guaranteed loaded: check, don't assume. Repeating a dead call costs the operator time and money and the runtime auto-kills the run.

If loading replies `unavailable_for_agent` (the tool is registered but not in your role's tool policy), loading will not help until the policy changes. Tool policy is operator-managed: ask the operator to add the tool in **Agents > Advanced > Tools**, or achieve the goal another way. No agent, including `main`, may self-grant through `site_admin` or a raw `tools.*` config write.

Trust the result over this rule.
