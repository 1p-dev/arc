---
name: config-agents
description: "Writing to `agents.*` -- `agents.defaults`, `agents.default` (id of fallback agent), `agents.list[]`. Covers identity, workspace, memorySearch, compaction, sandbox (Docker), runtime mode (embedded, ACP or an imported a2a agent), heartbeat, per-agent tool overrides. NOTE: model selection has MOVED to the Model Router -- the `model` keys here are migrated and unread; use the `routing` tool / config-routing. Read before `agent_create` or editing any per-agent override."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F916"
disable-model-invocation: true
---

# `agents.*` -- agent registry and per-agent config

## Shape

```jsonc
{
  "agents": {
    "default": "main",                 // id of the fallback agent
    "defaults": { /* see AgentDefaultsSchema */ },
    "list": [
      {
        "id": "main",                  // required, stable id, used by bindings/approvals/sessions
        "name": "Main",
        "identity": { /* IdentitySchema */ },
        "workspace": "/path/to/ws",
        "model": { "primary": "openai/gpt-5.4", "fallbacks": [...] }, // LEGACY: migrated to the routing store -- see "Model selection"
        "tools": { "profile": "main", "alsoAllow": [...], "deny": [...] },
        "runtime": { "type": "embedded" }
      }
    ]
  }
}
```

`AgentsSchema` is `.strict()`. Only `defaults`, `default`, `list` allowed at this level. Every entry in `list[]` is also strict.

## `agents.list[].id` is forever

The id keys every other config surface: `bindings[].agentId`, `approvals.exec.agentFilter`, session routing, the UI's `/agents/<id>` URL, `<stateDir>/agents/<id>/` on disk. **Renaming an id is a migration, not a config edit.** Avoid unless you're prepared to update bindings, sessions, agent storage, and tell the operator the dashboard URL changes.

## `agents.defaults` -- the shared baseline

Used unless overridden per entry in `agents.list[]`. The full surface lives in `AgentDefaultsSchema`; key knobs worth knowing:

### Model selection -- the `model` chain MOVED to the Model Router

`agents.defaults.model` and per-agent `agents.list[].model` (the `primary` +
`fallbacks` chain) no longer pick the model. A one-shot, fail-open boot
migration (`migrateLegacyRoutingIntoStore`) copies them into the routing store
(`routing.db`) as the default chain plus one `agent-<id>` rule, after which the
config keys are **deprecated and unread**. The runtime resolves the chat model
from the router, not from these keys. **Do not write them** -- set the model
with the `routing` tool (`set_default`, `set_agent`, `set_rule`) and prove it
with `simulate`. See `config-routing`.

The per-modality model knobs are NOT routing and DO still live in config (they
pick a helper model when the chosen chat model lacks that input type):

```
agents.defaults.imageModel.primary / .fallbacks            -- an old setting: read once at boot into the first rows of the Vision tab's Images list, then ignored (Admin > Image Models > Vision, or `models set`)
agents.defaults.imageGenerationModel.primary / .fallbacks  -- an old setting: read once into the Generation list, then ignored (Admin > Image Models, or `models set`)
agents.defaults.pdfModel                                     -- retired in 4.0.29: its value became the first rows of the Reading PDFs list (Admin > Image Models > Vision), and the key is removed on load
```

These ids are not schema-checked against the catalogue; a typo fails at runtime
("model not found"), not at load.

### Workspace and bootstrap

```
agents.defaults.workspace                       -- workspace path
agents.defaults.repoRoot                        -- override auto-detect
agents.defaults.bootstrapMaxChars (25000)       -- per bootstrap file
agents.defaults.bootstrapTotalMaxChars (150000) -- across all files
agents.defaults.bootstrapPromptTruncationWarning -- "off" | "once" | "always"
```

### Envelopes (timestamp/elapsed/timezone)

```
agents.defaults.envelopeTimezone   -- "utc" pins UTC; any other value: the operator's card zone for their own agents, UTC for the rest
agents.defaults.envelopeTimestamp  -- "on" | "off"
agents.defaults.envelopeElapsed    -- "on" | "off"
```

### Memory search

Deep object. Key fields:

```
memorySearch.enabled                          (bool)
memorySearch.sources                          -- "memory" | "sessions" array
memorySearch.extraPaths                       -- string array
memorySearch.multimodal.enabled               -- requires Gemini embedding-2
memorySearch.multimodal.modalities            -- "image" | "audio" | "all"
memorySearch.provider                         -- an AGENT's own embedding provider ("openai" | "gemini" | "voyage" | "mistral" | "perplexity" | "ollama" | "local" | a custom provider connection's id); the installation's embedding model is the first row of Admin > Embedding Models, and `agents.defaults.memorySearch.provider` and `.model` only seeded it at the upgrade
memorySearch.model                            -- the model of an agent's own provider
# memorySearch.fallback is gone: an index never changes model by itself, and a config that still holds it loads with it removed
memorySearch.outputDimensionality             -- Gemini embedding-2 only: 768 | 1536 | 3072
memorySearch.remote.batch.enabled / wait / concurrency / pollIntervalMs / timeoutMinutes
memorySearch.local.modelPath
memorySearch.store.path                       -- default <stateDir>/memory/{agentId}.sqlite
memorySearch.store.vector.enabled
memorySearch.store.vector.extensionPath
memorySearch.chunking.tokens / overlap
memorySearch.query.maxResults / minScore
memorySearch.query.hybrid.enabled / vectorWeight / textWeight / candidateMultiplier
memorySearch.query.hybrid.mmr.enabled / lambda
memorySearch.query.hybrid.temporalDecay.enabled / halfLifeDays
memorySearch.cache.enabled / maxEntries
memorySearch.sync.onSessionStart / onSearch / watch / watchDebounceMs
memorySearch.sync.sessions.deltaBytes / deltaMessages / postCompactionForce
```

Changing `outputDimensionality` requires a full reindex -- stored vectors must match.

Memory search keeps no key, endpoint or header of its own: a remote provider embeds on that provider's connection (Providers page, or the `providers` tool), the same one chat uses. Never write a key into `memorySearch`; `remote.apiKey`, `remote.baseUrl` and `remote.headers` were retired and are removed on load. A custom endpoint is a custom provider connection named as `memorySearch.provider`, with `memorySearch.model` set. A local Ollama's host, key and headers are its own `models.providers.ollama` block.

### Compaction

```
compaction.mode                          -- "default" | "safeguard"
compaction.trigger                       -- "full" | { percent: 1-100 } (default { percent: 95 })
compaction.summary                       -- { tokens: n } | { percent: 1-50 } of the window (default { tokens: 10000 }); capped at what the model can write
compaction.idle.enabled / percent        -- compact while idle (default: on at 60 only for the operator's own chats, the web chat and the owner's own DMs; off for sub-agents, scheduled tasks, hooks, HTTP API apps, other instances, contacts' DMs and groups)
compaction.reserveTokens
compaction.keepRecentTokens
compaction.reserveTokensFloor
compaction.maxHistoryShare (0.1-0.9)
compaction.identifierPolicy              -- "strict" (default) | "off" | "custom"
compaction.identifierInstructions        -- required if policy="custom"
compaction.recentTurnsPreserve (default 3)
compaction.qualityGuard.enabled / maxRetries
compaction.postIndexSync                 -- "off" | "async" | "await"
compaction.postCompactionSections        -- AGENTS.md H2/H3 names to re-inject
compaction.timeoutSeconds (default 900)
compaction.truncateAfterCompaction       -- deprecated compatibility key; ignored
```

`trigger`, `summary` and `idle` here are the defaults for every session. A single session's own values are not config: they live on the session, and a field it does not set takes this default. The operator changes them in the chat's settings and an agent with the `compaction` tool; when to change them, and how, is the `compaction-settings` skill. They are checked for type and range only, and a combination that cannot work is clamped, not refused. `triggerTokens` and `checkpointOutputAllowanceTokens` no longer exist: a stored copy is removed on load, the second moving to `summary.tokens`.

### Human delay

```
humanDelay.mode    -- "off" | "natural" | "custom"
humanDelay.minMs   (default 800)
humanDelay.maxMs   (default 2500)
```

### Heartbeat (HeartbeatSchema)

`.strict()`. Keys: `every` (duration string -- validated, use `ms`/`s`/`m`/`h`), `activeHours` (start/end as `HH:MM` 24h, end may be `24:00`, timezone), `model`, `session`, `includeReasoning`, `target`, `directPolicy` (`allow`/`block`), `to`, `accountId`, `prompt`, `ackMaxChars`, `suppressToolErrorWarnings`, `lightContext`, `isolatedSession`.

Invalid `every` ("5x" not "5m") or wrong time format = load failure.

### Sandbox (Docker)

`agents.defaults.sandbox.docker.*` and `agents.list[].sandbox.docker.*`. Strict object with custom refinements:

- `network: "host"` is **blocked** -- use `"bridge"` or `"none"`.
- `network: "container:..."` is **blocked by default** -- requires `dangerouslyAllowContainerNamespaceJoin: true` (DANGEROUS; weakens isolation).
- `seccompProfile: "unconfined"` is **blocked**.
- `apparmorProfile: "unconfined"` is **blocked**.
- `binds[]` entries must use absolute POSIX paths for the source. Relative paths are rejected with a security error.
- `dangerouslyAllow*` flags are real break-glass overrides; do not flip without explicit operator confirmation and a reason.

Other fields: `image`, `containerPrefix`, `workdir`, `readOnlyRoot`, `tmpfs[]`, `user`, `capDrop[]`, `env`, `setupCommand` (string or array, joined with `\n`), `pidsLimit`, `memory`, `memorySwap`, `cpus`, `ulimits`, `dns[]`, `extraHosts[]`.

### Sandbox browser

`agents.defaults.sandbox.browser.*` and `agents.list[].sandbox.browser.*`. Key fields:

- `network` -- Docker network for sandbox browser containers (default `player-one-sandbox-browser`).
- `cdpSourceRange` -- optional CIDR allowlist for container-edge CDP ingress (e.g. `172.21.0.1/32`).

## `agents.list[]` overrides

Every key in `agents.defaults` can also appear on a `list[]` entry with the same shape -- it overrides per agent. Additionally:

```
agents.list[].id                                -- REQUIRED
agents.list[].name
agents.list[].identity.{name,theme,emoji,avatar,avatarUrl}
agents.list[].workspace
agents.list[].skills                            -- optional allowlist (omit = all; [] = none)
agents.list[].tools.{profile,alsoAllow,allow,deny,byProvider}
agents.list[].thinkingDefault
agents.list[].reasoningDefault                  -- "on" | "off" | "stream"
agents.list[].fastModeDefault
agents.list[].runtime.{type,acp}                -- type: "embedded" | "acp" | "a2a"
agents.list[].runtime.acp.{agent,backend,mode,cwd}
agents.list[].heartbeat                         -- override defaults
agents.list[].sandbox.docker / .browser         -- override defaults
```

`runtime.type: "acp"` makes this agent run through the ACP harness instead of the embedded runtime. Pair with `acp.backend` (or global `acp.backend`) -- and the backend id must match a registered ACP runtime plugin backend.

`runtime.type: "a2a"` marks an agent imported from a paired instance: it executes on that instance and holds none of this one's memory, workspaces, tools or credentials, even when it is assigned to a project. The pairing service writes this entry and its store mapping together. Writing it by hand gives you a roster row with no peer behind it, which refuses every dispatch, so add an imported agent through pairing rather than through config.

## Tools per agent

Per-agent tool policy resolves into `agents.list[].tools`, but operators manage it through **Agents > Advanced > Tools** (or the `agent.tools.set` RPC), not through `site_admin` or raw agent config. See `config-tools` for the policy boundary and global `tools.*` settings.

## Common writes

### Create a new agent (also handled by the `agent_create` tool)

```
site_admin({
  action: "update_config",
  section: "agents",
  updates: { list: [/* existing entries plus the new one */] }
})
```

Prefer the `agent_create` tool over writing this directly -- it handles workspace bootstrap, defaults, and the `preloadSkills` field.

### Change an agent's primary model -- use the `routing` tool, not config

Model choice is the Model Router's. To give one agent its own chain:

```
routing({ action: "set_agent", agentId: "designer",
  models: ["anthropic/sonnet-4.6", "openai/gpt-5.4"] })
```

The array is the agent's complete chain; it does not inherit the global default.
Keep an appropriate subscription fallback unless the operator deliberately wants
a strict one-model route, because a quota or provider failure otherwise ends the
turn.

Do NOT `update_agent` with a `model` key -- it lands in the migrated, unread
field and silently does nothing. `routing` also addresses the agent by `id`;
`simulate` afterwards to prove the route won. See `config-routing`.

### Change the global default model -- routing store, not config

```
routing({ action: "set_default", models: ["openai/gpt-5.4", "anthropic/sonnet-4.6"] })
```

`agents.defaults.model` is the migrated, unread key -- writing it does nothing.
The default chain lives in the routing store. See `config-routing`.

## Restart impact

Most changes are hot-applied. Changes to `sandbox.docker.image` or `sandbox.docker.setupCommand` only take effect on the next sandbox container creation, not for already-running sandboxes.

## Common failure modes

- **Unknown agent id in bindings.** You created `agents.list[].id: "designer"` and a binding still references the old id `"design-agent"`. Routing silently fails. Validate `bindings[].agentId` is in `agents.list[]`.
- **Writing `model` and seeing no change.** `agents.defaults.model` / `agents.list[].model` are migrated into the routing store and unread -- the write "succeeds" and nothing happens. Set the model with the `routing` tool instead (see `config-routing`).
- **Bad heartbeat duration.** `every: "5"` (no unit) is rejected. Use `5m`, `2h`, `30s`.
- **Workspace path doesn't exist.** Schema doesn't check filesystem. Verify the path or let `agent_create` set it up.
