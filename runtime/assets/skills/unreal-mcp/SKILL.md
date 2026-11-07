---
name: unreal-mcp
description: "Drive a running Unreal Engine 5.5+ editor: spawn and transform actors, author and compile Blueprints, edit node graphs, control the viewport. Wraps the chongdashu/unreal-mcp server, which needs a live editor with the UnrealMCP plugin on the same host, so it cannot work on a stock cloud tenant. Triggers: control Unreal Engine, drive UE5 from chat, create an actor or blueprint in Unreal, connect Unreal to the agent, unreal mcp, ue5 mcp."
tier: deferred
tags: [unreal, unreal-engine, ue5, mcp, gamedev, game-dev, blueprint, actors, viewport, 3d]
metadata: { "player-one": { "summary": "Driving a running Unreal Engine 5.5+ editor through MCP: spawning actors, authoring Blueprints, editing graphs, controlling the viewport. Needs the editor and plugin on the same host, so it cannot work on a stock cloud tenant. For when the operator wants to control Unreal from chat.", "emoji": "🎮" } }
---

# unreal-mcp

Bridges the agent to a running **Unreal Engine 5.5+** editor so it can edit a level and Blueprints by tool call instead of by hand. Source, and the authority when anything below drifts: **https://github.com/chongdashu/unreal-mcp** — it is **experimental** and the tool surface changes often, so trust the live server over this file for exact tool names and arguments.

## How the pieces fit (the part that bites)

Two processes, not one:

1. **UnrealMCP editor plugin** (C++) — installed into the UE project's `Plugins/` and enabled in the editor. It listens on a **TCP socket, `127.0.0.1:55557`**.
2. **Python MCP server** (`Python/unreal_mcp_server.py`, run via `uv`, FastMCP) — the agent speaks MCP to this over **stdio**; it relays each call to the editor over that TCP socket.

The Python server's Unreal host and port are **hardcoded to `127.0.0.1:55557`** (no env var, no flag — see `unreal_mcp_server.py`). Consequences that decide where this can run:

- The Python server **must run on the same host as the editor**. Same machine, loopback only.
- **Unreal must already be open** with the plugin enabled before any tool call. A "connection refused" almost always means the editor is closed, the plugin is disabled, or you wired the server on a host with no Unreal.
- So this belongs on a **host that runs Unreal** — a local or self-hosted Player One instance on a workstation, not a stock cloud tenant pod (no GPU/display, no editor). If the editor is on a different machine, you must forward `55557` to loopback on the server's host yourself; nothing in the server does it for you.

## Prerequisites on that host

- Unreal Engine **5.5+**, with the **UnrealMCP** plugin copied into the project, built, and enabled.
- **`uv`** and **Python 3.12+**.
- The **unreal-mcp repo cloned** locally, so `…/unreal-mcp/Python/` exists on disk.

If `uv` is missing, install it (it persists on the PVC toolbox like the other tools — see `toolbox`). None of these exist on a cloud tenant by default; that is expected — this skill is for the host where Unreal lives.

## Reaching it: mcporter

It is a plain **stdio** MCP server, so reach it with **`mcporter`** — the platform's native MCP tool, baked into the image. It handles the stdio MCP session for you; just point it at the launch command (full syntax in the `mcporter` skill):

```bash
# list the server's tools and their schemas
mcporter list --stdio "uv --directory /ABS/PATH/TO/unreal-mcp/Python run unreal_mcp_server.py" --schema
# call one (use the names mcporter list returns — they move)
mcporter call --stdio "uv --directory /ABS/PATH/TO/unreal-mcp/Python run unreal_mcp_server.py" <tool> key=value
```

Use an **absolute** path to the repo's `Python/` dir. To stop repeating `--stdio`, register it once with `mcporter config add` (see the `mcporter` skill), then call it by name as `unrealMCP.<tool>`.

**Optional — make the tools first-class for the native agent** (no per-call `mcporter`): persist the same stdio entry in the runtime's MCP config with the native `/mcp` command, which the agent then auto-loads and spawns:

```
/mcp set unrealMCP {"command":"uv","args":["--directory","/ABS/PATH/TO/unreal-mcp/Python","run","unreal_mcp_server.py"]}
```

Use `/mcp set` (it writes config atomically) — never hand-edit `1p.json`; a truncated or invalid config crash-loops the runtime (see `config-safety`).

## The tool surface

Grouped by what it touches (list tools live from the server for exact names and args — they move):

- **Actors** — spawn and delete actors, set transforms (location/rotation/scale), query actor properties, list every actor in the open level.
- **Blueprints** — create Blueprint classes, add and configure components, set properties and physics, compile, spawn Blueprint actors into the level.
- **Blueprint graphs** — add nodes, declare variables, wire connections between nodes and components.
- **Editor / viewport** — focus the viewport on an actor, control camera.

## Using it well

- These tools **mutate the user's live Unreal project**. Treat deletes, recompiles, and bulk transforms like editing their files: confirm destructive or wide-reaching actions first, and prefer a read-only call (list actors) to confirm the link before writing.
- **Verify "done"** as: editor open with the plugin enabled → `mcporter list --stdio "…"` returns the tool list → a read-only tool (list actors) returns the level's actors.
- It is experimental and loopback-only. If tool names, arguments, or the port stop matching, re-check the **repo** above — that is the source of truth, not this file.
