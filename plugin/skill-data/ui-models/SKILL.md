---
name: ui-models
description: "The Settings → Agent Models page (labelled 'Agent Models' in the tab bar; route /settings/models) -- the Model Router UI for the models agents run on: what each tab shows (Default chain, Effort, Advanced Routing, Simulate), how it maps to the routing and models tools, live-update and draft behaviour. Image-generation models are a separate tab (Image Models); the ui-images skill covers those. The config-routing skill holds the routing semantics (precedence, predicates, capability grades, recipes)."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# Settings → Agent Models (the Model Router UI)

The tab bar labels this **Agent Models** -- the models the operator's AGENTS run on (chat, jobs, flows). The route is still `/settings/models`. Image-generation models moved to a separate **Image Models** tab (Settings → Images); the `ui-images` skill covers those, not this one.

This page IS the model router. Four tabs, each its own route -- a marker for one of these surfaces means the operator is on that tab, not the page as a whole:

- `/settings/models` -- **Default** tab: the catch-all chain editor. First entry is the primary, the rest are ordered fallbacks. Model rows carry capability badges; a red "Not Agentic" marker on a chain means a member is graded non-agentic.
- `/settings/models/effort` -- **Effort**: instance-wide thinking defaults. The global setting covers models without an override; a per-model setting wins over it. An explicit chat/session effort setting wins over both. An agent-specific default and then the model catalogue default are the remaining fallbacks. Changes apply immediately. The model picker shows only connected models with adjustable effort, grouped by provider with recommended models first.
- `/settings/models/routing` -- **Advanced Routing**: the ordered first-match rule list. Rules are edited in a modal; the human scenario names (Engram memory maintenance, Coordinator, Job workers, Coding, Research, Voice calls, Chat titles, ...) are sugar that compiles to the raw conditions. The **Engram memory maintenance** scenario carries its strong agentic-model guidance beside the selector; the `config-routing` skill holds the quality-floor rationale. The **Coding** and **Research** scenarios target coding/research worker runs (scope `coding`/`reasoning`); even with no such rule the platform already routes those runs to the matching capability's agentic models, so a rule here only pins a specific chain on top. A rule with an empty chain shows as disabled and never fires.
- `/settings/models/simulate` -- **Simulate**: resolves which chain a given context (agent, surface, task, job, flow, channel) would get -- the UI twin of the `routing` tool's simulate action.

Provider sign-in and auth ordering are NOT here -- they live on Settings → Providers.

## Acting on this page

The tools for this surface are the `routing` tool, the `models` tool, the `providers_info` tool, and the `whoami` tool. The page edits the same routing store the `routing` tool does and updates live, so a change you make appears on the operator's screen without a refresh.

- **Except while they are mid-edit**: the page keeps operator edits in a debounced draft and holds off external updates while the draft is dirty, a save is in flight, or an edit modal is open. If your change does not appear, that is why -- tell the operator it will show once their edit settles; do not retry the write.
- Re-read with the `routing` tool's get action before reasoning about current state; an earlier read may be stale.
- For routing semantics -- resolution precedence, predicates, capability grades, goal-to-route recipes, gotchas -- the `config-routing` skill has them. For model facts (grades, token usage, recommended), the `models` tool is authoritative; never pick models by name recognition.
- On the Effort tab, use `models` with `action: "effort_defaults"` to read the current global and per-model defaults. Use `action: "set_effort_default"` with `thinkingLevel` to change the global default, or add `model: "provider/model"` for one model. `thinkingLevel: "default"` clears the relevant setting. These are instance-wide defaults, not the calling session's override and not a routing change.
- After a routing change, simulate the contexts you touched (the `routing` tool's simulate action, or point the operator at the Simulate tab) and relay any non-agentic warning.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Default chain -- `/settings/models`
- Effort defaults -- `/settings/models/effort`
- Advanced routing rules -- `/settings/models/routing`
- Routing simulator -- `/settings/models/simulate`
- Provider sign-in and auth order -- `/settings/providers`
- Image-generation models -- `/settings/images`
- Token and cost usage -- `/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Helping the operator choose

"Which model should I use" questions are answered from grades, not vibes: ask what the work is (interactive chat, jobs/flows, coding lanes, cheap passthrough), then follow the recipes in the `config-routing` skill. The operator can see the page -- reference rows by position or name instead of re-listing them.
