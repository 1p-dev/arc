---
name: context-sources
description: Manage which Fold projects feed context_search for this agent. List sources, identify which one is yours, attach your own or another agent's project to your defaults, drop the ones you don't need.
metadata:
  openclaw:
    emoji: "📚"
    always: false
disable-model-invocation: true
tier: deferred
---

# Context sources

`context_search` searches a fixed set of built-in providers (FTS5, skills, tools, flows, agents, forge templates) plus whatever Fold projects you have attached to your defaults. This skill is about that second list -- the dynamic Fold sources -- and how every agent picks the ones that matter to its work.

## What "yours" means

Every agent that has its own agent-workspace (`workspaces.kind = 'agent'`) can have a Fold project attached to that workspace (`workspaces.foldProjectId`). When that project is synced into `context_search`, it shows up as a source like `fold:<slug>` and is labelled `(yours)` for the agent that owns the workspace.

The mapping is:

```
workspace.foldProjectId  ->  context_sources.config.projectId  ->  fold:<slug>
```

Agents without an agent-workspace (the built-in `main` and `general` agents, sandboxed agents, etc.) have no "yours". They still pick defaults manually.

## Auto-attach on first search

If you call `context_search` and have no defaults configured, the tool checks whether your agent-workspace has a Fold project. If yes, it attaches that project as your default and runs the search. The result header tells you what was attached:

```
Auto-attached your agent-workspace's Fold project: fold:sysadmin. See context_search({ action: "sources" }) to add or swap sources.
```

If your workspace has no Fold project (or none has been synced yet), the tool blocks the search and asks you to configure manually.

## Inspect what's available

```
context_search({ action: "sources" })
```

Output marks every source so you can pick correctly:

- `*` -- in this agent's defaults
- `(yours)` -- your agent-workspace's Fold project
- `(agent: <id>)` -- another agent's workspace project

Example:

```
  * fold:sysadmin       | Sysadmin workspace -- ...   (yours)
    fold:agency-agent   | Agency Agent platform -- ...
    fold:writer         | Writer workspace -- ...     (agent: writer)
    fold:default        | Default workspace -- ...
```

If `sources` returns nothing or you suspect a new Fold project hasn't been picked up yet, run:

```
context_search({ action: "sync" })
```

This refreshes the source list from every configured Fold endpoint.

## Configure your defaults

Three actions, pick the one that matches your intent.

**Hard cap: 8 defaults.** `set_defaults` and `add_defaults` refuse any list that would exceed 8 sources — every fold source is one remote request per query per call against a small search backend, and wide lists just spread the same result budget thinner. 3–5 well-chosen sources is typical. If a search resolves more than 8 (defaults plus memory-system grants), it searches the top 8 by priority and opens the output with a `SOURCES TRIMMED` warning naming what was skipped — respond by pruning `remove_defaults`, not by retrying. For a one-off wide search, pin `sources: [...]` per call (also capped at 8; more fails fast).

### Replace the full list

```
context_search({ action: "set_defaults", sourceIds: ["fold:sysadmin", "fold:agency-agent"] })
```

Use this when you want a clean slate -- whatever you pass becomes the entire defaults list.

### Append without dropping anything

```
context_search({ action: "add_defaults", sourceIds: ["fold:writer"] })
```

Use this to attach another agent's project (or a shared one) without losing what you already have. Already-attached sources are skipped silently.

### Drop specific sources

```
context_search({ action: "remove_defaults", sourceIds: ["fold:writer"] })
```

Use this to detach a single source. The rest of your defaults are kept.

## When to attach another agent's source

Attach another agent's Fold source to your defaults when their work materially feeds yours and you'd otherwise have to keep asking them or duplicating their notes:

- A coordinator wants context from its workers' workspaces.
- A debugger working on platform code wants the platform repo's source.
- A writer needs a researcher's accumulated notes.

Don't blindly attach every available source -- each one adds latency and noise to every search, and the defaults list is capped at 8. Pick the ones whose content you would actually search for.

## When sources don't show up

- **No `(yours)` next to anything** -- your agent-workspace has no Fold project attached. Tell the operator in chat: "I don't have a Fold memory attached to my workspace -- want me to set one up?" If they say yes, follow the `fold-tools` skill (via the `fold-api` router). Don't reach for `operator_ask`; this is a normal conversation.
- **A project exists but isn't listed** -- run `action: "sync"`. New projects are discovered lazily on first search and explicitly via sync. If the project is still missing after sync, the workspace's `foldProjectId` may be stale -- mention it to the operator and offer to re-attach.
- **A remote endpoint's projects are missing** -- check that the env var named in the source's `tokenVar` (e.g. `FOLD_REMOTE_TOKEN`) is set on the gateway. Sources without a working token are silently skipped.

## See also

- `context-search` -- the brief, force-loaded skill that tells you to search first.
- `fold-api` -- router for the direct Fold HTTP API skills; `fold-tools` (under it) covers attaching/detaching Fold projects to workspaces.
- `easy-context-search` -- deeper reference on the search side of the tool (queries, providers, banding, time filters).
