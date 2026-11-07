---
name: config-memory-mcp-acp
description: "Writing to `memory.*`, `mcp.*`, `acp.*` -- global memory backend (builtin vs QMD), MCP server definitions consumed by embedded Pi and runtime adapters, and ACP runtime (dispatch, backend, allowedAgents, stream projection). Read before switching memory engines, before adding an MCP server, or before tuning ACP behaviour."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# `memory.*`, `mcp.*`, `acp.*`

## `memory.*` -- global memory backend

```
memory.backend                            -- "builtin" (default) | "qmd"
memory.citations                          -- "auto" (default) | "on" | "off"
memory.qmd.command                        -- qmd binary path (default: PATH resolution)
memory.qmd.mcporter.enabled
memory.qmd.mcporter.serverName            -- default "qmd"
memory.qmd.mcporter.startDaemon (default true)
memory.qmd.searchMode                     -- "query" | "search" | "vsearch"
memory.qmd.includeDefaultMemory (default true)
memory.qmd.paths                          -- array of {path, name?, pattern?} for additional indexed roots
memory.qmd.sessions.enabled               -- experimental, default false
memory.qmd.sessions.exportDir
memory.qmd.sessions.retentionDays
memory.qmd.update.interval                -- duration string, default "5m"
memory.qmd.update.debounceMs              -- default 15000
memory.qmd.update.onBoot (default true)
memory.qmd.update.waitForBootSync (default false)
memory.qmd.update.embedInterval           -- default "60m"; 0 disables
memory.qmd.update.commandTimeoutMs (default 30000)
memory.qmd.update.updateTimeoutMs (default 120000)
memory.qmd.update.embedTimeoutMs (default 120000)
memory.qmd.limits.maxResults (default 6)
memory.qmd.limits.maxSnippetChars (default 700)
memory.qmd.limits.maxInjectedChars
memory.qmd.limits.timeoutMs (default 4000)
memory.qmd.scope                          -- session.sendPolicy-style rules
```

Stay on `"builtin"` unless the operator has deployed QMD on this host.

`memory.qmd.paths` entries must have absolute `path` (or `~/`-relative); `pattern` defaults to `**/*.md`; `name` provides a stable collection name decoupled from filesystem location.

## `mcp.*` -- MCP server definitions

```
mcp.servers.<name>                        -- named MCP server definition
```

Each entry has a runtime-validated shape (transport, command, args, env, headers, etc.) that the consuming runtime adapter checks. The runtime stores them in its own config; embedded Pi and other runtime adapters decide which transports they support.

Treat each server entry as a small contract. The embedded runtime runs two shapes: stdio, `{command, args, env, cwd}`, and remote Streamable HTTP, `{url}`, which reaches public addresses only (not this machine or its local network) and follows no redirects. An entry holds no credentials: credential environment variables, `headers` and a URL with a user name or password are refused.

A server's tools are loadable like any other tool: `context_search` and `tools_search` find them (each row names its server), and `tools_load` attaches them. With `resident: true` on the entry, they ride every turn instead; that is the operator's choice, for a server used on nearly every turn. The prompts it offers, its written guidance for a task with those tools, are listed in the `server_prompt` tool's description; before a task one of them covers, read it with `server_prompt` and follow it.

A remote server with `auth: "instance-signature"` and `destination: "<id>"` is bound to a signed-request destination (`signedRequests.destinations.<id>`), and every request to it is signed with this instance's identity. Both are the operator's alone: a write from you that adds, changes or removes a destination, or a server bound to one, is refused and writes nothing. They are set on Admin > Communications > MCP > Signed connections; send the operator there.

## `acp.*` -- ACP runtime

```
acp.enabled                               -- global feature gate (default off)
acp.dispatch.enabled (default true)       -- gate for ACP turn execution
acp.backend                               -- default backend id (e.g. "acpx"); must match registered backend
acp.defaultAgent                          -- fallback agent id when no explicit target
acp.allowedAgents[]                       -- allowlist of ACP-target agent ids
acp.maxConcurrentSessions
acp.stream.coalesceIdleMs                 -- idle flush window for streamed text
acp.stream.maxChunkChars                  -- chunk size before split
acp.stream.repeatSuppression (default true)
acp.stream.deliveryMode                   -- "live" | "final_only"
acp.stream.hiddenBoundarySeparator        -- "none" | "space" | "newline" | "paragraph" (default paragraph)
acp.stream.maxOutputChars                 -- per-turn projected output cap
acp.stream.maxSessionUpdateChars          -- session/update line cap
acp.stream.tagVisibility                  -- per-sessionUpdate visibility overrides
acp.runtime.ttlMinutes
acp.runtime.installCommand                -- operator-facing install/setup command shown by /acp install / /acp doctor
```

### `dispatch.enabled: false` + `enabled: true`

ACP commands stay available but turn execution is blocked. Useful when you want operators to see ACP status without it actively running.

### `backend` must be registered

If `acp.backend` doesn't match a known backend (typically `"acpx"`), all ACP runs fail. Verify the backend is registered before turning ACP on.

## Common writes

### Switch memory to QMD

```
site_admin({
  action: "update_config",
  section: "memory",
  updates: {
    backend: "qmd",
    qmd: {
      command: "/usr/local/bin/qmd",
      update: { interval: "5m" }
    }
  }
})
```

### Add an MCP server

```
site_admin({
  action: "update_config",
  section: "mcp",
  updates: {
    servers: {
      "my-server": { command: "my-mcp", args: ["serve"], env: { MCP_DEBUG: "1" } }
    }
  }
})
```

(Exact shape depends on the adapter -- check before writing.)

### Enable ACP for a restricted agent set

```
site_admin({
  action: "update_config",
  section: "acp",
  updates: {
    enabled: true,
    backend: "acpx",
    allowedAgents: ["coder", "sysadmin"],
    defaultAgent: "coder"
  }
})
```

## Restart impact

Memory backend switch is a hard restart -- in-memory indexes are rebuilt. MCP server additions are typically hot. ACP toggle restarts the ACP supervisor.

## Failure modes

- **`memory.qmd.paths` with relative paths.** Path resolution becomes ambiguous. Use absolute or `~/`-relative.
- **QMD enabled without the binary on PATH.** Memory operations fail at run time; the runtime still starts. Verify `qmd --version` works first.
- **`acp.backend` typo.** All ACP turns fail. Default to `acpx` and confirm registration.
- **MCP server with wrong transport shape.** Adapter rejects; the server doesn't load. Other servers still work.
