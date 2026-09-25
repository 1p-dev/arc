---
name: ui-models
description: "The Admin Agent Models page (/admin/models), the Model Router: the Default chain, Effort, Advanced Routing and Simulate tabs, and Web Search, the model agents search the web with. Load when the operator asks which model agents run on or search with, or wants to change a default, an effort level, a routing rule or the web search model; rule semantics live in config-routing."
tags: [models, agent-models, model-router, routing, route, default-chain, fallback, effort, thinking, advanced-routing, simulate, draft, live-update, rules, precedence, predicates, capability-grades, recipes]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# Admin → Agent Models (the Model Router UI)

The tab bar labels this **Agent Models** -- the models the operator's AGENTS run on (chat, jobs, flows), at `/admin/models`. Image models have their own page, **Image Models** (Admin → Image Models, with Generation and Vision tabs); the `ui-images` skill covers those, not this one.

This page IS the model router, plus the web search model. Five tabs, each its own route -- a marker for one of these surfaces means the operator is on that tab, not the page as a whole:

- `/admin/models` -- **Default** tab: the catch-all chain editor. First entry is the primary, the rest are ordered fallbacks. Model rows carry capability badges; a red "Not Agentic" marker on a chain means a member is graded non-agentic. Rows also carry state pills saying why an entry will not serve, at the level the reason lives: solid red **Ignored** or **Off until 14:00** for something the operator chose, amber **Cooling until ...** / **Locked until ...** / **Unavailable** for something automatic. Nothing is ever hidden. Above the chain, a warning counts exactly what those rows show, broken down by level ("4 models in this chain won't serve -- 2 ignored, 2 off (accounts)") and names each entry; a cooling model is deliberately not counted as a blocker and gets its own sentence saying it comes back on its own. The banner and the rows read one derivation -- if they disagree, that is a bug to report, not a stale page. Clicking anywhere on a chain row between the drag handle and its trailing buttons opens that model's information panel (the row is keyboard-focusable; Enter or Space opens it); the drag handle only drags. Each row carries a thinking-level select in its button strip: Default (the instance's effort settings decide) and the model's own levels, Off among them where the model can switch reasoning off. The control is labelled **effort**, because a red **Off** chip on the same row means something else entirely: the operator switched that model off, not that it is thinking at zero. The level belongs to that entry and follows it, so the fallback runs at the fallback's level; it is stored on the entry itself as `provider/model[level]`, which is how the `routing` tool writes it too. A level the model cannot express stays selected with an amber "runs at" chip naming the clamp.
- `/admin/models/effort` -- **Effort**: instance-wide thinking defaults. The order a turn's level is decided in: the chat's own level wins, then the level on the routing entry that names the model, then the agent-specific default, the per-model setting here, the global setting here, and the catalogue default; the model's own list clamps last. Changes apply immediately. The model picker shows only connected models with adjustable effort, grouped by provider with recommended models first.
- `/admin/models/routing` -- **Advanced Routing**: the ordered first-match rule list, and under it the **Default rules**: the platform's built-in rules for background jobs (Fold, chat titles, file summaries on the cheap model; search ranking on the fast one), read-only, each showing its condition, its need and "Your own rule for this job wins", or which of the operator's rules overrides it. **Override** opens the rule editor with a new rule prefilled with that job's condition and need; the operator then picks models or keeps the need. Rules are edited in a modal; the human scenario names (Engram memory maintenance, Coordinator, Job workers, Coding, Research, Voice calls, Chat titles, Search ranking, ...) are sugar that compiles to the raw conditions. The **Engram memory maintenance** scenario carries its strong agentic-model guidance beside the selector; the `config-routing` skill holds the quality-floor rationale. The **Coding** and **Research** scenarios target coding/research worker runs (scope `coding`/`reasoning`); even with no such rule the platform already routes those runs to the matching capability's agentic models, so a rule here only pins a specific chain on top. A rule with an empty chain shows as disabled and never fires.
- `/admin/models/web-search` -- **Web Search**: the model the `web_search` tool searches with, in the Image Models layout. One row per search provider that runs a model (Gemini with Google Search, Grok), the catalogue's Default marked, and an **Automatic** card (the first search provider with a key; the card names the one in use now). Picking a row picks its provider, written as `tools.web.search.provider`; Automatic clears it. Each search provider needs its own search key even when the provider is connected for chat: a connected provider without one is greyed out with "Connected, but web search needs its own key", one not connected at all with "Not connected". When the provider in use is a search service that runs no model of its own (Brave, Kimi's search API, Tavily, Perplexity's Search API and the like), the page says so above the list. A model set by hand in the config that the catalogue does not list for web search is named there too.
- `/admin/models/simulate` -- **Simulate**: resolves which chain a given context (agent, surface, task, job, flow, channel) would get, and an Effort block with the level each entry would run at and where it comes from (the entry's own level, or which default), with the clamp when an entry asks for more than its model has -- the UI twin of the `routing` tool's simulate action. A chat that sets its own level wins over every row.

**The model information panel** shows the model's grades and metadata, its provider's current usage as live meters when that provider reports any (nothing at all when it does not -- an empty meter would claim zero usage, a different fact), and, pinned to the panel's bottom edge, the **Ignore** control. Ignoring a model makes automatic routing skip it instance-wide while leaving it manually selectable; while the ignore is active the control reads solid red, because it is operator intent. The admin pickers on this page name an off state but still let the operator pick it -- configuring ahead of a re-enable is legitimate -- whereas the chat composer's picker, which starts a run now, refuses a row the operator turned off while leaving automatic states pickable with a warning. That difference is by design, not a bug.

Provider sign-in and auth ordering are NOT here -- they live on Admin → Providers.

## Acting on this page

The tools for this surface are the `routing` tool, the `models` tool, the `providers_info` tool, and the `whoami` tool. The page edits the same routing store the `routing` tool does and updates live, so a change you make appears on the operator's screen without a refresh. Ignore and unignore a model with the `models` tool -- the same instance-wide change the panel's control makes. An entry may instead be unusable because its ACCOUNTS are off, which is a different level entirely: read that with the `providers` tool, and remember no tool can switch an account on or off -- that is the operator's, on the Providers page.

- **Except while they are mid-edit**: the page keeps operator edits in a debounced draft and holds off external updates while the draft is dirty, a save is in flight, or an edit modal is open. If your change does not appear, that is why -- tell the operator it will show once their edit settles; do not retry the write.
- Re-read with the `routing` tool's get action before reasoning about current state; an earlier read may be stale.
- For routing semantics -- resolution precedence, predicates, capability grades, the power, cost and speed grades and the needs, goal-to-route recipes, gotchas -- the `config-routing` skill has them. For model facts (power, cost and speed, capability grades, recommended), the `models` tool is authoritative; never pick models by name recognition.
- Background jobs (Fold's summaries, chat titles and the like) ask the router for a need, `cheap` or `fast`, rather than using this page's chains, unless a rule here matches them. The page lists them as Default rules; `routing` action `get` returns the same list as `defaultRules`, with `overriddenBy` naming the operator's rule that covers one. `models` action `pick` with `need` answers what they get and why. Pinning a model for a need is `agents.defaults.modelPicks`, set with `models` action `set` (`setting: "cheap"` or `"fast"`), not a chain on this page.
- The Web Search tab's choice is `models` action `set` with `setting: "web-search"` and the provider (list the rows with `action: "list", kind: "web-search"`): the same write the tab makes. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat, and nothing changes until they approve.
- Before naming a level on a row, read what the model accepts with `models` action `levels`. On the Effort tab, use `models` with `action: "effort_defaults"` to read the current global and per-model defaults. Use `action: "set_effort_default"` with `thinkingLevel` to change the global default, or add `model: "provider/model"` for one model. `thinkingLevel: "default"` clears the relevant setting. These are instance-wide defaults, not the calling session's override and not a routing change.
- After a routing change, simulate the contexts you touched (the `routing` tool's simulate action, or point the operator at the Simulate tab) and relay any non-agentic warning.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Default chain -- `/admin/models`
- Effort defaults -- `/admin/models/effort`
- Advanced routing rules -- `/admin/models/routing`
- Routing simulator -- `/admin/models/simulate`
- Web search model -- `/admin/models/web-search`
- Provider sign-in and auth order -- `/admin/providers`
- Image generation model -- `/admin/images`
- The model that describes images agents are sent -- `/admin/images/vision`
- Token and cost usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Helping the operator choose

"Which model should I use" questions are answered from grades, not vibes: ask what the work is (interactive chat, jobs/flows, coding lanes, cheap passthrough), then follow the recipes in the `config-routing` skill. Power, cost and speed are on one scale across every provider, so they compare models of different providers directly; the capability grades and the driver quality floor still decide what may drive autonomous work. The operator can see the page -- reference rows by position or name instead of re-listing them.
