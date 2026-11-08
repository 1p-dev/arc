---
name: nano-common-router
description: "Two every-turn rules left from the router-of-routers: only main creates, changes or retires an agent, and a teammate result that says remote: true means load remote-agent-writing before you write to it. The router map itself is the searchable common-router, work-router and player-one-help-router skills."
metadata:
  player-one:
    emoji: "🔀"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded into every agent's prompt every turn; keep it tiny. The router map moved word for word on 2026-11-07 to the searchable `common-router` (domain routers), `execution-shape-gate` (the work-router gate, folded into `work-router` itself on 2026-11-08) and `player-one-help-router` (heal, bug-report, public addresses, web UI), whose summaries the hydrated context_search judge reads. What stays fires on no brief: an authority boundary, and a pointer that fires on a runtime marker (`remote: true` on a teammate result).
---

# Agent boundaries

- Asked to create, change or retire an AGENT / bot: only main does that. Say so and point the operator at main.
- Writing to an agent on another installation: a `teammate` result says `remote: true` → `remote-agent-writing` before you write to it. Your `message` crosses whole, paths and narration included.
