---
name: ui-models
description: "The Settings → Models page (the Model Router UI): what each tab shows (Default chain, Advanced Routing, Simulate), how the page maps to the routing/models tools, live-update and draft behaviour, and how to help the operator from the site-assist panel. Load config-routing for routing semantics (precedence, predicates, capability grades, recipes)."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# Settings → Models (the Model Router UI)

The Models page IS the model router. Three tabs, each its own route -- a site-context marker for one of these surfaces means the operator is on that tab, not the page as a whole:

- `/settings/models` -- **Default** tab (`settings-models-default`): the catch-all chain editor. First entry is the primary, the rest are ordered fallbacks. Model rows carry capability badges: property icons inline beside the name, capacity/fit state in the right-hand badge; a red "Not Agentic" marker on a chain means a member is graded `agentic: limited`.
- `/settings/models/routing` -- **Advanced Routing** (`settings-models-routing`): the ordered first-match rule list. Rules are edited in a modal; the human scenario names (Job workers, Voice calls, ...) are sugar that compiles to the raw predicates. A rule with an empty chain shows as disabled and never fires.
- `/settings/models/simulate` -- **Simulate** (`settings-models-simulate`): resolves which chain a given context (agent, surface, task, job, flow, channel) would get -- the UI twin of the `routing` tool's `simulate` action.

Provider sign-in and auth ordering are NOT here -- they live on Settings → Providers.

## Acting on this page

- Load the tools first: `tools_load({ toolsets: ["models-providers"] })` (gives `routing`, `models`, `providers_info`, `whoami`). The page edits the same routing store the `routing` tool does, and refetches live on `route.table_updated` -- changes you make appear on the operator's screen without a refresh.
- **Except while they are mid-edit**: the page keeps operator edits in a debounced auto-saving draft, and skips external refetches while the draft is dirty, a save is in flight, or an edit modal is open. If your change does not appear, that is why -- tell the operator it will show once their edit settles; do not retry the write.
- The page auto-saves their edits and emits the same event, so re-read (`routing` action `get`) before reasoning about current state; an earlier read may be stale.
- For routing semantics -- resolution precedence, predicate providers, capability grades, goal-to-route recipes, gotchas -- load `config-routing`. For model facts (grades, `tokenUsage`, `recommended`), read the `models` tool; never pick models by name recognition.
- After any change, `simulate` the contexts you touched (tool action or point the operator at the Simulate tab) and relay any non-agentic `warning`.

## Helping the operator choose

"Which model should I use" questions are answered from grades, not vibes: ask what the work is (interactive chat, jobs/flows, coding lanes, cheap passthrough like Fold), then follow the recipes in `config-routing`. Remember the operator can see the page -- reference rows by position or name instead of re-listing them.
