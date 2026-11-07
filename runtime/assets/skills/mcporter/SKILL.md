---
name: mcporter
description: "List, configure, authenticate, and call MCP servers and tools (HTTP or stdio) with the mcporter CLI. Activate when the user says: call an MCP server, configure MCP, list MCP tools, connect an MCP server, mcporter."
tier: deferred
tags: [mcp, mcporter, tools, server, integration, protocol]
homepage: https://mcporter.dev
metadata:
  {
    "player-one":
      {
        "emoji": "📦",
        "summary": "List, configure, authenticate and call MCP servers and tools with the mcporter CLI (HTTP or stdio, OAuth, config, codegen). Applies when the user asks to call, list, configure or connect an MCP server. Needs the mcporter binary. Context7 specifically has its own context7 skill.",
        "requires": { "bins": ["mcporter"] },
        "install": [{ "id": "node", "kind": "node", "package": "mcporter", "bins": ["mcporter"], "label": "Install mcporter (node)" }]
      }
  }
---

# mcporter

Use `mcporter` to work with MCP servers directly.

Quick start

- `mcporter list`
- `mcporter list <server> --schema`
- `mcporter call <server.tool> key=value`

Call tools

- Selector: `mcporter call linear.list_issues team=ENG limit:5`
- Function syntax: `mcporter call "linear.create_issue(title: \"Bug\")"`
- Full URL: `mcporter call https://api.example.com/mcp.fetch url:https://example.com`
- Stdio: `mcporter call --stdio "bun run ./server.ts" scrape url=https://example.com`
- JSON payload: `mcporter call <server.tool> --args '{"limit":5}'`

Ad-hoc HTTP server (no config entry)

- List: `mcporter list --http-url <url> --name <label> --schema --json`
- Call: `mcporter call --http-url <url> --name <label> --tool <tool> --args '{...}' --output text`
- Reach for this flag form when a tool name has a hyphen (e.g. Context7's `resolve-library-id`): the `server.tool` selector and bare-URL forms silently return nothing for those. Note `list` takes `--json`, `call` takes `--output text|json` — `list ... --output json` is wrong. (Verified on a live tenant, 2026-06-21. For Context7 specifically, see the `context7` skill.)

Availability

- Bundled in the Player One image at `/usr/local/bin/mcporter`. If absent (older image or a bare-metal host), `npm install -g mcporter` persists under the configured `$NPM_CONFIG_PREFIX` and survives restarts and image rolls. Run `hash -r` before re-checking `command -v mcporter` because the shell caches a negative lookup.

Auth + config

- OAuth: `mcporter auth <server | url> [--reset]`
- Config: `mcporter config list|get|add|remove|import|login|logout`

Daemon

- `mcporter daemon start|status|stop|restart`

Codegen

- CLI: `mcporter generate-cli --server <name>` or `--command <url>`
- Inspect: `mcporter inspect-cli <path> [--json]`
- TS: `mcporter emit-ts <server> --mode client|types`

Notes

- Config default: `./config/mcporter.json` (override with `--config`).
- Machine-readable output: `list` uses `--json`; `call` uses `--output json|text`.
