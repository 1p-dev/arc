# Tools and tool policy

This page explains the tool machinery behind [Agents](https://docs.host.example.com/parts/agents/): how a tool is defined, and how the runtime decides which tools one agent can see and call in one session.

## What a tool is

A tool is a plain object with a `name`, an optional `label`, a `description`, a JSON Schema `parameters` object and an `execute` function. Most tools are exported as a factory that takes the run context (`ctx.agentId`, `ctx.sessionKey`, `ctx.workspaceDir`, `ctx.config`) and returns that object, so one module can serve every agent. The factories live under `runtime/src/agents/tools/`, grouped into subdirectories for jobs, sessions, Flowdown, operator escalation, dynamic tools and policy.

Registration happens in one place. `installCoreAgentTools()` in `runtime/src/agents/tools/core-tools-install.ts` calls `api.registerTool(factory)` for every core tool; an extension registers through the same `registerTool` on the plugin API. Each call does two things: it adds the factory to the set the runtime constructs for a run, and it records the tool's name, label, description and parameters in the catalogue. A tool that sets `ownerOnly: true` also teaches the owner-only name set at that moment, so the answer to "is this name owner-only" is right before any run has constructed it.

Native tools are the exception. `read`, `write`, `edit`, `exec`, `process`, `web_search`, `web_fetch`, `image_generate` and the other built-ins are constructed by the runtime rather than registered, and the model sees their schemas on the API tools field every turn. So that they are still findable, `runtime/src/agents/tools/registry/catalog.ts` seeds the catalogue with a hardcoded mirror of them carrying short descriptions. The mirror is a contract of its own: agents read those strings, and a unit test pins them.

Operators can also author tools at runtime. Dynamic tools (`runtime/src/agents/tools/dynamic/`) are HTTP-backed definitions stored on disk, created with `tool_create` and registered like any other tool, with their current definition re-read from disk at call time.

## The catalogue

The catalogue is the registry of everything discoverable: one `Map` per process, held on a global singleton because the plugin loader evaluates seam modules a second time in a graph of its own. It exposes `listTools`, `getTool` and a keyword `searchTools` that scores each entry against the query terms, weighting an exact name match highest.

Agents read it through `tools_search` and the tool bucket of `context_search`. The web UI reads it through the `agent.tools.catalogue` RPC, which returns core tools grouped by section alongside the plugin tools available to that agent. The full list of tools and toolsets belongs on the [tools reference](../reference/tools.md), not here.

## Groups, profiles and lists

A stored policy is four fields on `agents.list[i].tools` in `easy.json`, and the vocabulary is narrower than it sounds.

| Field | Meaning |
|---|---|
| `profile` | One of `minimal`, `coding`, `messaging`, `full`. Grants core tools only, so a profile alone yields no registered tools at all. |
| `allow` | Exclusive. It replaces the surface: only these names, plus `alsoAllow` and the floor, survive. |
| `alsoAllow` | Additive on top of a profile. This is what the skills call the allow list. |
| `deny` | Removes names, except the floor. `deny: ["*"]` is the one route to a toolless agent. |

Operators do not normally write those four. They pick a group: `main`, `coordinator`, `worker`, `engram`, `support` or `passthrough` (`coder` is a deprecated alias for `worker`). Group templates live in `runtime/src/agents/tools/policy/agent-groups.ts` and resolve into the four fields above. The group and any per-agent `alsoAllow` and `deny` overrides are stored in `plugin-state.json` under `toolConfig[agentId]`; the resolved four fields are written to the runtime config by the provisioning sweep. `resolveAgentTools` in `runtime/src/agents/registry/provision-tool-policy.ts` is the single resolution path, used by both the boot sweep and the `agent.tools.set` RPC, so the sandbox pin and dynamic-tool union can never be dropped by a parallel implementation. An unrecognised role resolves to `worker` with one warning per agent per process.

The sweep rewrites what it recognises, which means a hand-authored policy needs a recognisable shape to survive: `profile: "minimal"`, or a bare `allow` with no profile.

Toolsets are a separate idea. They are named bundles of related tools (`job-admin`, `workspace-use`, `web`, `flow-runs` and others) defined in `runtime/src/agents/tools/registry/toolsets.ts`, addressable by id so a skill can tell an agent to pull a whole group in one call. A toolset grants nothing: its expansion is clamped to the agent's allowlist, and names outside it are reported back as unavailable.

## The layering order

Eight layers stand between the catalogue and a tool actually running, broadest first.

1. **The catalogue.** Every registered tool plus the built-in mirror. Nothing outside it can be named.
2. **The stored policy.** The group template plus operator overrides, resolved by the provisioning sweep into `profile`, `allow`, `alsoAllow` and `deny` on the agent's config entry.
3. **Hard exclusions** (`policy/tool-hard-exclusions.ts`). Names no policy can grant: `oc_vault_manage` for every agent, `oc_vault` for sandboxed and passthrough agents. Checked before the allowlist so a refusal reads as excluded by design rather than "ask the operator".
4. **The allowlist reader** (`policy/allowlist.ts`). The owner of "can this agent call this tool": `allow` and `alsoAllow` unioned with the required floor, minus `deny`. The floor for an ordinary agent is `tools_load`, `operator_notify` and `teammate` (the last dropped when an exclusive `allow` omits it); sandboxed, passthrough and engram agents get no floor. A readable config with no policy for the agent returns null, meaning no ceiling; an unreadable one fails closed.
5. **Visibility tiers** (`policy/visibility.ts`). Which of the allowed names get a schema this turn. Its inputs are gathered per turn by the prompt builder's tools phase and the decision is made by `resolveTurnAllowList`.
6. **The construction filter** (`pi-tools.policy.ts`, `pi-tools.ts`). Global, per-agent, per-provider, channel-group, sandbox and subagent policies applied when the tool objects are built. Subagents lose a fixed set outright, and a leaf subagent at maximum spawn depth also loses the spawn and discovery tools. This layer protects the floor names from itself, but it cannot attach anything layer five dropped.
7. **Channel and model-provider clamps.** Per-channel removals and a per-provider removal set, applied after everything above.
8. **Dispatch gates.** Owner-only names are stripped for a run whose sender lacks owner authority, and for a jailed agent `isToolReachableBySandboxAgent` is a second, fail-closed check at the invoke endpoint.

A fix that does not reach layer four has not changed what the agent can call.

## Core and deferred tools

Being allowed is not the same as being attached. Within the allowed set, the visibility resolver sorts names into three tiers: force-loaded tools ship their full schema on every turn, hinted tools appear as one row in the prompt's `## Available Tools` table, and discoverable tools appear nowhere and are found through `tools_search`. A fourth category, session-loaded, is appended to the force-loaded list.

Every non-jailed agent keeps a small discovery kernel force-loaded (`teammate`, `context_search`, `skills_load`, `tools_search`, `tools_load`, `oc_vault`, `save_memory`, `todo`) plus a handful of role tools; the rest of the catalogue is deferred. Order matters, because the emitted list is a prompt-prefix cache contract: role defaults first in their stable order, then session-loaded names sorted alphabetically.

`tools_load` is how a deferred tool arrives mid-conversation. It takes exact names, toolset ids, or both, checks the hard exclusions, then the allowlist, then the owner-only set, and writes what survives to `loadedTools` on the session entry. The load persists for the rest of the session and the new definitions attach to the running turn, so the model can call them immediately without a follow-up turn. Refusals are explicit and terminal: `excluded_by_design`, `unavailable_for_agent` and `owner_only` each tell the agent not to retry, which is what stops a tool-not-found loop. `tools_manage` makes a change permanent instead, writing force or hint entries to the agent's `prompt-config.json`, and cannot widen what the outer gate allows.

## Sandboxed agents

A sandboxed agent is pinned to the `support` group regardless of its role, and stored overrides cannot widen it. Its surface is the jail floor `SANDBOX_BUILTINS`: workspace-jailed reads and search, its own timers and todos, `operator_notify`, `suggestion_record` and the sandbox knowledge proxies. It has no `tools_load`, its hint rows are suppressed, and its advertised list is the persisted jail allowlist rather than a role kernel, so nothing can be attached later and a narrowed jail never advertises what the invoke gate would refuse. Custom tools granted to a jailed agent must carry the `sandbox_` prefix. See [Sandboxed agents](../subsystems/sandbox.md).

## Where it is changed

An operator edits one agent's policy from Manage > Agents (`/agents`), on the agent's Advanced tab (`/agents/<name>/advanced`) and its Tools sub-tab: pick a group, then add or remove individual tools. The same data is reachable over RPC as `agent.tools.get`, `agent.tools.set` and `agent.tools.catalogue`, all at the `operator.write` scope. Removing one name from every agent at once is the pair below. Changes take effect without a restart, because the writer refreshes the running config snapshot under a lock.

## Clearing a tool name a rename left behind

A tool rename leaves the old name in whatever policy lists held it. It grants nothing, no tool answers to it, and it costs one "allowlist contains unknown entries" warning per agent construction, for ever. Until #658 the only removal was the Tools sub-tab, one agent at a time, which is how a single rename came to leave fourteen agents carrying `host_site` after the tool became `hosting`.

That warning is only for the stale case. An allowlist entry that matched nothing in the tool set a run built gets one message per reason, and only this one names the removal pair:

| The entry is | The message says | Remove it? |
|---|---|---|
| registered, owner-only, and this run's sender is not the owner | "allowlist names owner-only tools not built for this run" | No, it is back in an owner session |
| registered, and absent from this construction for another reason | "allowlist names registered tools this runtime did not build" | No, enable the plugin, or take the name out of the group template |
| registered by nothing in this runtime | "allowlist contains unknown entries" | Yes, the pair below |

The classification reads the same tool catalogue `agent.tools.staleName.preview` reads, so the warning and the preview cannot disagree about whether a name is dead. They did until 2026-09-04: three registered owner-only tools were reported as unknown on a live tenant and the suffix sent the operator to a removal that skips a template-granted name by design.

The Tools sub-tab now carries **Remove a stale tool name**, and the same pair is reachable over RPC at the `operator.write` scope:

| Method | What it does |
|---|---|
| `agent.tools.staleName.preview {name}` | Lists every agent and every list carrying the name, in both stores, and says whether the name is registered, the former spelling of a tool that still exists, or unknown to this runtime. |
| `agent.tools.staleName.remove {name, agentIds?}` | Removes it from the operator override in `plugin-state.json` and from the resolved policy in the runtime config, one audit line per agent. An agent that cannot be written is reported and the rest still run. |

Three rules make the bulk edit safe to run against a whole instance. The name is matched exactly (trimmed and lower-cased), so clearing `gateway` never takes `oc_gateway`. Nothing but that name moves: no list is re-sorted and no agent is re-resolved, because an operator clearing one dead name across fourteen agents must not be handed fourteen silent policy changes with it. And an agent whose group template or dynamic tools would emit the name again is reported and skipped rather than written and reverted by the next sweep, if a template still names a retired tool, the fix is to take it out of the template.

Neither method is an agent tool. Tool policy is operator-managed, and this does not change that.

## Related

- [Prompt assembly and instruction scopes](prompt-assembly.md)
- [Skills mechanism](skills.md)
- [Plugin SDK and extensions](plugins-and-extensions.md)
- [Configuration](configuration.md)
- [Agents and Forge](../subsystems/agents.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Tools and toolsets reference](../reference/tools.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- Customer page: [Agents](https://docs.host.example.com/parts/agents/)
