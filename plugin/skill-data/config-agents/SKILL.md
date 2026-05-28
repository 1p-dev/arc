---
name: config-agents
description: "Writing to `agents.*` -- `agents.defaults`, `agents.default` (id of fallback agent), `agents.list[]`. Covers model selection, identity, workspace, memorySearch, compaction, sandbox (Docker), runtime mode (embedded vs ACP), heartbeat, per-agent tool overrides. Read before `agent_create`, before editing any per-agent override, before changing a default model anywhere."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F916"
disable-model-invocation: true
---

# `agents.*` -- agent registry and per-agent config

Schemas: [openclaw/src/config/zod-schema.agents.ts](../../../openclaw/src/config/zod-schema.agents.ts), [openclaw/src/config/zod-schema.agent-runtime.ts](../../../openclaw/src/config/zod-schema.agent-runtime.ts), `AgentDefaultsSchema` in [openclaw/src/config/zod-schema.agent-defaults.ts](../../../openclaw/src/config/zod-schema.agent-defaults.ts).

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
        "model": { "primary": "openai/gpt-5.4", "fallbacks": ["anthropic/sonnet-4.6"] },
        "tools": { "profile": "main", "alsoAllow": [...], "deny": [...] },
        "runtime": { "type": "embedded" }
      }
    ]
  }
}
```

`AgentsSchema` is `.strict()`. Only `defaults`, `default`, `list` allowed at this level. Every entry in `list[]` is also strict.

## `agents.list[].id` is forever

The id keys every other config surface: `bindings[].agentId`, `approvals.exec.agentFilter`, session routing, the UI's `/agents/<id>` URL, `~/.openclaw/agents/<id>/` on disk. **Renaming an id is a migration, not a config edit.** Avoid unless you're prepared to update bindings, sessions, agent storage, and tell the operator the dashboard URL changes.

## `agents.defaults` -- the shared baseline

Used unless overridden per entry in `agents.list[]`. The full surface lives in `AgentDefaultsSchema`; key knobs worth knowing:

### Model selection

```
agents.defaults.model.primary        -- "provider/model" (e.g. "openai/gpt-5.4")
agents.defaults.model.fallbacks      -- ordered "provider/model" array
agents.defaults.imageModel.primary   -- used when primary lacks image input
agents.defaults.imageModel.fallbacks
agents.defaults.imageGenerationModel.primary
agents.defaults.imageGenerationModel.fallbacks
agents.defaults.pdfModel.primary     -- defaults to imageModel, then session model
agents.defaults.pdfModel.fallbacks
```

The model id must reference a provider configured in `models.providers.*` (or a built-in if `models.mode: "merge"`). Validation does NOT check this -- a typo here means runtime failure ("model not found"), not load failure.

### Workspace and bootstrap

```
agents.defaults.workspace                       -- workspace path
agents.defaults.repoRoot                        -- override auto-detect
agents.defaults.bootstrapMaxChars (20000)       -- per bootstrap file
agents.defaults.bootstrapTotalMaxChars (150000) -- across all files
agents.defaults.bootstrapPromptTruncationWarning -- "off" | "once" | "always"
```

### Envelopes (timestamp/elapsed/timezone)

```
agents.defaults.envelopeTimezone   -- "utc" | "local" | "user" | IANA tz string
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
memorySearch.provider                         -- "openai" | "gemini" | "voyage" | "mistral" | "ollama" | "local"
memorySearch.fallback                         -- same enum + "none"
memorySearch.model
memorySearch.outputDimensionality             -- Gemini embedding-2 only: 768 | 1536 | 3072
memorySearch.remote.baseUrl / apiKey / headers
memorySearch.remote.batch.enabled / wait / concurrency / pollIntervalMs / timeoutMinutes
memorySearch.local.modelPath
memorySearch.store.path                       -- default ~/.openclaw/memory/{agentId}.sqlite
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

### Compaction

```
compaction.mode                          -- "default" | "safeguard"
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
compaction.model                         -- optional provider/model for summary
compaction.truncateAfterCompaction       -- rewrites session JSONL after compaction
compaction.memoryFlush.enabled
compaction.memoryFlush.softThresholdTokens
compaction.memoryFlush.forceFlushTranscriptBytes  -- e.g. "2mb"
compaction.memoryFlush.prompt
compaction.memoryFlush.systemPrompt
```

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

- `network` -- Docker network for sandbox browser containers (default `openclaw-sandbox-browser`).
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
agents.list[].runtime.{type,acp}                -- type: "embedded" | "acp"
agents.list[].runtime.acp.{agent,backend,mode,cwd}
agents.list[].heartbeat                         -- override defaults
agents.list[].sandbox.docker / .browser         -- override defaults
```

`runtime.type: "acp"` makes this agent run through the ACP harness instead of the embedded OpenClaw runtime. Pair with `acp.backend` (or global `acp.backend`) -- and the backend id must match a registered ACP runtime plugin backend.

## Tools per agent

Most per-agent tool changes go in `agents.list[].tools` (not `tools.*`). See `config-tools` for the full tools section -- the same shape applies inside `agents.list[].tools`.

## Common writes

### Create a new agent (also handled by the `agent_create` tool)

```bash
openclaw config set --batch-json '[
  {"path":"agents.list","value":[/* existing entries plus the new one */]}
]' --strict-json --dry-run
```

Prefer the `agent_create` tool over writing this directly -- it handles workspace bootstrap, defaults, and the `preloadSkills` field.

### Change an agent's primary model

```bash
openclaw config set 'agents.list[2].model.primary' "anthropic/sonnet-4.6" --dry-run
```

Use index notation. Be careful: the index changes if entries are added/removed.

### Change the global default model

```bash
openclaw config set agents.defaults.model.primary "openai/gpt-5.4" --dry-run
```

## Restart impact

Most changes are hot-applied. Changes to `sandbox.docker.image` or `sandbox.docker.setupCommand` only take effect on the next sandbox container creation, not for already-running sandboxes.

## Common failure modes

- **Unknown agent id in bindings.** You created `agents.list[].id: "designer"` and a binding still references the old id `"design-agent"`. Routing silently fails. Validate `bindings[].agentId` is in `agents.list[]`.
- **Model not found at runtime.** A typo in `model.primary` ("openai/gpt-5") -- schema accepts any string. Fix: verify the model exists in `models.providers.*.models[]` (or the merged catalog) before write.
- **Bad heartbeat duration.** `every: "5"` (no unit) is rejected. Use `5m`, `2h`, `30s`.
- **Workspace path doesn't exist.** Schema doesn't check filesystem. Verify the path or let `agent_create` set it up.
