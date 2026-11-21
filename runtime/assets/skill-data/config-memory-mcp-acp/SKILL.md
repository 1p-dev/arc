---
name: config-memory-mcp-acp
description: "Writing to `memory.*`, `mcp.*`, `acp.*` -- the memory plugin's citations mode, MCP server definitions consumed by embedded Pi and runtime adapters, and ACP runtime (dispatch, backend, allowedAgents, stream projection). Read before adding an MCP server or tuning ACP behaviour."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# `memory.*`, `mcp.*`, `acp.*`

## `memory.*` -- the memory plugin's citations

```
memory.citations                          -- "auto" (default) | "on" | "off"
```

`memory.citations` is all that is left: it tells a memory plugin's prompt section whether to cite file paths. `memory.backend` and `memory.qmd` went with the per-agent memory index on 15 November 2026; a stored config that still holds them loads, and the boot removes them. Never write them. Arc's memory is the Memory Spaces and Engram, not a backend chosen here.

## `mcp.*` -- MCP server definitions

```
mcp.servers.<name>                        -- named MCP server definition
```

Each entry has a runtime-validated shape (transport, command, args, env, headers, etc.) that the consuming runtime adapter checks. The runtime stores them in its own config; embedded Pi and other runtime adapters decide which transports they support.

Treat each server entry as a small contract. The embedded runtime runs two shapes: stdio, `{command, args, env, cwd}`, and remote Streamable HTTP, `{url}`, which reaches public addresses only (not this machine or its local network) and follows no redirects. For Arc's own agents an entry holds no credentials: credential environment variables, `headers` and a URL with a user name or password are refused. A harness agent is given only the entries its profile names, and those may carry `vault:{id}` keys in `env` or `headers` values; which shape to choose, and where keys go, is in [mcp-connect](../mcp-connect/SKILL.md).

A server's tools are loadable like any other tool: `context_search` and `tools_search` find them (each row names its server), and `tools_load` attaches them. With `resident: true` on the entry, they ride every turn instead; that is the operator's choice, for a server used on nearly every turn. The prompts it offers, its written guidance for a task with those tools, are listed in the `server_prompt` tool's description; before a task one of them covers, read it with `server_prompt` and follow it.

A remote server with `auth: "instance-signature"` and `destination: "<id>"` is bound to a signed-request destination (`signedRequests.destinations.<id>`), and every request to it is signed with this instance's identity. Both are the operator's alone: a write from you that adds, changes or removes a destination, or a server bound to one, is refused and writes nothing. They are set on Admin > Communications > MCP > Signed connections; send the operator there.

## `acp.*` -- ACP runtime

```
acp.enabled                               -- global feature gate (default off)
acp.dispatch.enabled (default true)       -- gate for ACP turn execution
acp.backend                               -- not needed: the only backend is "arc" (an old "acpx" is read as "arc")
acp.defaultAgent                          -- fallback agent id when no explicit target
acp.allowedAgents[]                       -- allowlist of harnesses (claude, codex, kimi, opencode, pi); every harness agent on one is allowed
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

### `backend` is not needed

The gateway's only ACP backend is `arc`, Arc's own ACP client, registered when the gateway starts. Leave `acp.backend` out; an old config's `"acpx"` is read as `arc`, and `harness_setup` removes the key.

## Common writes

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

### Enable ACP for some harnesses only

`allowedAgents` names harnesses, not agents: a harness agent may run when the harness its profile names is in the list, and an empty list allows them all.

```
site_admin({
  action: "update_config",
  section: "acp",
  updates: {
    enabled: true,
    allowedAgents: ["claude", "codex"]
  }
})
```

## Restart impact

MCP server additions are typically hot. Turning ACP on needs no restart: Arc's ACP client is registered when the gateway starts.

## Failure modes

- **A leftover `acp.backend`.** Not needed: leave it out, or `"arc"`. An old `"acpx"` is read as `arc`.
- **MCP server with wrong transport shape.** Adapter rejects; the server doesn't load. Other servers still work.
